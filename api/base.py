# -*- coding: utf-8 -*-
import random
import re
import sys
import threading
import time
from enum import Enum
from hashlib import md5
from typing import Optional, Literal
from urllib.parse import urlencode

import requests
from loguru import logger
from requests import RequestException
from tqdm import tqdm

from api.account_profile import fetch_account_display_name
from api.answer import Tiku
from api.answer_check import cut, expected_blank_count, match_answer, parse_options
from api.captcha import CAPTCHA_PROTOCOL_VERIFIED, CxCaptcha, is_captcha_response
from api.cipher import AESCipher
from api.config import GlobalConst as gc
from api.cookies import (
    CookieValidationResult,
    CookieValidationStatus,
    invalidate_cookie_verify_cache,
    is_cookie_verified,
    record_cookie_verified,
    save_cookies,
    validate_cookie_session,
)
from api.logger import truncated
from api.privacy import redact, register_account_secret, register_secret
from api.quiz_retry import OBJECTIVE_TYPES, QuizRetryState, canonical_objective_answer
from api.review_sync import (
    format_answer_for_bank,
    resolve_ai_db,
    save_review_corrections,
)
from api.work_result import (
    WorkResultReader,
    canonical_work_url,
    classify_empty_work_page,
    is_captcha_page,
    is_graded_work_page,
    refusal_kind,
)
from api.session import HTTP_TIMEOUT, SessionManager
from api.decode import (
    _normalize_bool,
    _parse_card_arg_json,
    _parse_card_count_value,
    build_completion_answer_fields,
    card_page_has_attachments,
    card_page_has_multi_tabs,
    card_page_has_payload,
    decode_course_list,
    decode_course_point,
    decode_course_card,
    decode_course_folder,
    decode_questions_info,
    extract_card_count,
)
from api.faceqr import (
    fill_tokens_from_job,
    has_face_demand,
    parse_study_tokens,
    parse_tree_enc,
    produce_face_qr,
)
from api.exceptions import CaptchaNotPassed, MaxRetryExceeded


def _is_cancelled(cancel_check):
    if callable(cancel_check):
        try:
            return bool(cancel_check())
        except Exception as exc:
            logger.debug("读取停止信号失败: {}", exc)
    return False


# 登录页只会带这两个特征; 单独的 "login" 一词在正常课程页脚本里也会出现,
# 旧启发式会误判有效会话为失效 (多余地触发重登录)。
_LOGIN_PAGE_MARKERS = ("passport2.chaoxing.com", "fanyalogin")


def _wait_for_cancel(seconds, cancel_check):
    """Keep CLI waits unchanged; use Event.wait when available to avoid wake-up polling on mobile."""
    if not callable(cancel_check):
        time.sleep(seconds)
        return False
    cancel_event = getattr(cancel_check, "cancel_event", None)
    if isinstance(cancel_event, threading.Event):
        if _is_cancelled(cancel_check):
            return True
        cancel_event.wait(timeout=max(0.0, float(seconds)))
        return _is_cancelled(cancel_check)
    remaining = seconds
    while remaining > 0:
        if _is_cancelled(cancel_check):
            return True
        interval = min(0.2, remaining)
        time.sleep(interval)
        remaining -= interval
    return _is_cancelled(cancel_check)


def get_timestamp():
    return str(int(time.time() * 1000))


class _SilentProgress:
    """Fallback when a console progress bar cannot be drawn."""

    def __init__(self, initial=0):
        self.n = initial

    def refresh(self):
        return None

    def close(self):
        return None


def _progress_disabled():
    """Desktop hosts pipe stderr; drawing a bar there raises Errno 22."""
    stream = sys.stderr
    if stream is None:
        return True
    try:
        return not stream.isatty()
    except OSError:
        return True


def _open_progress(total, initial, desc):
    try:
        return tqdm(
            total=total,
            initial=initial,
            desc=desc,
            unit_scale=True,
            bar_format="{l_bar}{bar}| {n_fmt}/{total_fmt}",
            disable=_progress_disabled(),
        )
    except OSError as exc:
        logger.debug("进度条不可用，改为静默执行: {}", exc)
        return _SilentProgress(initial)


def _multi_cut(answer: str, origin_html: str = ""):
    """
    将多选题答案字符串按特定字符进行切割, 并返回切割后的答案列表

    参数:
    answer(str): 多选题答案字符串.

    返回:
    list[str]: 切割后的答案列表,如果无法切割, 则返回默认的选项列表None

    注意:
    如果无法从网页中提取题目信息,将记录警告日志并返回None
    """
    # ',' 在常规被正确划分的选项中出现, 导致无法正确划分选项 (#391),
    # 因此先由 cut() 按 '\n' 匹配, 匹配不到再按照其他字符匹配
    res = cut(answer)
    if res is None:
        logger.warning(
            f"未能从网页中提取题目信息, 以下为相关信息：\n\t{answer}\n\n{origin_html}\n"
        )  # 尝试输出网页内容和选项信息
        logger.warning("未能正确提取题目选项信息! 请反馈并提供以上信息")
        return None
    else:
        return res


def _random_answer(q: dict, options: str, origin_html: str = "") -> str:
    """题库没有可用答案时的随机作答。"""
    answer = ""
    if not options:
        return answer

    if q["type"] == "multiple":
        parsed = parse_options(options)
        if parsed:
            labels = [label for label, _ in parsed]
        else:
            raw_lines = options if isinstance(options, list) else str(options).splitlines()
            labels = []
            seen = set()
            for line in raw_lines:
                stripped = str(line or "").strip()
                if stripped and "A" <= stripped[0] <= "Z" and stripped[0] not in seen:
                    seen.add(stripped[0])
                    labels.append(stripped[0])

        if not labels:
            logger.error(
                "选项为空, 未能正确提取题目选项信息! 请反馈并提供以上信息"
            )
            return answer

        available_options = len(labels)
        select_count = 0

        # 根据可用选项数量调整可能选择的选项数
        if available_options <= 1:
            select_count = available_options
        else:
            max_possible = min(4, available_options)
            min_possible = min(2, available_options)

            weights_map = {
                2: [1.0],
                3: [0.3, 0.7],
                4: [0.1, 0.5, 0.4],
                5: [0.1, 0.4, 0.3, 0.2],
            }

            weights = weights_map.get(max_possible, [0.3, 0.4, 0.3])
            possible_counts = list(range(min_possible, max_possible + 1))

            weights = weights[:len(possible_counts)]

            weights_sum = sum(weights)
            if weights_sum > 0:
                weights = [w / weights_sum for w in weights]

            select_count = random.choices(possible_counts, weights=weights, k=1)[0]

        selected_labels = random.sample(labels, select_count) if select_count > 0 else []
        answer = "".join(sorted(selected_labels))
    elif q["type"] == "single":
        answer = random.choice(options.split("\n"))[:1]  # 取首字为答案, 例如A或B
    # 判断题处理
    elif q["type"] == "judgement":
        answer = "true" if random.choice([True, False]) else "false"
    logger.info(f"随机选择 -> {answer}")
    return answer


# OS suspend / sleep / lid-close guard (borrowed from Lumi pause::watched):
# a single video loop tick longer than 45s means the host slept or the process was frozen,
# so it must not jump playingTime abnormally.
VIDEO_SUSPEND_GUARD_SECONDS = 45.0
# Escalating read-only card-state polling delays after the initial end isdrag=4 report.
VIDEO_END_CONFIRM_WAITS = (3.0, 6.0, 12.0)
VIDEO_END_FINAL_WAIT = 5.0


def clamp_watch_elapsed(dt: float) -> float:
    """Return usable watch time for a single video loop tick; 0.0 when suspended/slept (>45s)."""
    if dt <= 0.0 or dt > VIDEO_SUSPEND_GUARD_SECONDS:
        return 0.0
    return dt


def same_card(card: dict, job: dict) -> bool:
    """Return True if a knowledge/cards attachment dict matches ``job`` (never matching empty IDs)."""
    if not isinstance(card, dict) or not isinstance(job, dict):
        return False
    prop = card.get("property") if isinstance(card.get("property"), dict) else {}
    jprop = job.get("property") if isinstance(job.get("property"), dict) else {}

    def _ids(values):
        out = set()
        for val in values:
            if val is None or isinstance(val, bool):
                continue
            s = str(val).strip()
            if s:
                out.add(s)
        return out

    mine = _ids((job.get("jobid"), jprop.get("_jobid"), jprop.get("jobid")))
    theirs = _ids((card.get("jobid"), prop.get("_jobid"), prop.get("jobid"), card.get("id")))
    if mine and (mine & theirs):
        return True

    my_obj = _ids((job.get("objectid"), job.get("objectId"), jprop.get("objectid"), jprop.get("objectId")))
    their_obj = _ids((card.get("objectId"), card.get("objectid"), prop.get("objectid"), prop.get("objectId")))
    if my_obj and (my_obj & their_obj):
        return True

    my_live = _ids((job.get("liveId"), jprop.get("liveId")))
    their_live = _ids((prop.get("liveId"),))
    if my_live and (my_live & their_live):
        return True
    return False


def _fill_answers_into_form(questions: dict, is_save: bool):
    """将每道题的 answerField 写回提交表单。

    - is_save=True: 仅在 answerSource 为 cover 时写入答案（随机答案留空）。
    - is_save=False: 所有 answer* 字段直接写入（提交时保留随机答案）。
    - 填空题同步写入 ``answerEditor<qid><1..n>`` 与 ``tiankongsize<qid>`` 以匹配超星网页表单。
    """
    for q in questions["questions"]:
        qid = str(q["id"])
        src = q.get(f'answerSource{qid}', "")
        answer_field = q["answerField"]
        # 写入所有 answer* 字段（包括 answer{id}, answer{id}_0, answerEditor{id}1 等）
        for key, val in answer_field.items():
            if not isinstance(key, str) or not key.startswith("answer"):
                continue
            if is_save:
                questions[key] = val if src == "cover" else ""
            else:
                questions[key] = val

        # 写入 answertype{id}
        answertype_key = f'answertype{qid}'
        if answertype_key in answer_field:
            questions[answertype_key] = answer_field[answertype_key]

        # 填空题补齐 answerEditor<qid><1..n> 与 tiankongsize<qid>（upstream #615）
        if q.get("type") == "completion":
            effective_val = str(answer_field.get(f"answer{qid}", "") or "")
            if is_save and src != "cover":
                effective_val = ""
            raw_tk = questions.get(f"tiankongsize{qid}") or answer_field.get(f"tiankongsize{qid}")
            hint_count = int(str(raw_tk).strip()) if (raw_tk is not None and str(raw_tk).strip().isdigit() and int(str(raw_tk).strip()) > 0) else None
            editor_prefix = f"answerEditor{qid}"
            underscore_prefix = f"answer{qid}_"
            existing_editors = sorted(
                (k for k in answer_field if isinstance(k, str) and k.startswith(editor_prefix) and k[len(editor_prefix):].isdigit()),
                key=lambda k: int(k[len(editor_prefix):]),
            )
            existing_underscores = sorted(
                (k for k in answer_field if isinstance(k, str) and k.startswith(underscore_prefix) and k[len(underscore_prefix):].isdigit()),
                key=lambda k: int(k[len(underscore_prefix):]),
            )
            if existing_editors:
                count = max(len(existing_editors), hint_count or 0)
                questions[f"tiankongsize{qid}"] = str(count)
            elif existing_underscores:
                count = max(len(existing_underscores), hint_count or 0)
                for idx, ukey in enumerate(existing_underscores, 1):
                    uval = str(answer_field.get(ukey, "") or "")
                    questions[f"answerEditor{qid}{idx}"] = "" if (is_save and src != "cover") else uval
                questions[f"tiankongsize{qid}"] = str(count)
            else:
                comp_fields = build_completion_answer_fields(q, effective_val, blank_count=hint_count)
                questions.update(comp_fields)


class Account:
    username = None
    password = None

    def __init__(self, _username, _password):
        register_account_secret(_username)
        register_account_secret(_password)
        self.username = _username
        self.password = _password


class RateLimiter:
    def __init__(self, call_interval):
        self.last_call = time.time()
        self.lock = threading.Lock()
        self.call_interval = call_interval

    def limit_rate(self, random_time=False, random_min=0.0, random_max=1.0):
        with self.lock:
            now = time.time()
            extra = random.uniform(random_min, random_max) if random_time else 0.0
            # Reserve the wake time before sleeping so other workers do not
            # queue on this lock for the whole delay. The random pause counts
            # toward the interval, matching the previous single-thread timing.
            wake = max(now + extra, self.last_call + self.call_interval)
            self.last_call = wake
            delay = wake - now
        if delay > 0:
            time.sleep(delay)


class StudyResult(Enum):
    SUCCESS = 0
    FORBIDDEN = 1  # 403
    ERROR = 2
    # SKIPPED = 4  -- intentionally skipped to preserve compatibility with
    # existing stored status values (see git history for rationale).
    SKIPPED = 4

    @classmethod
    def _non_failure(cls):
        # Non-failure results; checked in is_failure().
        # Defined as a classmethod because Enum's metaclass intercepts
        # class-body frozenset assignments and would treat them as members.
        return frozenset({cls.SUCCESS, cls.SKIPPED})

    def is_failure(self):
        return self not in self._non_failure()

class CookieSessionExpiredError(RuntimeError):
    """缓存 Cookie 登录态在业务请求中失效且无法恢复时抛出。"""


def _is_login_page_response(resp) -> bool:
    if resp is None:
        return False
    url = getattr(resp, "url", "")
    text = getattr(resp, "text", "")
    if isinstance(url, str) and "passport2.chaoxing.com" in url:
        return True
    if isinstance(text, str) and any(marker in text for marker in _LOGIN_PAGE_MARKERS):
        return True
    return False


class Chaoxing:
    def __init__(self, account: Account = None, tiku: Tiku = None, **kwargs):
        self.account = account
        self.cipher = AESCipher()
        self.tiku = tiku
        self.kwargs = kwargs
        self.captcha_handler = kwargs.get("captcha_handler")
        self.preview_callback = kwargs.get("preview_callback")
        self.on_video_preview = kwargs.get("on_video_preview")
        self.on_quiz_preview = kwargs.get("on_quiz_preview")
        self.session_manager = SessionManager(account.username if account else None)
        self._closed = False
        self._root_course_list_html = None
        self._used_cached_cookie_login = False
        self.rate_limiter = RateLimiter(0.5) # 其他接口速率限制比较松
        self.video_log_limiter = RateLimiter(2) # 上报进度极其容易卡验证码，限制2s一次
        self._captcha_lock = threading.Lock()
        self._captcha_generation = 0
        self._captcha_passed = False

    CAPTCHA_ATTEMPTS = 3
    DEFAULT_REPORT_TIME_INTERVAL = 60
    MIN_REPORT_TIME_INTERVAL = 1
    MAX_REPORT_TIME_INTERVAL = 300

    def solve_captcha(self, cancel_check=None) -> bool:
        """Pass the platform's verification page once for all worker threads.

        Threads that hit the page while another thread is solving it wait and
        reuse that result instead of submitting their own attempt.
        """
        if _is_cancelled(cancel_check):
            return False
        manual_handler = self.captcha_handler if callable(self.captcha_handler) else self.kwargs.get("captcha_handler")
        has_manual_handler = callable(manual_handler)
        if not CAPTCHA_PROTOCOL_VERIFIED and not has_manual_handler:
            logger.warning("验证码自动处理尚待真实样本验证，请在浏览器中手动完成验证")
            return False
        seen = self._captcha_generation
        while not self._captcha_lock.acquire(timeout=0.1):
            if _is_cancelled(cancel_check):
                return False
        try:
            if _is_cancelled(cancel_check):
                return False
            if self._captcha_generation != seen:
                if self._captcha_passed:
                    self.session_manager.get_session()  # Refresh this worker's cookie snapshot.
                return self._captcha_passed
            passed = False
            try:
                solver = CxCaptcha(self.session_manager, self.account.username if self.account else None)
                attempt_with_fallback = getattr(solver, "attempt_with_fallback", None)
                if has_manual_handler and callable(attempt_with_fallback):
                    try:
                        passed = bool(
                            attempt_with_fallback(
                                manual_handler=manual_handler,
                                max_ocr_attempts=self.CAPTCHA_ATTEMPTS,
                                cancel_check=lambda: _is_cancelled(cancel_check),
                            )
                        )
                    except Exception as exc:
                        logger.warning("验证码交互式处理失败: {}", redact(exc))
                        passed = False
                    if passed:
                        logger.info("验证码已通过")
                elif CAPTCHA_PROTOCOL_VERIFIED:
                    for attempt in range(1, self.CAPTCHA_ATTEMPTS + 1):
                        if _is_cancelled(cancel_check):
                            break
                        try:
                            passed = solver.attempt(cancel_check=lambda: _is_cancelled(cancel_check))
                        except Exception as exc:
                            logger.warning("验证码第 {} 次识别失败: {}", attempt, exc)
                        if passed:
                            logger.info("验证码已自动通过")
                            break
                        if attempt < self.CAPTCHA_ATTEMPTS and _wait_for_cancel(1, cancel_check):
                            break
                if not passed and not _is_cancelled(cancel_check):
                    logger.error("验证码自动识别失败，请在浏览器中打开学习通手动完成验证后重试")
            finally:
                self._captcha_passed = passed
                self._captcha_generation += 1
            return passed and not _is_cancelled(cancel_check)
        finally:
            self._captcha_lock.release()

    def login(self, login_with_cookies=False):
        self._root_course_list_html = None
        account_name = self.account.username if self.account else None
        if login_with_cookies:
            self.session_manager.update_cookies()
            session = self.session_manager.get_session()
            has_uid = bool(self._cookie_value('_uid') or self._cookie_value('UID'))
            if has_uid and is_cookie_verified(account_name, session.cookies):
                self._used_cached_cookie_login = True
                logger.debug("命中 Cookie 验活短缓存，跳过重复远程校验")
                return {"status": True, "msg": "登录成功"}

            self._used_cached_cookie_login = False
            logger.info("Logging in with cookies")
            validation = self._check_cookie_session()
            if validation.transient:
                logger.warning(
                    "Cookie 登录校验遇到临时网络/服务异常（{}），保留本地 Cookie 缓存不予清除",
                    validation.status.value,
                )
                return {
                    "status": False,
                    "msg": validation.error or "网络连接异常，无法校验登录状态，请稍后重试",
                    "transient": True,
                    "error_kind": validation.status.value,
                }
            if not validation.ok:
                invalidate_cookie_verify_cache(account_name)
                logger.warning("Cookie 登录校验失败，尝试使用账号密码重新登录")
                if self.account and self.account.username and self.account.password:
                    return self.login(login_with_cookies=False)
                return {
                    "status": False,
                    "msg": validation.error or "cookies 已失效，请更新 cookies 或提供账号密码",
                }
            session = self.session_manager.get_session()
            self.session_manager.set_cookies(session.cookies)
            save_cookies(session, account_name)
            record_cookie_verified(account_name, self.session_manager.get_session().cookies)
            logger.info("登录成功...")
            return {"status": True, "msg": "登录成功"}

        self._used_cached_cookie_login = False
        invalidate_cookie_verify_cache(account_name)
        if not self.account or not self.account.username or not self.account.password:
            return {"status": False, "msg": "用户名或密码不能为空"}
        # A fresh login must not inherit cookies from an earlier login attempt.
        self.session_manager.set_cookies({})
        _session = self.session_manager.get_session()
        _url = "https://passport2.chaoxing.com/fanyalogin"
        _data = {
            "fid": "-1",
            "uname": self.cipher.encrypt(self.account.username),
            "password": self.cipher.encrypt(self.account.password),
            "refer": "https%3A%2F%2Fi.chaoxing.com",
            "t": True,
            "forbidotherlogin": 0,
            "validate": "",
            "doubleFactorLogin": 0,
            "independentId": 0,
        }
        logger.trace("正在尝试登录...")
        resp = _session.post(_url, headers=gc.HEADERS, data=_data, timeout=HTTP_TIMEOUT)
        resp.raise_for_status()
        result = self._parse_json_dict(resp, "登录")
        if result is None:
            return {"status": False, "msg": "登录接口返回数据格式异常，请稍后重试"}
        if result.get("status") is True:
            save_cookies(_session, self.account.username)
            self.session_manager.set_cookies(_session.cookies)
            logger.info("登录成功...")
            return {"status": True, "msg": "登录成功"}
        else:
            return {"status": False, "msg": str(result.get("msg2", "登录失败"))}

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self.session_manager.close()
        finally:
            close_tiku = getattr(self.tiku, 'close', None)
            if callable(close_tiku):
                close_tiku()

    def _check_cookie_session(self) -> CookieValidationResult:
        session = self.session_manager.get_session()
        if not (self._cookie_value('_uid') or self._cookie_value('UID')):
            return CookieValidationResult(
                status=CookieValidationStatus.EXPIRED,
                error="cookies 已失效，请更新 cookies 或提供账号密码",
            )

        result = validate_cookie_session(
            session,
            timeout=8,
            is_login_page=_is_login_page_response,
        )
        if result.ok:
            self._root_course_list_html = result.response_text
        return result

    def _validate_cookie_session(self) -> bool:
        return self._check_cookie_session().ok

    def get_fid(self):
        return self._cookie_value('fid') or "1024"

    def _cookie_value(self, name):
        values = {cookie.value for cookie in self.session_manager.get_session().cookies
                  if cookie.name == name and cookie.value}
        if len(values) > 1:
            raise ValueError(f'登录会话包含冲突的 {name}，请重新登录')
        return next(iter(values), None)

    def get_uid(self):
        uid = self._cookie_value('_uid') or self._cookie_value('UID')
        if uid:
            return uid
        raise ValueError("Cannot get uid !")

    def get_display_name(self) -> str:
        """Return the logged-in user's Chaoxing display name, or empty string if unavailable."""
        return fetch_account_display_name(self.session_manager.get_session())

    def get_course_list(self, cancel_check=None):
        return self._fetch_course_list(cancel_check=cancel_check, _allow_relogin=True)

    def _handle_expired_cached_session(self, cancel_check=None, *, _allow_relogin: bool):
        account_name = self.account.username if self.account else None
        invalidate_cookie_verify_cache(account_name)
        if _allow_relogin and self._used_cached_cookie_login:
            logger.warning("检测到缓存 Cookie 登录态已失效，正在重新执行完整登录校验")
            relogin = self.login(login_with_cookies=True)
            if relogin.get("status"):
                return self._fetch_course_list(cancel_check=cancel_check, _allow_relogin=False)
            raise CookieSessionExpiredError(relogin.get("msg") or "cookies 已失效，请重新登录")
        return None

    def _fetch_course_list(self, cancel_check=None, *, _allow_relogin: bool = True):
        _session = self.session_manager.get_session()
        _url = "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata"
        _data = {"courseType": 1, "courseFolderId": 0, "query": "", "superstarClass": 0}
        logger.trace("正在读取所有的课程列表...")

        # 接口突然抽风, 增加headers
        # 有可能只是referer的问题
        _headers = {
            "Referer": "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/interaction?moocDomain=https://mooc1-1.chaoxing.com/mooc-ans",
        }
        cached = self._root_course_list_html
        self._root_course_list_html = None
        if cached is None:
            _resp = self._post_past_captcha(_session, _url, cancel_check, headers=_headers, data=_data)
            _resp.raise_for_status()
            if _is_login_page_response(_resp):
                recovered = self._handle_expired_cached_session(cancel_check, _allow_relogin=_allow_relogin)
                if recovered is not None:
                    return recovered
            cached = _resp.text
        # logger.trace(f"原始课程列表内容:\n{cached}")
        logger.info("课程列表读取完毕...")
        course_list = decode_course_list(cached)

        _interaction_url = "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/interaction"
        _interaction_resp = self._get_past_captcha(_session, _interaction_url, cancel_check)
        _interaction_resp.raise_for_status()
        if _is_login_page_response(_interaction_resp):
            recovered = self._handle_expired_cached_session(cancel_check, _allow_relogin=_allow_relogin)
            if recovered is not None:
                return recovered
        course_folder = decode_course_folder(_interaction_resp.text)
        for folder in course_folder:
            _data = {
                "courseType": 1,
                "courseFolderId": folder["id"],
                "query": "",
                "superstarClass": 0,
            }
            _resp = self._post_past_captcha(_session, _url, cancel_check, data=_data)
            _resp.raise_for_status()
            course_list += decode_course_list(_resp.text)
        return course_list

    def get_course_point(self, _courseid, _clazzid, _cpi):
        _session = self.session_manager.get_session()
        _url = f"https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid={_courseid}&clazzid={_clazzid}&cpi={_cpi}&ut=s"
        logger.trace("开始读取课程所有章节...")
        _resp = _session.get(_url)
        _resp.raise_for_status()
        # logger.trace(f"原始章节列表内容:\n{_resp.text}")
        logger.info("课程章节读取成功...")
        return decode_course_point(_resp.text)

    def get_face_qr(
        self,
        course: dict,
        point: dict,
        job: dict | None = None,
        cancel_check=None,
    ) -> tuple[str, dict, requests.Session] | None:
        if _is_cancelled(cancel_check):
            return None
        session = self.session_manager.get_session()
        tree_resp = session.get(
            "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse",
            params={
                "courseid": course["courseId"],
                "clazzid": course["clazzId"],
                "cpi": course["cpi"],
                "ut": "s",
            },
            timeout=HTTP_TIMEOUT,
            allow_redirects=False,
        )
        tree_status = getattr(tree_resp, "status_code", 200)
        if isinstance(tree_status, int) and tree_status != 200:
            return None
        tree_enc = parse_tree_enc(tree_resp.text)
        if not tree_enc:
            return None
        register_secret(tree_enc)

        if _is_cancelled(cancel_check):
            return None
        current_id = str(point["id"])
        study_resp = session.get(
            "https://mooc1.chaoxing.com/mycourse/studentstudy",
            params={
                "chapterId": current_id,
                "courseId": course["courseId"],
                "clazzid": course["clazzId"],
                "cpi": course["cpi"],
                "enc": tree_enc,
                "mooc2": 1,
                "hidetype": 0,
                "fanyaVersion": 0,
            },
            timeout=HTTP_TIMEOUT,
            allow_redirects=False,
        )
        study_status = getattr(study_resp, "status_code", 200)
        if isinstance(study_status, int) and study_status != 200:
            return None
        study_html = study_resp.text
        tokens = parse_study_tokens(study_html)
        if not tokens:
            return None

        course_context = {
            "courseId": course["courseId"],
            "clazzId": course["clazzId"],
            "cpi": course["cpi"],
        }
        if job is None:
            if not has_face_demand(study_html):
                return None
            jobs, _ = self.get_job_list(course_context, point, cancel_check=cancel_check)
            if _is_cancelled(cancel_check):
                return None
            candidates = [item for item in jobs if item.get("type") == "video"]
            page_jobid = tokens.get("videoJobId")
            page_objectid = tokens.get("chapterVideoObjectId")
            if page_jobid or page_objectid:
                candidates = [
                    item for item in candidates
                    if (not page_jobid or str(item.get("jobid", "")) == page_jobid)
                    and (not page_objectid or str(item.get("objectid", "")) == page_objectid)
                ]
            if len(candidates) != 1:
                return None
            job = candidates[0]

        tokens = fill_tokens_from_job(tokens, job, current_id)
        payload = produce_face_qr(session, tokens)
        return point.get("title", ""), payload, session

    def get_job_list(self, course: dict, point: dict, cancel_check=None) -> tuple[list[dict], dict]:
        if _is_cancelled(cancel_check):
            return [], {}
        _session = self.session_manager.get_session()
        self.rate_limiter.limit_rate()
        job_list = []
        job_info = {}
        passed_jobs = []
        cards_params = {
            "clazzid": course["clazzId"],
            "courseid": course["courseId"],
            "knowledgeid": point["id"],
            "ut": "s",
            "cpi": course["cpi"],
            "v": "2025-0424-1038-3",
            "mooc2": 1
        }

        # Card indexes are contiguous. Stop at the first page without a card
        # payload, when cardcount confirms the final page, or when num=0 is an
        # explicit single-tab empty page. Seven remains the cap.
        known_card_count = None
        if isinstance(point, dict):
            known_card_count = _parse_card_count_value(point.get("cardcount"))
            if known_card_count is None:
                known_card_count = _parse_card_count_value(point.get("cardCount"))
        pages_fetched = 0

        for _possible_num in range(7):
            if _is_cancelled(cancel_check):
                return [], {}
            if known_card_count is not None and _possible_num >= known_card_count:
                break

            cards_params.update({"num": str(_possible_num)})
            _resp = self._get_past_captcha(_session, "https://mooc1.chaoxing.com/mooc-ans/knowledge/cards",
                                           cancel_check, params=cards_params)
            if _is_cancelled(cancel_check):
                return [], {}
            _resp.raise_for_status()
            if _resp.status_code != 200:
                raise RequestException(f"任务卡片请求失败: HTTP {_resp.status_code}")
            pages_fetched += 1
            if not card_page_has_payload(_resp.text):
                break

            _job_list, _job_info = decode_course_card(_resp.text)
            if _job_info.get("notOpen", False):
                # 直接返回, 节省一次请求
                logger.info("该章节未开放")
                return [], _job_info

            for _item in _job_list:
                if isinstance(_item, dict):
                    _item.setdefault("card_num", str(_possible_num))
                    _item.setdefault("knowledgeid", str(point["id"]))
            job_list += _job_list
            passed_jobs.extend(_job_info.get('passed_jobs', []))
            job_info.update(_job_info)

            page_card_count = extract_card_count(_resp.text)
            if page_card_count is not None:
                known_card_count = (
                    page_card_count
                    if known_card_count is None
                    else max(known_card_count, page_card_count)
                )
            if known_card_count is not None and (_possible_num + 1) >= known_card_count:
                break
            if (
                _possible_num == 0
                and known_card_count is None
                and not _job_list
                and not _job_info.get("passed_jobs")
                and card_page_has_attachments(_resp.text) is False
                and not card_page_has_multi_tabs(_resp.text)
            ):
                break

        job_info['passed_jobs'] = passed_jobs
        if _is_cancelled(cancel_check):
            return [], {}
        if not job_list and not passed_jobs:
            result = self.study_emptypage(course, point, cancel_check=cancel_check)
            if result != StudyResult.SUCCESS:
                raise RequestException(f"空页面任务失败: {point.get('title', point.get('id'))}")
            job_info['empty'] = True
        logger.debug(
            "章节任务点读取完成: 页数={}, 待办={}, 已通过={}",
            pages_fetched,
            len(job_list),
            len(passed_jobs),
        )

        return job_list, job_info

    def _request_past_captcha(self, session, send, url, cancel_check=None, **kwargs):
        """Send a read-only request; after a verification page, pass it and retry.

        Reads here have no side effects, so a second attempt is safe. A page
        that is still a verification page raises CaptchaNotPassed: it is never
        page content.
        """
        response = send(url, **kwargs)
        if not is_captcha_response(response):
            return response
        logger.warning("请求触发验证码")
        if self.solve_captcha(cancel_check) and not _is_cancelled(cancel_check):
            response.close()
            response = send(url, **kwargs)
            if not is_captcha_response(response):
                return response
        response.close()
        raise CaptchaNotPassed()

    def _get_past_captcha(self, session, url, cancel_check=None, **kwargs):
        return self._request_past_captcha(session, session.get, url, cancel_check, **kwargs)

    def _post_past_captcha(self, session, url, cancel_check=None, **kwargs):
        return self._request_past_captcha(session, session.post, url, cancel_check, **kwargs)

    def get_enc(self, clazzId, jobid, objectId, playingTime, duration, userid):
        return md5(
            f"[{clazzId}][{userid}][{jobid}][{objectId}][{playingTime * 1000}][d_yHJ!$pdA~5][{duration * 1000}][0_{duration}]".encode()
        ).hexdigest()

    @staticmethod
    def _parse_video_log_passed(resp: requests.Response) -> bool:
        try:
            payload = resp.json()
        except ValueError as exc:
            logger.warning("解析视频进度响应失败: {}, 摘要={}", exc, truncated(resp.text))
            return False
        if not isinstance(payload, dict):
            logger.warning("视频进度响应格式异常: {}", truncated(resp.text))
            return False
        return bool(payload.get("isPassed", False))

    @staticmethod
    def _get_video_resume_time_seconds(play_time_ms, duration_seconds: int) -> int:
        play_time_seconds = int(play_time_ms) // 1000
        return play_time_seconds if 0 <= play_time_seconds < duration_seconds else 0

    def video_progress_log(
            self,
            _session,
            _course,
            _job,
            _job_info,
            _dtoken,
            _duration,
            _playingTime,
            _type: str = "Video",
            headers: Optional[dict] = None,
            cancel_check=None,
            _isdrag: int | str = "3",
    ) -> tuple[bool, int]:

        if headers is None:
            logger.warning("null headers")
            headers = gc.VIDEO_HEADERS

        self.video_log_limiter.limit_rate(random_time=True, random_max=2)

        if "courseId" in _job["otherinfo"]:
            logger.error(_job["otherinfo"])
            raise RuntimeError("this is not possible")

        user_id = self.get_uid()
        enc = self.get_enc(_course["clazzId"], _job["jobid"], _job["objectid"], _playingTime, _duration, user_id)
        params = {
            "clazzId": _course["clazzId"],
            "playingTime": _playingTime,
            "duration": _duration,
            "clipTime": f"0_{_duration}",
            "objectId": _job["objectid"],
            "otherInfo": _job["otherinfo"],
            "courseId": _course["courseId"],
            "jobid": _job["jobid"],
            "userid": user_id,
            "isdrag": str(_isdrag),
            "view": "pc",
            "enc": enc,
            "dtype": _type
        }

        _url = (
            f"https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/"
            f"{_course['cpi']}/"
            f"{_dtoken}"
        )


        face_capture_enc = _job["videoFaceCaptureEnc"]
        att_duration = _job["attDuration"]
        att_duration_enc = _job["attDurationEnc"]

        if face_capture_enc:
            params["videoFaceCaptureEnc"] = face_capture_enc
        if att_duration:
            params["attDuration"] = att_duration
        if att_duration_enc:
            params["attDurationEnc"] = att_duration_enc

        def send():
            nonlocal _session
            try:
                resp = _session.get(_url, params=params, headers=headers)
            except (requests.exceptions.ConnectionError, requests.exceptions.Timeout):
                if _is_cancelled(cancel_check):
                    raise
                reset_fn = getattr(self.session_manager, "reset_connections", None)
                if callable(reset_fn):
                    try:
                        reset_fn()
                        _session = self.session_manager.get_session()
                    except Exception as reset_exc:
                        logger.debug("视频进度上报重连复位失败: {}", reset_exc)
                retry_headers = {**headers, "Connection": "close"}
                resp = _session.get(_url, params=params, headers=retry_headers)
            if not is_captcha_response(resp):
                return resp
            # A verification page means this report was rejected, not counted.
            # Replaying it once after the pass is not the connection-failure
            # replay that reports must avoid: nothing reached the counter.
            logger.warning("视频进度上报触发验证码")
            if not self.solve_captcha(cancel_check):
                return resp
            if _is_cancelled(cancel_check):
                return resp
            resp.close()
            params["_t"] = get_timestamp()
            return _session.get(_url, params=params, headers=headers)

        rt = _job['rt']
        if not rt:
            rt_search = re.search(r"-rt_([1d])", _job['otherinfo'])
            if rt_search:
                rt_char = rt_search.group(1)
                rt = "0.9" if rt_char == "d" else "1"
                logger.trace(f"Got rt from otherinfo: {rt}")

        if rt:
            logger.trace(f"Got rt: {rt}")
            _job['rt'] = str(rt)
            params.update({"rt": rt,
                           "_t": get_timestamp()})
            resp = send()
        else:
            logger.warning("Failed to get rt")
            for rt in [0.9, 1]:
                params.update({"rt": rt,
                               "_t": get_timestamp()})
                resp = send()
                if is_captcha_response(resp):
                    break
                if resp.status_code == 200:
                    if _is_login_page_response(resp):
                        logger.error(
                            "视频进度上报命中登录页，登录会话已失效，请重新登录 (jobid={})",
                            _job.get("jobid"),
                        )
                        return False, 401
                    _job['rt'] = str(rt)
                    logger.trace(truncated(resp.text))
                    return self._parse_video_log_passed(resp), 200
                elif resp.status_code == 403:
                    logger.warning("出现403报错, 正常尝试切换rt")

                else:
                    logger.warning("未知错误 jobid={}, status_code={}, 摘要:\n{}",
                                   _job.get("jobid"),
                                   resp.status_code,
                                   resp.text[:200]
                    )
                    break

        if is_captcha_response(resp):
            logger.error("验证码未通过，跳过当前任务点；请在浏览器中手动完成验证")
            return False, 403

        if resp.status_code == 200:
            if _is_login_page_response(resp):
                logger.error(
                    "视频进度上报命中登录页，登录会话已失效，请重新登录 (jobid={})",
                    _job.get("jobid"),
                )
                return False, 401
            logger.trace(truncated(resp.text))
            return self._parse_video_log_passed(resp), 200

        elif resp.status_code == 403:
            logger.debug(
                "视频进度上报返回403, jobid={}, 摘要={}",
                _job.get("jobid"),
                resp.text[:200],
            )

            # 若出现两个rt参数都返回403的情况, 则跳过当前任务
            logger.error("出现403报错, 尝试修复无效, 正在跳过当前任务点...")
            logger.error("请求url: {}", resp.url)
            logger.error("请求头: {}", dict(_session.headers) | headers)
            return False, 403

        logger.error(f"未知错误: {resp.status_code}")
        logger.error("请求url: {}", resp.url)
        logger.error("请求头：{}", dict(_session.headers) | headers)
        return False, resp.status_code


    def _refresh_video_status(self, session: requests.Session, job: dict, _type: Literal["Video", "Audio"],
                              cancel_check=None) -> Optional[dict]:
        self.rate_limiter.limit_rate(random_time=True, random_max=0.2)
        headers = gc.VIDEO_HEADERS if _type == "Video" else gc.AUDIO_HEADERS
        info_url = (
            f"https://mooc1.chaoxing.com/ananas/status/{job['objectid']}?"
            f"k={self.get_fid()}&flag=normal"
        )
        try:
            resp = self._get_past_captcha(session, info_url, cancel_check, timeout=8, headers=headers)
        except RequestException as exc:
            logger.debug("刷新视频状态失败: {}", exc)
            return None

        if resp.status_code != 200:
            logger.debug("刷新视频状态返回码异常: {}", resp.status_code)
            logger.debug(resp.text)
            return None

        try:
            data = resp.json()
        except ValueError as exc:
            logger.debug("解析视频状态响应失败: {}", exc)
            return None

        if data.get("status") == "success":
            return data

        return None

    def _recover_after_forbidden(self, session: requests.Session, job: dict, _type: Literal["Video", "Audio"],
                                 cancel_check=None):
        # Keep this login instance's session. The account's persisted file may
        # have been updated by a different login while this course was running.
        return self._refresh_video_status(session, job, _type, cancel_check)


    def card_state(
        self,
        session: requests.Session,
        course: dict,
        job: dict,
        job_info: Optional[dict] = None,
        cancel_check=None,
    ) -> Optional[bool]:
        """Read-only check of whether Chaoxing shows ``job`` as passed on its knowledge/cards page.

        Returns ``True`` (passed), ``False`` (present and not passed), or ``None`` (indeterminate /
        missing card context).
        """
        if _is_cancelled(cancel_check) or not isinstance(job, dict) or not isinstance(course, dict):
            return None
        knowledge_id = str(
            job.get("knowledgeid")
            or (job_info.get("knowledgeid") if isinstance(job_info, dict) else "")
            or ""
        ).strip()
        if not knowledge_id:
            return None
        card_num = job.get("card_num")
        num_str = str(card_num) if card_num is not None and str(card_num).strip() != "" else "0"
        params = {
            "clazzid": course.get("clazzId", ""),
            "courseid": course.get("courseId", ""),
            "knowledgeid": knowledge_id,
            "ut": "s",
            "cpi": course.get("cpi", ""),
            "v": "2025-0424-1038-3",
            "mooc2": 1,
            "num": num_str,
        }
        try:
            resp = self._get_past_captcha(
                session,
                "https://mooc1.chaoxing.com/mooc-ans/knowledge/cards",
                cancel_check,
                params=params,
                timeout=8,
            )
        except Exception as exc:
            logger.debug("读取任务点卡片状态失败: {}", exc)
            return None
        if getattr(resp, "status_code", None) != 200:
            return None
        cards_data = _parse_card_arg_json(getattr(resp, "text", "") or "")
        if not isinstance(cards_data, dict):
            return None
        attachments = cards_data.get("attachments")
        if not isinstance(attachments, list):
            return None
        matched = [c for c in attachments if isinstance(c, dict) and same_card(c, job)]
        if not matched:
            return None
        return any(_normalize_bool(c.get("isPassed", False)) for c in matched)

    def card_passed(
        self,
        session: requests.Session,
        course: dict,
        job: dict,
        job_info: Optional[dict] = None,
        cancel_check=None,
    ) -> bool:
        """Return True iff the read-only knowledge/cards page confirms ``job`` is passed."""
        return self.card_state(session, course, job, job_info, cancel_check=cancel_check) is True

    @staticmethod
    def _parse_int_field(value) -> Optional[int]:
        if value is None or isinstance(value, bool):
            return None
        try:
            if isinstance(value, float):
                if value != value:  # NaN
                    return None
                return int(value)
            if isinstance(value, int):
                return value
            text = str(value).strip()
            if not text:
                return None
            return int(float(text))
        except (TypeError, ValueError):
            return None

    def _confirm_video_end(
        self,
        session: requests.Session,
        course: dict,
        job: dict,
        job_info: dict,
        dtoken: str,
        duration: int,
        _type: Literal["Video", "Audio"],
        headers: dict,
        cancel_check=None,
    ) -> StudyResult:
        """Confirm video completion after the first end isdrag=4 returned isPassed=False.

        Polls read-only card state with escalating delays (3s, 6s, 12s) before sending at most
        one additional isdrag=4 and a final read-only card check (5s), avoiding captcha-triggering
        isdrag=4 request storms.
        """
        name = job.get("name", job.get("jobid", ""))
        for idx, wait_seconds in enumerate(VIDEO_END_CONFIRM_WAITS, 1):
            logger.info("已到结尾，等待平台确认（第 {} 次查看任务点）: {}", idx, name)
            if _wait_for_cancel(wait_seconds, cancel_check):
                logger.warning("已停止, 中断当前任务: {}", name)
                return StudyResult.SKIPPED
            if self.card_passed(session, course, job, job_info, cancel_check=cancel_check):
                logger.info("平台已确认完成（任务点显示完成）: {}", name)
                return StudyResult.SUCCESS

        passed, state = self.video_progress_log(
            session,
            course,
            job,
            job_info,
            dtoken,
            duration,
            duration,
            _type,
            headers=headers,
            cancel_check=cancel_check,
            _isdrag=4,
        )
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED
        if passed:
            logger.info("任务完成: {}", name)
            return StudyResult.SUCCESS
        if state == 403:
            logger.warning("结尾确认上报返回 403/验证码，不再重复上报，改为查看任务点状态: {}", name)

        if _wait_for_cancel(VIDEO_END_FINAL_WAIT, cancel_check):
            logger.warning("已停止, 中断当前任务: {}", name)
            return StudyResult.SKIPPED
        if self.card_passed(session, course, job, job_info, cancel_check=cancel_check):
            logger.info("平台已确认完成（任务点显示完成）: {}", name)
            return StudyResult.SUCCESS

        logger.error("视频结束点确认仍未通过 (isPassed=false)，终止当前任务防止死循环与验证码拦截: {}", name)
        return StudyResult.ERROR

    @classmethod
    def _parse_report_time_interval(cls, job_info: Optional[dict] = None, default: Optional[int] = None) -> int:
        fallback = cls.DEFAULT_REPORT_TIME_INTERVAL if default is None else int(default)
        if not isinstance(job_info, dict) or "reportTimeInterval" not in job_info:
            return fallback
        parsed = cls._parse_int_field(job_info.get("reportTimeInterval"))
        if parsed is None or parsed <= 0:
            return fallback
        return max(cls.MIN_REPORT_TIME_INTERVAL, min(cls.MAX_REPORT_TIME_INTERVAL, parsed))

    def _get_video_wait_time(self, job_info: Optional[dict] = None) -> int:
        return self._parse_report_time_interval(job_info, default=self.DEFAULT_REPORT_TIME_INTERVAL)

    @staticmethod
    def _extract_video_streams(video_info: Optional[dict]) -> tuple[str, list[str]]:
        """Extract primary stream URL and fallback mirror URLs from an ananas/status payload."""
        if not isinstance(video_info, dict):
            return "", []
        candidates: list[str] = []
        seen: set[str] = set()

        def _add_url(raw) -> None:
            if not isinstance(raw, str):
                return
            cleaned = raw.strip()
            if not cleaned or not cleaned.lower().startswith(("http://", "https://")):
                return
            if cleaned not in seen:
                seen.add(cleaned)
                candidates.append(cleaned)

        for key in ("http", "https", "httphd", "httpsd", "url", "mp4"):
            _add_url(video_info.get(key))

        for list_key in ("mirrors", "cdn", "durl", "urls"):
            entries = video_info.get(list_key)
            if not isinstance(entries, (list, tuple)):
                continue
            for item in entries:
                if isinstance(item, str):
                    _add_url(item)
                elif isinstance(item, dict):
                    for subkey in ("url", "http", "https"):
                        _add_url(item.get(subkey))

        if not candidates:
            return "", []
        return candidates[0], candidates[1:]

    @staticmethod
    def _normalize_preview_source(raw_source: str, is_covered: bool) -> str:
        raw = str(raw_source or "").strip().lower()
        if raw in {"cache", "answer_cache", "local_cache", "cached"}:
            return "cache"
        if raw in {"ai", "llm"} or raw.startswith(("ai_", "ai-")):
            if raw in {"ai_exact", "ai_fuzzy", "ai_same", "ai_same_hit"}:
                return "tiku"
            return "ai"
        if raw in {"manual", "human", "edited", "review"}:
            return "manual"
        if raw in {"tiku", "ocs", "local", "local_same", "bank", "cover"}:
            return "tiku"
        return "tiku" if is_covered else "manual"

    @classmethod
    def _build_quiz_preview_questions(
        cls,
        q_list,
        *,
        include_answers: bool,
    ) -> list[dict]:
        items: list[dict] = []
        if not isinstance(q_list, (list, tuple)):
            return items
        for q in q_list:
            if not isinstance(q, dict):
                continue
            qid = str(q.get("id") or "")
            stem = str(q.get("title") or q.get("stem") or "")
            qtype = str(q.get("type") or "")
            if include_answers:
                answer = str(
                    (q.get("answerField") or {}).get(f"answer{qid}", "")
                    or q.get("_raw_answer")
                    or ""
                )
                is_covered = q.get(f"answerSource{qid}") == "cover"
                source = cls._normalize_preview_source(q.get("_answer_origin", ""), is_covered)
            else:
                answer = ""
                source = "manual"
            items.append({
                "id": qid,
                "stem": stem,
                "type": qtype,
                "answer": answer,
                "source": source,
            })
        return items

    def _emit_video_preview(
        self,
        *,
        video_id,
        title,
        stream_url: str = "",
        mirrors: Optional[list[str]] = None,
        position: float = 0.0,
        duration: float = 0.0,
        paused: bool = False,
        updated_at: Optional[float] = None,
    ) -> None:
        video_cb = self.on_video_preview if callable(self.on_video_preview) else self.kwargs.get("on_video_preview")
        generic_cb = self.preview_callback if callable(self.preview_callback) else self.kwargs.get("preview_callback")
        if not callable(video_cb) and not callable(generic_cb):
            return
        payload = {
            "video_id": "" if video_id is None else str(video_id),
            "title": "" if title is None else str(title),
            "stream_url": "" if stream_url is None else str(stream_url),
            "mirrors": list(mirrors) if mirrors else [],
            "position": float(position),
            "duration": float(duration),
            "paused": bool(paused),
            "updated_at": float(updated_at) if updated_at is not None else time.time(),
        }
        if callable(video_cb):
            try:
                video_cb(dict(payload))
            except Exception as exc:
                logger.debug("视频实时预览回调执行失败: {}", redact(exc))
        if callable(generic_cb):
            try:
                generic_cb("video", dict(payload))
            except Exception as exc:
                logger.debug("通用实时预览回调(video)执行失败: {}", redact(exc))

    def _emit_quiz_preview(
        self,
        *,
        title,
        stage: str,
        questions: Optional[list[dict]] = None,
        updated_at: Optional[float] = None,
    ) -> None:
        quiz_cb = self.on_quiz_preview if callable(self.on_quiz_preview) else self.kwargs.get("on_quiz_preview")
        generic_cb = self.preview_callback if callable(self.preview_callback) else self.kwargs.get("preview_callback")
        if not callable(quiz_cb) and not callable(generic_cb):
            return
        payload = {
            "title": "" if title is None else str(title),
            "stage": str(stage),
            "questions": [dict(item) for item in (questions or []) if isinstance(item, dict)],
            "updated_at": float(updated_at) if updated_at is not None else time.time(),
        }
        if callable(quiz_cb):
            try:
                quiz_cb(dict(payload))
            except Exception as exc:
                logger.debug("答题实时预览回调执行失败: {}", redact(exc))
        if callable(generic_cb):
            try:
                generic_cb("quiz", dict(payload))
            except Exception as exc:
                logger.debug("通用实时预览回调(quiz)执行失败: {}", redact(exc))

    def study_video(
        self,
        _course,
        _job,
        _job_info,
        _speed: float = 1.0,
        _type: Literal["Video", "Audio"] = "Video",
        progress_callback=None,
        cancel_check=None,
    ) -> StudyResult:
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED
        _session = self.session_manager.get_session()

        headers = gc.VIDEO_HEADERS if _type == "Video" else gc.AUDIO_HEADERS
        _video_info = self._refresh_video_status(_session, _job, _type, cancel_check)
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED

        if not isinstance(_video_info, dict):
            logger.error("获取视频信息失败, 跳过任务: {}", _job["name"])
            return StudyResult.ERROR

        _dtoken = str(_video_info.get("dtoken") or "").strip()
        duration = self._parse_int_field(_video_info.get("duration"))
        if not _dtoken or duration is None:
            logger.error("视频状态缺少有效的 dtoken 或 duration, 跳过任务: {}", _job["name"])
            return StudyResult.ERROR

        # Time in the real world: last_iter, gc.THRESHOLD
        # Time in the video (can be scaled with the speed factor): duration, play_time, last_log_time, wait_time

        if duration <= 0:
            logger.info("视频时长为0，跳过: {}", _job["name"])
            return StudyResult.SUCCESS

        raw_play_time_ms = self._parse_int_field(_job.get("playTime", 0)) or 0
        raw_play_time = raw_play_time_ms // 1000
        play_time = self._get_video_resume_time_seconds(raw_play_time_ms, duration)
        if raw_play_time >= duration:
            logger.info(
                "视频续播点 {}s 已达到或超过总时长 {}s，按官方播放器规则从 0s 重新播放: {}",
                raw_play_time,
                duration,
                _job["name"],
            )
        last_log_time = None
        last_iter = time.time()
        wait_time = self._get_video_wait_time(_job_info)
        video_id = str(_job.get("objectid") or _job.get("jobid") or "")
        video_title = str(_job.get("name") or _job.get("title") or _video_info.get("filename") or "")
        stream_url, mirrors = self._extract_video_streams(_video_info)

        logger.info(f"开始任务: {_job['name']}, 总时长: {duration}s, 已进行: {play_time}s")

        # 首次上报进度
        if callable(progress_callback):
            try:
                progress_callback(_course, _job, float(play_time), float(duration))
            except Exception as exc:
                logger.debug(f"视频进度回调执行失败(初始): {exc}")
        self._emit_video_preview(
            video_id=video_id,
            title=video_title,
            stream_url=stream_url,
            mirrors=mirrors,
            position=float(play_time),
            duration=float(duration),
            paused=False,
        )

        pbar = _open_progress(duration, play_time, _job["name"])
        final_preview_emitted = False

        try:
            forbidden_retry = 0
            max_forbidden_retry = 2
            near_end_checked = False
            passed = False
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED

            while not passed:
                if _is_cancelled(cancel_check):
                    return StudyResult.SKIPPED
                if last_log_time is None or play_time - last_log_time >= wait_time or play_time >= duration:
                    is_initial_report = last_log_time is None
                    is_finish_report = play_time >= duration
                    isdrag_val = 4 if is_finish_report else 3
                    passed, state = self.video_progress_log(_session, _course, _job, _job_info, _dtoken, duration,
                                                            int(play_time), _type, headers=headers,
                                                            cancel_check=cancel_check,
                                                            _isdrag=isdrag_val)
                    if _is_cancelled(cancel_check):
                        return StudyResult.SKIPPED

                    if state == 403:
                        if forbidden_retry >= max_forbidden_retry:
                            logger.warning("403重试失败, 跳过当前任务")
                            return StudyResult.FORBIDDEN
                        forbidden_retry += 1
                        logger.warning(
                            "出现403报错, 正在尝试刷新会话状态 (第{}次)",
                            forbidden_retry,
                        )
                        if _wait_for_cancel(random.uniform(2, 4), cancel_check):
                            return StudyResult.SKIPPED
                        refreshed_meta = self._recover_after_forbidden(_session, _job, _type, cancel_check)
                        if not isinstance(refreshed_meta, dict):
                            logger.error("会话恢复失败，未能获取刷新后的视频元数据: {}", _job["name"])
                            return StudyResult.ERROR
                        fresh_dtoken = str(refreshed_meta.get("dtoken") or "").strip()
                        fresh_duration = self._parse_int_field(refreshed_meta.get("duration"))
                        if not fresh_dtoken or fresh_duration is None or fresh_duration <= 0:
                            logger.error(
                                "会话恢复失败，刷新后的元数据缺少有效的 dtoken 或 duration: {}",
                                _job["name"],
                            )
                            return StudyResult.ERROR
                        _dtoken = fresh_dtoken
                        # The refreshed duration must feed the next enc/clipTime,
                        # otherwise every later report replays the stale value
                        # and keeps hitting 403 until the task is skipped.
                        duration = fresh_duration
                        if refreshed_meta.get("playTime") is not None:
                            parsed_pt = self._parse_int_field(refreshed_meta.get("playTime"))
                            if parsed_pt is not None:
                                play_time = self._get_video_resume_time_seconds(parsed_pt, duration)
                            else:
                                logger.debug("刷新后的 playTime 无法解析，保持当前进度: {}", refreshed_meta.get("playTime"))
                                play_time = min(play_time, duration)
                        else:
                            play_time = min(play_time, duration)
                        last_log_time = None
                        last_iter = time.time()
                        refreshed_url, refreshed_mirrors = self._extract_video_streams(refreshed_meta)
                        if refreshed_url:
                            stream_url, mirrors = refreshed_url, refreshed_mirrors
                        self._emit_video_preview(
                            video_id=video_id,
                            title=video_title,
                            stream_url=stream_url,
                            mirrors=mirrors,
                            position=float(play_time),
                            duration=float(duration),
                            paused=False,
                        )

                        logger.debug("Refreshed token: {}, duration: {}, play_time: {}", _dtoken, duration, play_time)
                        continue

                    elif not passed and state != 200:
                        return StudyResult.ERROR

                    wait_time = self._get_video_wait_time(_job_info)
                    last_log_time = play_time
                    if passed:
                        break

                    # Near-end already-recorded video (playTime >= duration - 5): check card state /
                    # send one isdrag=4, and if still unpassed reset play_time=0 to re-watch cleanly.
                    if (
                        is_initial_report
                        and not is_finish_report
                        and not near_end_checked
                        and play_time > 0
                        and play_time >= duration - 5
                    ):
                        near_end_checked = True
                        if self.card_passed(_session, _course, _job, _job_info, cancel_check=cancel_check):
                            logger.info("平台确认已完成（按已记录的进度）: {}", _job["name"])
                            break
                        end_passed, end_state = self.video_progress_log(
                            _session,
                            _course,
                            _job,
                            _job_info,
                            _dtoken,
                            duration,
                            duration,
                            _type,
                            headers=headers,
                            cancel_check=cancel_check,
                            _isdrag=4,
                        )
                        if _is_cancelled(cancel_check):
                            return StudyResult.SKIPPED
                        if end_passed:
                            logger.info("平台确认已完成（按已记录的进度）: {}", _job["name"])
                            break
                        if end_state != 200:
                            return StudyResult.FORBIDDEN if end_state == 403 else StudyResult.ERROR
                        logger.warning(
                            "平台记录已看到结尾（{}/{}s）但未确认完成，从头重新观看: {}",
                            int(play_time),
                            duration,
                            _job["name"],
                        )
                        play_time = 0
                        reset_passed, reset_state = self.video_progress_log(
                            _session,
                            _course,
                            _job,
                            _job_info,
                            _dtoken,
                            duration,
                            0,
                            _type,
                            headers=headers,
                            cancel_check=cancel_check,
                            _isdrag=3,
                        )
                        if _is_cancelled(cancel_check):
                            return StudyResult.SKIPPED
                        if reset_passed:
                            logger.info("平台确认已完成: {}", _job["name"])
                            break
                        if reset_state != 200:
                            return StudyResult.FORBIDDEN if reset_state == 403 else StudyResult.ERROR
                        last_log_time = 0
                        last_iter = time.time()
                        pbar.n = 0
                        continue

                    if is_finish_report:
                        end_result = self._confirm_video_end(
                            _session,
                            _course,
                            _job,
                            _job_info,
                            _dtoken,
                            duration,
                            _type,
                            headers,
                            cancel_check=cancel_check,
                        )
                        if end_result == StudyResult.SUCCESS:
                            self._emit_video_preview(
                                video_id=video_id,
                                title=video_title,
                                stream_url=stream_url,
                                mirrors=mirrors,
                                position=float(duration),
                                duration=float(duration),
                                paused=True,
                            )
                            final_preview_emitted = True
                        return end_result

                now = time.time()
                raw_dt = now - last_iter
                last_iter = now
                if raw_dt > VIDEO_SUSPEND_GUARD_SECONDS:
                    logger.warning(
                        "检测到系统休眠或进程挂起（单次间隔 {:.1f}s > {:.0f}s），忽略异常时长跳变: {}",
                        raw_dt,
                        VIDEO_SUSPEND_GUARD_SECONDS,
                        _job["name"],
                    )
                # Since uploading the progress takes time, we assume that the video is still playing
                # in the background, guarded against OS sleep/suspend jumps.
                dt = clamp_watch_elapsed(raw_dt) * _speed
                play_time = min(duration, play_time + dt)

                pbar.n = int(play_time)
                try:
                    pbar.refresh()
                except OSError as exc:
                    logger.debug("进度条刷新失败: {}", exc)

                # 实时上报进度给外部（如 Web 前端）
                if callable(progress_callback):
                    try:
                        progress_callback(_course, _job, float(play_time), float(duration))
                    except Exception as exc:
                        logger.debug(f"视频进度回调执行失败: {exc}")
                self._emit_video_preview(
                    video_id=video_id,
                    title=video_title,
                    stream_url=stream_url,
                    mirrors=mirrors,
                    position=float(play_time),
                    duration=float(duration),
                    paused=False,
                )

                if _wait_for_cancel(gc.THRESHOLD, cancel_check):
                    logger.warning("已停止, 中断当前任务: {}", _job['name'])
                    return StudyResult.SKIPPED

            logger.info("任务完成: {}", _job['name'])
            self._emit_video_preview(
                video_id=video_id,
                title=video_title,
                stream_url=stream_url,
                mirrors=mirrors,
                position=float(duration),
                duration=float(duration),
                paused=True,
            )
            final_preview_emitted = True
            return StudyResult.SUCCESS
        finally:
            if not final_preview_emitted:
                self._emit_video_preview(
                    video_id=video_id,
                    title=video_title,
                    stream_url=stream_url,
                    mirrors=mirrors,
                    position=float(play_time),
                    duration=float(duration),
                    paused=True,
                )
            try:
                pbar.close()
            except OSError as exc:
                logger.debug("进度条关闭失败: {}", exc)

    def study_document(self, _course, _job, cancel_check=None) -> StudyResult:
        """
        Study a document in Chaoxing platform.

        This method makes a GET request to fetch document information for a given course and job.

        Args:
            _course (dict): Dictionary containing course information with keys:
                - courseId: ID of the course
                - clazzId: ID of the class
            _job (dict): Dictionary containing job information with keys:
                - jobid: ID of the job
                - otherinfo: String containing node information
                - jtoken: Authentication token for the job

        Returns:
            StudyResult: SUCCESS when the document read is acknowledged
        """
        _session = self.session_manager.get_session()
        node_match = re.findall(r'nodeId_(.*?)-', _job['otherinfo'])
        knowledge_id = node_match[0] if node_match else ''
        _url = "https://mooc1.chaoxing.com/ananas/job/document?" + urlencode({
            "jobid": _job['jobid'],
            "knowledgeid": knowledge_id,
            "courseid": _course['courseId'],
            "clazzid": _course['clazzId'],
            "jtoken": _job['jtoken'],
            "_dc": get_timestamp(),
        })
        try:
            _resp = self._get_past_captcha(_session, _url, cancel_check)
        except CaptchaNotPassed:
            return StudyResult.ERROR
        if _resp.status_code != 200:
            return StudyResult.ERROR
        else:
            return StudyResult.SUCCESS

    _WORK_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
    _MAX_WORK_REDIRECTS = 6

    def _fetch_work_page(self, session, url, params, cancel_check, max_retries=3, delay=1):
        """拉取章节检测页面, 直到响应能解码出题目; 返回 (response, questions)。

        逐跳校验 3xx Location，仅允许受信任的 mooc*.chaoxing.com HTTPS 测验路径，
        防止重定向泄露账号 Cookie 到外部主机。

        FIXME: Use tenacity for retrying.
        """
        safe_url = canonical_work_url(url)
        retries = 0
        last_work_err = ""
        while retries < max_retries:
            if _is_cancelled(cancel_check):
                return None, None
            try:
                current_url = safe_url
                current_params = params
                _resp = None
                for _ in range(self._MAX_WORK_REDIRECTS + 1):
                    _resp = self._get_past_captcha(
                        session,
                        current_url,
                        cancel_check,
                        params=current_params,
                        allow_redirects=False,
                    )
                    current_params = None
                    if _is_cancelled(cancel_check) or _resp is None:
                        if _resp is not None and callable(getattr(_resp, "close", None)):
                            _resp.close()
                        return None, None
                    status_code = getattr(_resp, "status_code", None)
                    if status_code in self._WORK_REDIRECT_STATUSES:
                        headers = getattr(_resp, "headers", None) or {}
                        location = headers.get("Location") or headers.get("location")
                        if callable(getattr(_resp, "close", None)):
                            _resp.close()
                        if not location:
                            raise ValueError("测验页面重定向缺少目标地址")
                        current_url = canonical_work_url(location, base=current_url)
                        continue
                    break
                else:
                    raise ValueError("测验页面重定向次数过多")

                resp_url = str(getattr(_resp, "url", "") or current_url)
                resp_text = str(getattr(_resp, "text", "") or "")
                resp_status = getattr(_resp, "status_code", None)

                # 检测到反爬验证码页时退避重试，避免连续请求加重风控
                if is_captcha_page(resp_url, resp_text):
                    last_work_err = "fetch:超星要求输入图片验证码"
                    logger.warning("章节测验页面触发验证码拦截，退避等待后重试 ({}/{})", retries + 1, max_retries)
                    retries += 1
                    if retries >= max_retries:
                        raise CaptchaNotPassed("超星要求输入图片验证码")
                    if _wait_for_cancel(max(3.0, float(delay)) * retries, cancel_check):
                        return None, None
                    continue

                # 未创建完成该测验则不进行答题，目前遇到的情况是未创建完成等同于没题目
                if '教师未创建完成该测验' in resp_text:
                    raise PermissionError("教师未创建完成该测验")

                # 已批阅视图无需重试或解码作答表单
                if is_graded_work_page(resp_url, resp_text):
                    return (_resp, {"submitted_status": "已批阅", "questions": []})

                if resp_status != 200:
                    last_work_err = (
                        f"fetch:HTTP {resp_status}"
                        if resp_status is not None
                        else "fetch:HTTP unknown"
                    )
                    logger.warning(
                        f"无效响应 (Code: {resp_status if resp_status is not None else 'Unknown'}), 重试中... ({retries + 1}/{max_retries})"
                    )
                    retries += 1
                    if _wait_for_cancel(max(3.0, float(delay)) * retries, cancel_check):
                        return None, None
                    continue

                with self.session_manager.context():
                    questions = decode_questions_info(resp_text)

                if questions.get("submitted_status") or questions.get("questions"):
                    return (_resp, questions)

                # 对 200 但无题目的页面进行分类：已提交/已关闭属于不可重试终态，避免白白重试
                empty_kind = classify_empty_work_page(200, resp_text)
                if empty_kind == "submitted":
                    return (_resp, {"submitted_status": "已提交", "questions": []})
                if empty_kind == "closed":
                    raise PermissionError("章节测验已截止或未到作答时间")

                last_work_err = "fetch:empty"
                logger.warning(
                    f"无效响应 (Code: {getattr(_resp, 'status_code', 'Unknown')}), 重试中... ({retries + 1}/{max_retries})")

            except CaptchaNotPassed:
                raise
            except requests.exceptions.RequestException as e:
                last_work_err = f"fetch:{type(e).__name__}"
                logger.warning(f"请求失败: {str(e)[:50]}, 重试中... ({retries + 1}/{max_retries})")
            retries += 1
            if _wait_for_cancel(delay * (2 ** retries), cancel_check):
                return None, None
        exc = MaxRetryExceeded(f"超过最大重试次数 ({max_retries})")
        if last_work_err:
            exc._work_err = last_work_err
        raise exc

    def _apply_work_answer(self, q, res, origin_html, *, source_label: str = "") -> bool:
        """Match and write one question's answer into answerField; True if covered by bank."""
        answer = ""
        found = False
        if not res:
            answer = _random_answer(q, q["options"], origin_html)
            q[f'answerSource{q["id"]}'] = "random"
            q["_answer_origin"] = "random"
            q["_raw_answer"] = answer
        else:
            matched = match_answer(res, q, self.tiku.true_list, self.tiku.false_list)
            answer = matched.answer or ""
            if matched.fields:
                q["answerField"].update(matched.fields)
            if answer and q.get("type") == "completion":
                expected_n = self._expected_blank_count(q)
                if expected_n > 1:
                    q["answerField"].setdefault(f'tiankongsize{q["id"]}', str(expected_n))

            if not answer:
                logger.warning("找到答案但答案未能匹配 -> {}\t随机选择答案", truncated(res, limit=240))
                answer = _random_answer(q, q["options"], origin_html)
                q[f'answerSource{q["id"]}'] = "random"
                q["_answer_origin"] = "random"
                q["_raw_answer"] = answer
            else:
                q[f'answerSource{q["id"]}'] = "cover"
                q["_answer_origin"] = source_label or "tiku"
                q["_raw_answer"] = str(res)
                found = True
        q["answerField"][f'answer{q["id"]}'] = answer
        title_preview = truncated(q["title"], limit=200)
        answer_preview = truncated(answer, limit=240)
        if found:
            logger.info("{} 命中题库并填写答案：{}", title_preview, answer_preview)
        else:
            logger.info("{} 填写答案为：{}", title_preview, answer_preview)
        return found

    def _handle_work_question(self, q, cancel_check, origin_html) -> bool:
        """Fill one answer; True only when it came from the question bank."""
        if _is_cancelled(cancel_check):
            return False
        logger.debug("当前题目信息 -> {}", truncated(q))
        # 添加搜题延迟 #428 - 默认0s延迟
        query_delay = self.kwargs.get("query_delay", 0)
        if query_delay:
            if _wait_for_cancel(query_delay, cancel_check):
                return False
        if _is_cancelled(cancel_check):
            return False
        # An undecodable encrypted font goes straight to the no-answer path.
        diagnostics = getattr(self.tiku, "query_diagnostics", None)
        diag_before = len(diagnostics) if isinstance(diagnostics, list) else 0
        res = None if q.get("undecodable") else self.tiku.query(q)
        if _is_cancelled(cancel_check):
            return False
        source_label = ""
        if isinstance(diagnostics, list) and len(diagnostics) > diag_before:
            for item in reversed(diagnostics[diag_before:]):
                if isinstance(item, dict) and item.get("status") == "selected" and item.get("source"):
                    source_label = str(item.get("source") or "")
                    break
        if not source_label:
            source_label = str(getattr(self.tiku, "last_query_source", "") or "")
        return self._apply_work_answer(q, res, origin_html, source_label=source_label)

    def _query_work_questions(self, q_list, cancel_check, origin_html) -> int:
        """Query all questions via batch path when supported, otherwise single-question fallback."""
        found_answers = 0
        if getattr(self.tiku, "SUPPORTS_BATCH_QUERY", False) is True and callable(getattr(self.tiku, "query_batch", None)):
            query_delay = self.kwargs.get("query_delay", 0)
            with self.session_manager.context():
                batch_answers = self.tiku.query_batch(
                    q_list,
                    cancel_check=cancel_check,
                    query_delay=query_delay,
                    wait_fn=lambda seconds: _wait_for_cancel(seconds, cancel_check),
                )
            if _is_cancelled(cancel_check):
                return found_answers
            meta_list = getattr(self.tiku, "last_batch_meta", None) or []
            for idx, q in enumerate(q_list):
                if _is_cancelled(cancel_check):
                    return found_answers
                res = batch_answers[idx] if idx < len(batch_answers) else None
                source = ""
                if idx < len(meta_list) and isinstance(meta_list[idx], dict):
                    source = str(meta_list[idx].get("source") or "")
                found_answers += int(self._apply_work_answer(q, res, origin_html, source_label=source))
            return found_answers

        for q in q_list:
            if _is_cancelled(cancel_check):
                return found_answers
            with self.session_manager.context():
                found_answers += int(self._handle_work_question(q, cancel_check, origin_html))
        return found_answers

    def _resolve_submit_mode(self) -> str:
        raw_mode = getattr(self.tiku, "SUBMIT_MODE", None)
        if raw_mode in ("save", "review", "auto"):
            getter = getattr(self.tiku, "get_submit_mode", None)
            if callable(getter):
                mode = getter()
                if mode in ("save", "review", "auto"):
                    return mode
            return raw_mode
        return "save" if self.tiku.get_submit_params() == "1" else "auto"

    @staticmethod
    def _expected_blank_count(q: dict) -> int:
        return expected_blank_count(q)

    @staticmethod
    def _review_options(options_raw) -> list[dict]:
        parsed = parse_options(options_raw)
        if parsed:
            return [{"label": label, "text": text} for label, text in parsed]
        if not options_raw:
            return []
        lines = options_raw if isinstance(options_raw, list) else str(options_raw).splitlines()
        return [{"label": "", "text": str(line).strip()} for line in lines if str(line).strip()]

    def _build_quiz_review_payload(self, _course, _job, _job_info, questions, cover_rate, found_answers) -> dict:
        q_items = []
        for q in questions["questions"]:
            qid = str(q["id"])
            answer_val = str((q.get("answerField") or {}).get(f"answer{qid}", "") or "")
            q_items.append({
                "id": qid,
                "title": str(q.get("title") or ""),
                "type": str(q.get("type") or ""),
                "options": self._review_options(q.get("options")),
                "options_raw": str(q.get("options") or ""),
                "answer": answer_val,
                "raw_answer": str(q.get("_raw_answer") or answer_val),
                "source": str(q.get("_answer_origin") or q.get(f"answerSource{qid}", "") or "random"),
                "is_random": q.get(f"answerSource{qid}") != "cover",
                "blank_count": self._expected_blank_count(q),
            })
        return {
            "course_id": str(_course.get("courseId", "")),
            "course_name": str(_course.get("title", "")),
            "chapter_name": str(_job_info.get("chapter_title") or _job.get("chapter_title") or ""),
            "quiz_title": str(_job.get("title") or _job.get("name") or questions.get("title") or "章节测验"),
            "work_id": str(questions.get("workId") or _job.get("jobid", "")),
            "cover_rate": round(cover_rate, 1),
            "total_questions": len(questions["questions"]),
            "found_answers": found_answers,
            "questions": q_items,
        }

    def _format_answer_for_bank(self, q: dict, answer_val: str) -> str:
        """Convert edited form value (e.g. 'B' or 'AC' or 'true') to bank-friendly text."""
        return format_answer_for_bank(q, answer_val, self.tiku.true_list, self.tiku.false_list)

    def _resolve_ai_db(self):
        return resolve_ai_db(explicit_db=self.kwargs.get("ai_db"), tiku=self.tiku)

    def _apply_review_edits(self, questions: dict, edited_answers: dict, *, save_corrections: bool = False) -> int:
        """Apply editedAnswers from human review and optionally write corrections back to SQLite."""
        if not isinstance(edited_answers, dict) or not edited_answers:
            return 0
        edited_count = 0
        corrections_to_save = []
        for q in questions["questions"]:
            qid = str(q["id"])
            if qid not in edited_answers:
                continue
            new_raw = str(edited_answers[qid] if edited_answers[qid] is not None else "").strip()
            matched = match_answer(new_raw, q, self.tiku.true_list, self.tiku.false_list)
            if matched.answer is not None:
                q["answerField"][f"answer{qid}"] = matched.answer
                if matched.fields:
                    q["answerField"].update(matched.fields)
                applied = matched.answer
            else:
                q["answerField"][f"answer{qid}"] = new_raw
                applied = new_raw
            if applied:
                q[f"answerSource{qid}"] = "cover"
                q["_answer_origin"] = "manual"
                q["_raw_answer"] = new_raw
                edited_count += 1
                if save_corrections:
                    corrections_to_save.append((q, self._format_answer_for_bank(q, new_raw)))

        if save_corrections and corrections_to_save:
            save_review_corrections(
                corrections_to_save,
                true_list=self.tiku.true_list,
                false_list=self.tiku.false_list,
                db=self._resolve_ai_db(),
                already_formatted=True,
                log_prefix="人工核验",
            )
        return edited_count

    @staticmethod
    def _parse_json_dict(resp, label: str) -> Optional[dict]:
        try:
            payload = resp.json()
        except ValueError as exc:
            logger.warning("{}响应 JSON 解析失败: {}, 摘要={}", label, exc, truncated(getattr(resp, "text", "")))
            return None
        if not isinstance(payload, dict):
            logger.warning("{}响应格式异常（期望 JSON 对象）: {}", label, truncated(getattr(resp, "text", "")))
            return None
        return payload

    @staticmethod
    def _format_work_fetch_err(exc: BaseException) -> str:
        tagged = getattr(exc, "_work_err", None)
        if isinstance(tagged, str) and tagged.strip():
            return tagged.strip()
        if isinstance(exc, CaptchaNotPassed):
            detail = re.sub(r"\s+", " ", str(exc)).strip() or "超星要求输入图片验证码"
            return f"fetch:{detail[:120]}"
        resp = getattr(exc, "response", None)
        status_code = getattr(resp, "status_code", None)
        if isinstance(status_code, int):
            return f"fetch:HTTP {status_code}"
        return f"fetch:{type(exc).__name__}"

    @staticmethod
    def _post_work_form(_session, form_data: dict, *, job: Optional[dict] = None) -> tuple[bool, Optional[StudyResult]]:
        """Submit or save the quiz form. Returns (ok, terminal_result_if_failed)."""
        if isinstance(job, dict):
            job.pop("_work_err", None)
        res = _session.post(
            "https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNew",
            data=form_data,
            headers={
                "Host": "mooc1.chaoxing.com",
                "sec-ch-ua-platform": '"Windows"',
                "X-Requested-With": "XMLHttpRequest",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 Edg/129.0.0.0",
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "sec-ch-ua": '"Microsoft Edge";v="129", "Not=A?Brand";v="8", "Chromium";v="129"',
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "sec-ch-ua-mobile": "?0",
                "Origin": "https://mooc1.chaoxing.com",
                "Sec-Fetch-Site": "same-origin",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Dest": "empty",
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6,ja;q=0.5",
            },
        )
        action_label = "提交" if form_data.get("pyFlag") == "" else "保存"
        resp_url = str(getattr(res, "url", "") or "")
        resp_text = str(getattr(res, "text", "") or "")
        if res.status_code == 200:
            res_json = Chaoxing._parse_json_dict(res, f"{action_label}答题")
            if res_json is None:
                if is_captcha_page(resp_url, resp_text):
                    logger.error(f"{action_label}答题失败 -> 超星要求输入图片验证码")
                    if isinstance(job, dict):
                        job["_work_err"] = "submit:超星要求输入图片验证码"
                else:
                    if isinstance(job, dict):
                        job["_work_err"] = "submit:not-json"
                return False, StudyResult.ERROR
            if res_json.get("status"):
                logger.info(f'{action_label}答题成功 -> {res_json.get("msg", "")}')
                if isinstance(job, dict):
                    job.pop("_work_err", None)
                return True, None
            msg = str(res_json.get("msg", ""))
            kind = refusal_kind(msg)
            if kind == "closed":
                logger.warning(f"{action_label}答题失败(作业已过期/已截止/无作答次数，将跳过本作业) -> {msg}")
                return False, StudyResult.SKIPPED
            if kind == "submitted":
                logger.info(f"{action_label}答题提示已提交/已批阅，跳过重复提交 -> {msg}")
                return False, StudyResult.SKIPPED
            logger.error(f"{action_label}答题失败[{kind}] -> {msg}")
            if isinstance(job, dict):
                detail = re.sub(r"\s+", " ", msg).strip()[:120]
                if is_captcha_page(resp_url, resp_text) and "验证码" not in detail:
                    detail = "超星要求输入图片验证码"
                job["_work_err"] = f"submit:{detail or kind or 'refused'}"
            return False, StudyResult.ERROR
        if is_captcha_page(resp_url, resp_text):
            logger.error(f"{action_label}答题失败 -> 超星要求输入图片验证码 (HTTP {res.status_code})")
            if isinstance(job, dict):
                job["_work_err"] = "submit:超星要求输入图片验证码"
        else:
            logger.error(f"{action_label}答题失败 -> {resp_text}")
            if isinstance(job, dict):
                job["_work_err"] = f"submit:HTTP {res.status_code}"
        return False, StudyResult.ERROR

    def _fill_retry_questions(
        self,
        retry_questions: list[dict],
        retry_state: QuizRetryState,
        *,
        has_feedback: bool,
        no_feedback_combo: Optional[dict],
        cancel_check,
        origin_html: str,
    ) -> bool:
        """Populate answers for a quiz retry attempt. Returns False if cancelled or no new combination."""
        if _is_cancelled(cancel_check):
            return False

        if not has_feedback:
            if not no_feedback_combo:
                return False
            for q in retry_questions:
                qid = str(q["id"])
                ans = no_feedback_combo.get(qid, "")
                q["answerField"][f"answer{qid}"] = ans
                q[f"answerSource{qid}"] = "cover" if ans else "random"
            return True

        unlocked_indices: list[int] = []
        constrained_copies: list[dict] = []

        for idx, q in enumerate(retry_questions):
            qid = str(q["id"])
            if qid in retry_state.locked_right:
                locked_ans = retry_state.locked_right[qid]
                q["answerField"][f"answer{qid}"] = locked_ans
                q[f"answerSource{qid}"] = "cover"
                continue
            q_copy = dict(q)
            constraint = retry_state.build_constraint_for(q)
            if constraint:
                q_copy["_retry_constraint"] = constraint
            unlocked_indices.append(idx)
            constrained_copies.append(q_copy)

        if unlocked_indices:
            batch_supported = (
                getattr(self.tiku, "SUPPORTS_BATCH_QUERY", False) is True
                and callable(getattr(self.tiku, "query_batch", None))
            )
            if batch_supported:
                with self.session_manager.context():
                    queried = self.tiku.query_batch(
                        constrained_copies,
                        cancel_check=cancel_check,
                        skip_cache=True,
                        auto_save=False,
                    )
            else:
                queried = []
                for q_copy in constrained_copies:
                    if _is_cancelled(cancel_check):
                        return False
                    with self.session_manager.context():
                        raw_query = getattr(self.tiku, "_query", None)
                        if isinstance(self.tiku, Tiku) and callable(raw_query):
                            queried.append(raw_query(q_copy))
                        else:
                            queried.append(self.tiku.query(q_copy))

            if _is_cancelled(cancel_check):
                return False

            for idx, res in zip(unlocked_indices, queried):
                q = retry_questions[idx]
                qid = str(q["id"])
                qtype = str(q.get("type") or "")
                chosen = ""
                if res:
                    matched = match_answer(res, q, self.tiku.true_list, self.tiku.false_list)
                    if matched.answer:
                        if matched.fields:
                            q["answerField"].update(matched.fields)
                        canon = canonical_objective_answer(matched.answer, qtype) if qtype in OBJECTIVE_TYPES else matched.answer
                        valid_cands = retry_state.valid_candidates_for(q) if qtype in OBJECTIVE_TYPES else []
                        if qtype not in OBJECTIVE_TYPES or not valid_cands or canon in valid_cands:
                            chosen = matched.answer
                if not chosen and qtype in OBJECTIVE_TYPES:
                    fallback = retry_state.pick_fallback_candidate(q)
                    chosen = fallback or retry_state.last_answers.get(qid) or _random_answer(q, q.get("options", ""), origin_html)
                elif not chosen:
                    chosen = retry_state.last_answers.get(qid) or _random_answer(q, q.get("options", ""), origin_html)
                q["answerField"][f"answer{qid}"] = chosen
                q[f"answerSource{qid}"] = "cover" if chosen else "random"

        # Ensure we do not resubmit an already-tried combination
        order = [str(q["id"]) for q in retry_questions]
        proposed = {
            str(q["id"]): (
                canonical_objective_answer(str(q["answerField"].get(f'answer{q["id"]}', "")), str(q.get("type") or ""))
                if str(q.get("type") or "") in OBJECTIVE_TYPES
                else str(q["answerField"].get(f'answer{q["id"]}', "")).strip()
            )
            for q in retry_questions
        }
        if retry_state.has_tried_combination(proposed, order):
            adjusted = False
            for idx in unlocked_indices:
                q = retry_questions[idx]
                qid = str(q["id"])
                if str(q.get("type") or "") not in OBJECTIVE_TYPES:
                    continue
                for cand in retry_state.valid_candidates_for(q):
                    if cand == proposed[qid]:
                        continue
                    trial = {**proposed, qid: cand}
                    if not retry_state.has_tried_combination(trial, order):
                        q["answerField"][f"answer{qid}"] = cand
                        proposed[qid] = cand
                        adjusted = True
                        break
                if adjusted:
                    break
            if not adjusted:
                logger.info("测验重做答案组合与历史尝试重复，停止自动重做")
                return False
        return True

    def _retest_work(self, _session, params: dict, cancel_check=None) -> Optional[str]:
        """调用 /mooc-ans/work/retest 申请新一轮作答，不做盲目重试以免重复扣减重做次数。"""
        if _is_cancelled(cancel_check) or not isinstance(params, dict):
            return None

        work_id = str(params.get("workId") or "").strip()
        work_answer_id = str(params.get("workAnswerId") or "").strip()
        if not work_id or not work_answer_id:
            logger.warning("申请测验重做缺少必填参数 workId/workAnswerId，停止自动重做")
            return None

        allowed_keys = (
            "courseId",
            "classId",
            "workId",
            "workAnswerId",
            "knowledgeid",
            "jobid",
            "originJobId",
            "enc",
            "cpi",
        )
        data = {
            key: str(params[key]).strip()
            for key in allowed_keys
            if params.get(key) is not None and str(params[key]).strip()
        }

        resp = None
        try:
            resp = self._get_past_captcha(
                _session,
                "https://mooc1.chaoxing.com/mooc-ans/work/retest",
                cancel_check,
                params=data,
                timeout=20,
                allow_redirects=False,
            )
            if _is_cancelled(cancel_check) or resp is None:
                return None
            if getattr(resp, "status_code", None) != 200:
                logger.warning(
                    "申请测验重做失败（HTTP {}），摘要={}",
                    getattr(resp, "status_code", "Unknown"),
                    redact(truncated(getattr(resp, "text", ""))),
                )
                return None
            try:
                res = resp.json()
            except ValueError as exc:
                logger.warning(
                    "申请测验重做响应解析失败: {}, 摘要={}",
                    redact(exc),
                    redact(truncated(getattr(resp, "text", ""))),
                )
                return None
        except Exception as exc:
            if not _is_cancelled(cancel_check):
                logger.warning("申请测验重做请求异常: {}", redact(exc))
            return None
        finally:
            if resp is not None and callable(getattr(resp, "close", None)):
                resp.close()

        if not isinstance(res, dict) or not res.get("status"):
            msg = res.get("msg") if isinstance(res, dict) else ""
            logger.warning("平台拒绝测验重做申请: {}", redact(msg or "unknown"))
            return None

        target_url = str(res.get("url") or "").strip()
        if not target_url:
            logger.warning("申请测验重做成功但未返回答题页链接")
            return None
        try:
            return canonical_work_url(target_url)
        except ValueError as exc:
            logger.warning("申请测验重做返回了非受信任链接，已拦截: {}", redact(exc))
            return None

    def _run_failed_quiz_retries(
        self,
        _session,
        _course,
        _job,
        work_url: str,
        work_params: dict,
        initial_questions: list[dict],
        initial_result: dict,
        cancel_check,
    ) -> dict:
        """Auto-retry a failed quiz using grading feedback when explicitly enabled."""
        if getattr(self.tiku, "AUTO_RETRY_ON_FAIL", False) is not True:
            return initial_result

        raw_max = getattr(self.tiku, "MAX_RETRY_ATTEMPTS", 1)
        max_retries = max(1, min(2, raw_max)) if isinstance(raw_max, int) and not isinstance(raw_max, bool) else 1

        result = initial_result
        current_questions = initial_questions
        retry_state = QuizRetryState()
        retry_state.record_submission(current_questions)

        for retry_idx in range(1, max_retries + 1):
            if _is_cancelled(cancel_check):
                logger.info("收到停止信号，中止测验自动重做")
                return result
            if result.get("result_status") != "confirmed" or result.get("passed") is not False:
                return result
            if not result.get("can_redo") or result.get("remaining_redos") == 0:
                logger.info("测验未及格（{} 分），但平台未提供重做入口或剩余次数为 0，不再重做", result.get("score"))
                return result

            has_feedback = bool(result.get("has_question_feedback"))
            no_feedback_combo = None
            if has_feedback:
                counts = retry_state.apply_feedback(current_questions, result.get("questions") or [])
                logger.info(
                    "测验未及格（{} 分），开始第 {}/{} 次自动重做（锁定正确 {} 题，错题 {} 题，半对 {} 题）",
                    result.get("score"),
                    retry_idx,
                    max_retries,
                    counts["right"],
                    counts["wrong"],
                    counts["half"],
                )
            else:
                no_feedback_combo, skip_reason = retry_state.next_no_feedback_combination(current_questions)
                if no_feedback_combo is None:
                    logger.info("测验未及格（{} 分），{}，停止自动重做", result.get("score"), skip_reason)
                    return result
                logger.info(
                    "测验未及格（{} 分，无逐题批改反馈），开始第 {}/{} 次小规模客观题去重重做",
                    result.get("score"),
                    retry_idx,
                    max_retries,
                )

            if _is_cancelled(cancel_check):
                return result

            redo_url = result.get("redo_url")
            retest_params = result.get("retest_params") if isinstance(result.get("retest_params"), dict) else {}
            uses_retest = bool(result.get("uses_retest"))
            if isinstance(redo_url, str) and redo_url.strip():
                try:
                    fetch_url = canonical_work_url(redo_url.strip())
                except ValueError as exc:
                    logger.warning("第 {}/{} 次自动重做链接未通过安全校验，已中止: {}", retry_idx, max_retries, redact(exc))
                    return result
                fetch_params = {}
            elif retest_params or uses_retest:
                merged_retest = {
                    k: v
                    for k, v in {
                        "courseId": work_params.get("courseid"),
                        "classId": work_params.get("clazzId"),
                        "workId": work_params.get("workId"),
                        "knowledgeid": work_params.get("knowledgeid"),
                        "jobid": work_params.get("jobid"),
                        "originJobId": work_params.get("originJobId"),
                        "enc": work_params.get("enc"),
                        "cpi": work_params.get("cpi"),
                    }.items()
                    if v is not None and str(v).strip()
                }
                merged_retest.update(retest_params)
                retest_url = self._retest_work(_session, merged_retest, cancel_check)
                if not retest_url:
                    logger.warning("第 {}/{} 次自动重做申请失败，中止自动重做", retry_idx, max_retries)
                    return result
                try:
                    fetch_url = canonical_work_url(retest_url)
                except ValueError as exc:
                    logger.warning("第 {}/{} 次自动重做返回链接未通过安全校验，已中止: {}", retry_idx, max_retries, redact(exc))
                    return result
                fetch_params = {}
            else:
                try:
                    fetch_url = canonical_work_url(work_url)
                except ValueError as exc:
                    logger.warning("第 {}/{} 次自动重做测验链接未通过安全校验，已中止: {}", retry_idx, max_retries, redact(exc))
                    return result
                fetch_params = work_params

            try:
                redo_resp, retry_form = self._fetch_work_page(_session, fetch_url, fetch_params, cancel_check)
            except Exception as exc:
                logger.warning("第 {}/{} 次自动重做拉取测验页面失败: {}", retry_idx, max_retries, exc)
                return result

            if _is_cancelled(cancel_check) or redo_resp is None or not retry_form:
                return result
            if retry_form.get("submitted_status"):
                logger.warning(
                    "第 {}/{} 次自动重做拉取到的仍是已提交只读页（{}），停止自动重做",
                    retry_idx,
                    max_retries,
                    retry_form.get("submitted_status"),
                )
                return result

            retry_q_list = list(retry_form["questions"])
            ready = self._fill_retry_questions(
                retry_q_list,
                retry_state,
                has_feedback=has_feedback,
                no_feedback_combo=no_feedback_combo,
                cancel_check=cancel_check,
                origin_html=redo_resp.text,
            )
            if not ready or _is_cancelled(cancel_check):
                return result

            retry_state.record_submission(retry_q_list)
            retry_form["pyFlag"] = ""
            _fill_answers_into_form(retry_form, is_save=False)
            del retry_form["questions"]

            retry_reader = WorkResultReader(
                _session, _course, retry_form,
                cancelled=lambda: _is_cancelled(cancel_check),
                wait=lambda seconds: _wait_for_cancel(seconds, cancel_check),
                rate_limit=self.rate_limiter.limit_rate,
            )
            retry_reader.capture_baseline()
            if _is_cancelled(cancel_check):
                return result

            ok, _ = self._post_work_form(_session, retry_form)
            if not ok:
                logger.warning("第 {}/{} 次自动重做提交失败，停止后续重做", retry_idx, max_retries)
                return result

            result = retry_reader.check()
            result["retry_attempt"] = retry_idx
            _job["work_result"] = result
            current_questions = retry_q_list
            if result.get("result_status") == "confirmed":
                logger.info(
                    "第 {}/{} 次自动重做已提交，平台记录成绩：{} 分（及格={}）",
                    retry_idx,
                    max_retries,
                    result.get("score"),
                    result.get("passed"),
                )
            elif result.get("result_status") == "pending_grade":
                logger.info(
                    "第 {}/{} 次自动重做已提交，待批阅：{}",
                    retry_idx,
                    max_retries,
                    result.get("reason"),
                )
                return result
            else:
                logger.warning("第 {}/{} 次自动重做已提交，成绩未确认：{}", retry_idx, max_retries, result.get("reason"))
                return result

        return result

    def study_work(self, _course, _job, _job_info, cancel_check=None) -> StudyResult:
        if _is_cancelled(cancel_check) or not self.tiku or self.tiku.DISABLE:
            return StudyResult.SKIPPED
        # 学习通这里根据参数差异能重定向至两个不同接口, 需要定向至https://mooc1.chaoxing.com/mooc-ans/workHandle/handle
        _session = self.session_manager.get_session()

        _url = "https://mooc1.chaoxing.com/mooc-ans/api/work"

        params = {
            "api": "1",
            "workId": _job["jobid"].replace("work-", ""),
            "jobid": _job["jobid"],
            "originJobId": _job["jobid"],
            "needRedirect": "true",
            "skipHeader": "true",
            "knowledgeid": str(_job_info["knowledgeid"]),
            "ktoken": _job_info["ktoken"],
            "cpi": _job_info["cpi"],
            "ut": "s",
            "clazzId": _course["clazzId"],
            "type": "",
            "enc": _job["enc"],
            "mooc2": "1",
            "courseid": _course["courseId"],
        }

        final_resp = {}
        questions = {}
        job_id = str(_job.get("jobid") or "")
        chapter_id = str(_job_info.get("knowledgeid") or "")
        chapter_title = str(_job_info.get("chapter_title") or _job.get("chapter_title") or "")
        chapter_desc = (
            f"{chapter_title}({chapter_id})"
            if chapter_title and chapter_id
            else (chapter_title or chapter_id or "-")
        )

        quiz_title = str(_job.get("title") or _job.get("name") or chapter_title or "章节测验")

        if isinstance(_job, dict):
            _job.pop("_work_err", None)

        try:
            final_resp, questions = self._fetch_work_page(_session, _url, params, cancel_check)
        except PermissionError as e:
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED
            logger.warning(
                "章节测验不可作答，已跳过（章节={}, jobid={}）: {}",
                chapter_desc,
                job_id or "-",
                e,
            )
            return StudyResult.SKIPPED
        except (AttributeError, KeyError, ValueError, TypeError) as e:
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED
            if isinstance(_job, dict):
                _job["_work_err"] = self._format_work_fetch_err(e)
            self._emit_quiz_preview(title=quiz_title, stage="failed", questions=[])
            logger.error(
                "章节测验页面解析异常（章节={}, jobid={}, {}: {}）",
                chapter_desc,
                job_id or "-",
                type(e).__name__,
                e,
            )
            return StudyResult.ERROR
        except Exception as e:
            if _is_cancelled(cancel_check):
                return StudyResult.SKIPPED
            if isinstance(_job, dict):
                _job["_work_err"] = self._format_work_fetch_err(e)
            self._emit_quiz_preview(title=quiz_title, stage="failed", questions=[])
            logger.error(
                "章节测验请求失败（章节={}, jobid={}, {}: {}）",
                chapter_desc,
                job_id or "-",
                type(e).__name__,
                e,
            )
            return StudyResult.ERROR

        if _is_cancelled(cancel_check) or final_resp is None or not questions:
            return StudyResult.SKIPPED
        submitted_status = questions.get("submitted_status")
        if submitted_status:
            logger.info(
                "章节测验 {} 为只读结果页（{}），视为已提交并跳过",
                _job.get("jobid", ""),
                submitted_status,
            )
            return StudyResult.SUCCESS
        origin_html = final_resp.text  # 用于配合输出网页源码, 帮助修复#391错误
        quiz_title = str(
            _job.get("title") or _job.get("name") or questions.get("title") or chapter_title or "章节测验"
        )

        # 实时预览阶段 1：题目已解析
        self._emit_quiz_preview(
            title=quiz_title,
            stage="questions",
            questions=self._build_quiz_preview_questions(questions["questions"], include_answers=False),
        )

        # 搜题（优先使用支持分批查询的混合题库，兼容旧单题题库）
        total_questions = len(questions["questions"])
        found_answers = self._query_work_questions(questions["questions"], cancel_check, origin_html)
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED

        # 实时预览阶段 2：答案已解析填充
        self._emit_quiz_preview(
            title=quiz_title,
            stage="filled",
            questions=self._build_quiz_preview_questions(questions["questions"], include_answers=True),
        )
        cover_rate = (found_answers / total_questions) * 100 if total_questions else 0.0
        logger.info(f"章节检测题库覆盖率： {cover_rate:.0f}%")

        # 提交模式：save=仅保存 / review=人工核验后提交 / auto=达覆盖率自动提交
        submit_mode = self._resolve_submit_mode()
        edited_count = 0
        if submit_mode == "review":
            review_handler = self.kwargs.get("quiz_review_handler")
            if callable(review_handler):
                review_payload = self._build_quiz_review_payload(
                    _course, _job, _job_info, questions, cover_rate, found_answers
                )
                logger.info(f"章节测验进入人工核验模式（题库覆盖率 {cover_rate:.0f}%），等待用户确认...")
                decision = review_handler(review_payload)
                if _is_cancelled(cancel_check) or not isinstance(decision, dict):
                    logger.info("章节测验人工核验已取消")
                    return StudyResult.SKIPPED
                action = str(decision.get("action") or "skip").strip().lower()
                if action == "skip":
                    logger.info("人工核验选择跳过本章节测验")
                    return StudyResult.SKIPPED
                edited = decision.get("editedAnswers") or {}
                save_corr = bool(decision.get("saveCorrections", False))
                edited_count = self._apply_review_edits(questions, edited, save_corrections=save_corr)
                if edited_count:
                    logger.info(f"人工核验已应用 {edited_count} 道题目的答案修改")
                    self._emit_quiz_preview(
                        title=quiz_title,
                        stage="filled",
                        questions=self._build_quiz_preview_questions(questions["questions"], include_answers=True),
                    )
                questions["pyFlag"] = "" if action == "submit" else "1"
            else:
                logger.warning("当前运行环境不支持人工核验界面，自动降级为仅保存")
                questions["pyFlag"] = "1"
        elif submit_mode == "save":
            questions["pyFlag"] = "1"
        elif cover_rate >= self.tiku.COVER_RATE * 100:
            questions["pyFlag"] = ""
        else:
            questions["pyFlag"] = "1"
            logger.info(f"章节检测题库覆盖率低于{self.tiku.COVER_RATE * 100:.0f}% ，不予提交")

        if questions["pyFlag"] == "1" and found_answers == 0 and edited_count == 0:
            logger.info("题库覆盖率为 0%，无有效答案可保存，已跳过保存请求")
            return StudyResult.SKIPPED

        # 保留题目快照用于自动重做
        submitted_questions = list(questions["questions"])

        # 组建提交表单
        if questions["pyFlag"] == "1":
            _fill_answers_into_form(questions, is_save=True)
        else:
            _fill_answers_into_form(questions, is_save=False)

        del questions["questions"]

        reader = None
        if questions["pyFlag"] == "":
            has_subjective = any(
                str(q.get("type") or "").strip().lower() in ("shortanswer", "translation", "unknown")
                for q in submitted_questions
            )
            reader = WorkResultReader(
                _session, _course, questions,
                cancelled=lambda: _is_cancelled(cancel_check),
                wait=lambda seconds: _wait_for_cancel(seconds, cancel_check),
                rate_limit=self.rate_limiter.limit_rate,
                has_subjective=has_subjective,
            )
            reader.capture_baseline()
        if _is_cancelled(cancel_check):
            return StudyResult.SKIPPED
        ok, failed_result = self._post_work_form(_session, questions, job=_job)
        preview_final_questions = self._build_quiz_preview_questions(submitted_questions, include_answers=True)
        if not ok:
            self._emit_quiz_preview(
                title=quiz_title,
                stage="failed",
                questions=preview_final_questions,
            )
            if isinstance(_job, dict):
                if failed_result == StudyResult.ERROR:
                    _job.setdefault("_work_err", "submit:error")
                else:
                    _job.pop("_work_err", None)
            return failed_result
        self._emit_quiz_preview(
            title=quiz_title,
            stage="saved" if questions["pyFlag"] == "1" else "submitted",
            questions=preview_final_questions,
        )
        if isinstance(_job, dict):
            _job.pop("_work_err", None)
        if reader is not None:
            result = reader.check()
            _job["work_result"] = result
            if result["result_status"] == "confirmed":
                logger.info("章节测验已提交，平台记录成绩：{} 分（不代表全部答对）", result["score"])
                if result.get("passed") is False:
                    result = self._run_failed_quiz_retries(
                        _session, _course, _job, _url, params,
                        submitted_questions, result, cancel_check,
                    )
                    _job["work_result"] = result
            elif result["result_status"] == "pending_grade":
                logger.info("章节测验已提交，待批阅：{}", result["reason"])
            else:
                logger.warning("章节测验已提交，成绩未确认：{}", result["reason"])
        return StudyResult.SKIPPED if questions["pyFlag"] == "1" else StudyResult.SUCCESS

    def study_read(self, _course, _job, _job_info, cancel_check=None) -> StudyResult:
        """
        阅读任务学习, 仅完成任务点, 并不增长时长
        """
        _session = self.session_manager.get_session()
        try:
            _resp = self._get_past_captcha(
                _session,
                "https://mooc1.chaoxing.com/ananas/job/readv2",
                cancel_check,
                params={
                    "jobid": _job["jobid"],
                    "knowledgeid": _job_info["knowledgeid"],
                    "jtoken": _job["jtoken"],
                    "courseid": _course["courseId"],
                    "clazzid": _course["clazzId"],
                },
            )
        except CaptchaNotPassed:
            return StudyResult.ERROR
        if _resp.status_code != 200:
            logger.error(f"阅读任务学习失败 -> [{_resp.status_code}]{_resp.text}")
            return StudyResult.ERROR
        _resp_json = self._parse_json_dict(_resp, "阅读任务学习")
        if _resp_json is None:
            return StudyResult.ERROR
        logger.info(f"阅读任务学习 -> {_resp_json.get('msg', '')}")
        return StudyResult.SUCCESS

    def study_emptypage(self, _course, point, cancel_check=None) -> StudyResult:
        _session = self.session_manager.get_session()
        # &cpi=0&verificationcode=&mooc2=1&microTopicId=0&editorPreview=0
        try:
            _resp = self._get_past_captcha(
                _session,
                "https://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudyAjax",
                cancel_check,
                params={
                    "courseId": _course["courseId"],
                    "clazzid": _course["clazzId"],
                    "chapterId": point["id"],
                    "cpi": _course["cpi"],
                    "verificationcode": "",
                    "mooc2": 1,
                    "microTopicId": 0,
                    "editorPreview": 0,
                },
            )
        except CaptchaNotPassed:
            logger.error(f"空页面任务失败 -> {point['title']}")
            return StudyResult.ERROR
        if _resp.status_code != 200:
            logger.error(f"空页面任务失败 -> [{_resp.status_code}]{point['title']}")
            return StudyResult.ERROR
        else:
            logger.info(f"空页面任务完成 -> {point['title']}")
            return StudyResult.SUCCESS
