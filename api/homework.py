"""Pure-Python HTTP standalone homework discovery, solving, and submission/save workflow.

Submission mode is governed uniformly by the user's ``tiku_config.submit`` setting
(``save`` / ``review`` / ``auto`` + ``cover_rate``), matching chapter quizzes:
- ``save``: temporary save only (``pyFlag="1"``, ``saveStatus="1"``).
- ``review``: pause for human review drawer (submit / save / skip), falling back
  to temporary save when no review handler is available.
- ``auto``: submit (``pyFlag=""``) only when solved coverage meets ``cover_rate``,
  otherwise fall back to temporary save (``pyFlag="1"``).
- Partial success (``allow_partial=True``) is always preserved so failures or
  unsupported questions never overwrite previously saved answers.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import html
import json
import re
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from api.answer import normalize_submit_mode
from api.answer_check import match_answer, parse_options
from api.decode import decode_homework_page
from api.question_images import extract_image_text_with_meta
from api.http_helpers import (
    cancellable_wait,
    check_cancelled,
    check_html,
    request_text,
    request_with_captcha,
    scalar,
)
from api.logger import logger
from api.privacy import redact
from api.review_sync import save_review_corrections
from api.url_policy import UrlMessages, canonical_https_url


DEFAULT_TRUE_LIST: Tuple[str, ...] = ("正确", "对", "T", "True", "true", "√", "✓", "是")
DEFAULT_FALSE_LIST: Tuple[str, ...] = ("错误", "错", "F", "False", "false", "×", "✗", "否")


STUMIDDLE_URL = "https://mooc1.chaoxing.com/visit/stucoursemiddle"
COURSE_STU_URL = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu"
COURSE_URL = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse"
WORK_LIST_URL = "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/list"
WORK_SAVE_FALLBACK_URL = "https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNewWeb"

# 课程「任务」(pageHeader=0) 随堂测验 (activeType=42) 接口
MOBILELEARN_ACTIVE_LIST_URL = "https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist"
MOBILELEARN_QUIZ_DETAIL_URL = "https://mobilelearn.chaoxing.com/v2/apis/quiz/quizDetail2"
MOBILELEARN_QUIZ_SAVE_TEMP_URL = "https://mobilelearn.chaoxing.com/v2/apis/studentQuestion/saveStuAnswerQuizTemp"
MOBILELEARN_QUIZ_SUBMIT_URL = "https://mobilelearn.chaoxing.com/v2/apis/studentQuestion/doQuestionAnswering"
MOBILELEARN_QUIZ_PAGE_URL = "https://mobilelearn.chaoxing.com/page/quiz/stu/answerQuestion2"
MOBILELEARN_ACTIVE_LIST_PAGE_URL = "https://mobilelearn.chaoxing.com/page/active/stuActiveList"
MOBILELEARN_QUIZ_ACTIVE_TYPE = 42

# 暂存与正式提交协议标志常量（与学习通 mooc2 addStudentWorkNewWeb 一致）
SAVE_ONLY_PY_FLAG = "1"
SUBMIT_PY_FLAG = ""
SAVE_STATUS = "1"
# 兼容历史导出名
FORCED_SAVE_ONLY_PY_FLAG = SAVE_ONLY_PY_FLAG
FORCED_SAVE_STATUS = SAVE_STATUS
MAX_WORK_LIST_PAGES = 10
PAGE_THROTTLE_SECONDS = 0.25

PUBLIC_HOMEWORK_FIELDS = (
    "id",
    "course_id",
    "course_title",
    "work_id",
    "work_answer_id",
    "name",
    "title",
    "status",
    "deadline",
    "expired",
    "submitted",
    "not_started",
    "doable",
    "kind",
)

_TRUSTED_MESSAGES = UrlMessages(invalid="作业链接格式无效", untrusted="拒绝非受信任的超星作业地址")
_MOOC_HOST = re.compile(r"mooc\d+(?:-\d+|-ans)?\.chaoxing\.com")
_MOBILELEARN_HOST = re.compile(r"mobilelearn\.chaoxing\.com")
_COURSE_SHELL_PATH = re.compile(
    r"/(?:visit/stucoursemiddle|(?:mooc2-ans/|mooc-ans/)?mycourse/(?:stu|studentcourse))"
)
_WORK_LIST_PATH = re.compile(r"/(?:mooc-ans/)?(?:mooc2/)?work/(?:list|stuworklist|getAllWork)")
_DOWORK_PATH = re.compile(r"/(?:mooc-ans/)?(?:mooc2/)?work/(?:dowork|doHomeWorkNew)")
_WORK_VIEW_PATH = re.compile(r"/(?:mooc-ans/)?(?:mooc2/)?work/(?:view|selectWorkQuestionYiPiYue)")
_SAVE_WORK_PATH = re.compile(r"/(?:mooc-ans/)?work/addStudentWorkNew(?:Web)?")
_MOBILELEARN_QUIZ_PAGE_PATH = re.compile(r"/page/quiz/stu/(?:answerQuestion2|quizStudentQuestion|answerQuestion)")
_MOBILELEARN_ACTIVE_LIST_PATH = re.compile(r"/(?:page/active/stuActiveList|v2/apis/active/student/activelist)")
_MOBILELEARN_API_PATH = re.compile(
    r"/v2/apis/(?:active/student/activelist|quiz/quizDetail2|"
    r"studentQuestion/(?:saveStuAnswerQuizTemp|doQuestionAnswering|reDoQuestionAnswering|getAnswerResult))"
)
_NUMERIC_ID = re.compile(r"\d{1,20}")
_TOKEN_VALUE = re.compile(r"[a-zA-Z0-9_-]{8,128}")
_URL_IN_ATTR_RE = re.compile(r"""['"]((?:https?://[^'"]+|/(?:mooc-ans/)?(?:mooc2/)?work/[^'"]+))['"]""")
_SCRIPT_WORK_LIST_URL_RE = re.compile(
    r"""['"]((?:https?://[^'"+\s]+|/(?:mooc-ans/)?(?:mooc2/)?)work/(?:list|stuworklist|getAllWork)\?[^'"+\s]+)['"]"""
)
_REDIRECTS = {301, 302, 303, 307, 308}

_EXPIRED_KEYWORDS = ("已过期", "已截止", "已结束", "已关闭", "已超时")
_SUBMITTED_KEYWORDS = ("已完成", "已交", "已提交", "待批阅", "已批阅", "已打分", "已完成批阅")
_NOT_STARTED_KEYWORDS = ("未开始", "未开放", "暂未开放", "尚未开始", "未发布")
_PENDING_KEYWORDS = ("未交", "待做", "未完成", "未提交", "已保存", "暂存", "保存", "进行中", "退回", "打回", "重做", "待重做")


def _trusted_homework_url(value: str, *, purpose: str, base: Optional[str] = None) -> str:
    """Validate Chaoxing homework and mobilelearn quiz endpoints and upgrade to canonical HTTPS."""
    def allowed(host: str, parts) -> bool:
        if not re.fullmatch(r"[a-z0-9.-]+", host):
            return False
        is_mooc = bool(_MOOC_HOST.fullmatch(host))
        is_mobilelearn = bool(_MOBILELEARN_HOST.fullmatch(host))
        if not (is_mooc or is_mobilelearn):
            raise ValueError(_TRUSTED_MESSAGES.untrusted)
        if purpose == "course_shell":
            ok = is_mooc and bool(_COURSE_SHELL_PATH.fullmatch(parts.path))
        elif purpose == "work_list":
            ok = is_mooc and bool(_WORK_LIST_PATH.fullmatch(parts.path))
        elif purpose == "dowork":
            ok = is_mooc and bool(_DOWORK_PATH.fullmatch(parts.path))
        elif purpose == "dowork_or_view":
            ok = is_mooc and bool(_DOWORK_PATH.fullmatch(parts.path) or _WORK_VIEW_PATH.fullmatch(parts.path))
        elif purpose == "mobilelearn_quiz":
            ok = is_mobilelearn and bool(_MOBILELEARN_QUIZ_PAGE_PATH.fullmatch(parts.path))
        elif purpose == "mobilelearn_api":
            ok = is_mobilelearn and bool(_MOBILELEARN_API_PATH.fullmatch(parts.path))
        elif purpose == "homework_input":
            ok = (
                is_mooc
                and bool(
                    _DOWORK_PATH.fullmatch(parts.path)
                    or _COURSE_SHELL_PATH.fullmatch(parts.path)
                    or _WORK_LIST_PATH.fullmatch(parts.path)
                )
            ) or (
                is_mobilelearn
                and bool(
                    _MOBILELEARN_QUIZ_PAGE_PATH.fullmatch(parts.path)
                    or _MOBILELEARN_ACTIVE_LIST_PATH.fullmatch(parts.path)
                )
            )
        elif purpose == "save":
            ok = is_mooc and bool(_SAVE_WORK_PATH.fullmatch(parts.path))
        else:
            ok = False
        if not ok:
            raise ValueError(_TRUSTED_MESSAGES.untrusted)
        return True

    return canonical_https_url(value, messages=_TRUSTED_MESSAGES, allowed=allowed, base=base)


def _query_map(url: str) -> Dict[str, str]:
    params: Dict[str, str] = {}
    for key, val in parse_qsl(urlsplit(url).query, keep_blank_values=False):
        lower = key.lower()
        if lower not in params:
            params[lower] = val.strip()
    return params


def parse_homework_url(value: str) -> Dict[str, str]:
    """Validate and parse a Chaoxing standalone homework, task/activity list, or mobilelearn quiz URL.

    Supported formats:
    - ``.../mooc2/work/dowork?courseId=...&classId=...&workId=...`` (direct assignment)
    - ``.../mycourse/stu?courseid=...&clazzid=...&cpi=...&pageHeader=8|0...`` (course homework / task tab)
    - ``.../visit/stucoursemiddle?courseid=...&clazzid=...&cpi=...`` (course redirect shell)
    - ``.../mooc2/work/list?courseId=...&classId=...&cpi=...`` (direct work list)
    - ``https://mobilelearn.chaoxing.com/page/quiz/stu/answerQuestion2|quizStudentQuestion?activeId=...``
    - ``https://mobilelearn.chaoxing.com/page/active/stuActiveList?courseid=...&clazzid=...``
    """
    if not isinstance(value, str) or not value.strip():
        raise ValueError("作业链接不能为空")
    try:
        canonical = _trusted_homework_url(value.strip(), purpose="homework_input")
    except ValueError:
        raise ValueError("请输入有效的超星作业链接（dowork）、随堂测验链接或课程作业/任务列表链接（mycourse/stu）") from None

    parts = urlsplit(canonical)
    host = (parts.hostname or "").lower()
    params = _query_map(canonical)
    course_id = params.get("courseid", "")
    clazz_id = params.get("classid") or params.get("clazzid") or ""
    cpi = params.get("cpi", "")
    fid = params.get("fid", "")
    work_id = params.get("workid") or params.get("workrelationid") or ""
    work_answer_id = params.get("answerid") or params.get("workanswerid") or ""
    active_id = params.get("activeid", "")
    page_header = params.get("pageheader", "")

    if not (_NUMERIC_ID.fullmatch(course_id) and _NUMERIC_ID.fullmatch(clazz_id)):
        raise ValueError("作业链接缺少有效的 courseId 或 classId/clazzid 参数")
    if cpi and not _NUMERIC_ID.fullmatch(cpi):
        raise ValueError("作业链接中的 cpi 参数格式无效")
    if fid and not _NUMERIC_ID.fullmatch(fid):
        raise ValueError("作业链接中的 fid 参数格式无效")

    if _MOBILELEARN_HOST.fullmatch(host) and _MOBILELEARN_QUIZ_PAGE_PATH.fullmatch(parts.path):
        if not _NUMERIC_ID.fullmatch(active_id):
            raise ValueError("随堂测验链接缺少有效的 activeId 参数")
        kind = "mobilelearn_quiz"
        safe_query = [("activeId", active_id), ("courseId", course_id), ("classId", clazz_id)]
        if fid:
            safe_query.append(("fid", fid))
    elif _MOBILELEARN_HOST.fullmatch(host) and _MOBILELEARN_ACTIVE_LIST_PATH.fullmatch(parts.path):
        kind = "active_list"
        safe_query = [("courseid", course_id), ("clazzid", clazz_id)]
        if cpi:
            safe_query.append(("cpi", cpi))
        if fid:
            safe_query.append(("fid", fid))
    elif _DOWORK_PATH.fullmatch(parts.path):
        if not _NUMERIC_ID.fullmatch(work_id):
            raise ValueError("作业答题链接缺少有效的 workId 参数")
        if work_answer_id and not _NUMERIC_ID.fullmatch(work_answer_id):
            raise ValueError("作业答题链接中的 answerId 参数格式无效")
        kind = "dowork"
        safe_query = [("courseId", course_id), ("classId", clazz_id), ("workId", work_id)]
        if cpi:
            safe_query.append(("cpi", cpi))
        if work_answer_id:
            safe_query.append(("answerId", work_answer_id))
    elif _WORK_LIST_PATH.fullmatch(parts.path):
        if not _NUMERIC_ID.fullmatch(cpi):
            raise ValueError("作业列表链接缺少有效的 cpi 参数")
        kind = "work_list"
        safe_query = [("courseId", course_id), ("classId", clazz_id), ("cpi", cpi), ("ut", "s")]
    else:
        if not _NUMERIC_ID.fullmatch(cpi):
            raise ValueError("课程作业列表链接缺少有效的 cpi 参数")
        kind = "course_stu"
        safe_header = page_header if page_header.isdigit() else "8"
        safe_query = [("courseid", course_id), ("clazzid", clazz_id), ("cpi", cpi), ("pageHeader", safe_header)]

    sanitized = urlunsplit(("https", parts.netloc, parts.path, urlencode(safe_query), ""))
    return {
        "kind": kind,
        "url": canonical,
        "sanitized_url": sanitized,
        "courseId": course_id,
        "clazzId": clazz_id,
        "cpi": cpi,
        "fid": fid,
        "workId": work_id,
        "workAnswerId": work_answer_id,
        "activeId": active_id,
        "pageHeader": page_header,
    }


def _extract_shell_tokens(soup: BeautifulSoup, course_html: str, page_url: str = "") -> Tuple[str, str, str, str]:
    """Extract (work_enc, stu_enc, openc, t_val) from a course shell page without conflating workEnc and stuenc."""
    page_q = _query_map(page_url) if page_url else {}

    def _from_inputs(selectors: Tuple[str, ...]) -> str:
        for selector in selectors:
            node = soup.select_one(selector)
            if node is not None:
                val = scalar(node.get("value"))
                if _TOKEN_VALUE.fullmatch(val):
                    return val
        return ""

    work_enc = _from_inputs(("input#workEnc", "input[name='workEnc']"))
    if not work_enc:
        match = re.search(r"""\bworkEnc\s*[:=]\s*['"]([a-zA-Z0-9_-]{8,128})['"]""", course_html)
        if match:
            work_enc = match.group(1)

    stu_enc = _from_inputs(("input#stuenc", "input[name='stuenc']", "input#enc", "input[name='enc']"))
    if not stu_enc:
        cand = page_q.get("enc", "") or page_q.get("stuenc", "")
        if _TOKEN_VALUE.fullmatch(cand):
            stu_enc = cand
    if not stu_enc:
        for pattern in (
            r"""\bstuenc\s*[:=]\s*['"]([a-zA-Z0-9_-]{8,128})['"]""",
            r"""[?&]stuenc=([a-zA-Z0-9_-]{8,128})\b""",
            r"""[?&]enc=([a-zA-Z0-9_-]{16,128})\b""",
        ):
            match = re.search(pattern, course_html)
            if match:
                stu_enc = match.group(1)
                break

    openc = _from_inputs(("input#openc", "input[name='openc']"))
    if not openc:
        cand = page_q.get("openc", "")
        if _TOKEN_VALUE.fullmatch(cand):
            openc = cand
    if not openc:
        match = re.search(r"""\bopenc\s*[:=]\s*['"]([a-zA-Z0-9_-]{8,128})['"]""", course_html)
        if match:
            openc = match.group(1)

    t_val = page_q.get("t", "")
    if not (t_val and t_val.isdigit()):
        t_val = str(int(time.time() * 1000))

    return work_enc, stu_enc, openc, t_val


def extract_work_list_target(
    course_html: str,
    course: Dict[str, Any],
    *,
    page_url: str = "",
) -> Tuple[str, Dict[str, Any]]:
    """Extract Chaoxing mooc2 homework list URL and query params from course shell HTML."""
    soup = check_html(course_html, "课程主页")
    course_id = scalar(course.get("courseId"))
    clazz_id = scalar(course.get("clazzId"))
    cpi = scalar(course.get("cpi"))
    if not (course_id and clazz_id and cpi):
        raise ValueError("缺少课程、班级或账号选课参数")

    work_enc, stu_enc, openc, t_val = _extract_shell_tokens(soup, course_html, page_url)

    def _normalize_direct_target(candidate: str) -> Optional[Tuple[str, Dict[str, Any]]]:
        try:
            url = _trusted_homework_url(html.unescape(candidate), purpose="work_list", base=WORK_LIST_URL)
        except ValueError:
            return None
        parts = urlsplit(url)
        existing = dict(parse_qsl(parts.query, keep_blank_values=True))
        existing.setdefault("courseId", course_id)
        existing.setdefault("classId", clazz_id)
        existing.setdefault("cpi", cpi)
        existing.setdefault("ut", "s")
        if work_enc and not existing.get("enc"):
            existing["enc"] = work_enc
        if stu_enc and not existing.get("stuenc"):
            existing["stuenc"] = stu_enc
        if openc and not existing.get("openc"):
            existing["openc"] = openc
        existing.setdefault("t", t_val)
        clean_url = urlunsplit(("https", parts.netloc, parts.path, "", ""))
        return clean_url, existing

    # 1. Check direct iframe/nav link or data-url pointing to /work/list
    for node in soup.find_all(["iframe", "a", "li", "div"]):
        for attr in ("src", "data-url", "data", "href", "onclick"):
            raw = str(node.get(attr) or "").strip()
            if not raw or not any(tok in raw for tok in ("/work/list", "/work/stuworklist", "/work/getAllWork")):
                continue
            candidate = raw
            if attr == "onclick":
                match = _URL_IN_ATTR_RE.search(raw)
                if not match:
                    continue
                candidate = match.group(1)
            resolved = _normalize_direct_target(candidate)
            if resolved is not None:
                return resolved

    # 1b. Check inline scripts for a complete static /work/list?... URL
    for match in _SCRIPT_WORK_LIST_URL_RE.finditer(course_html):
        resolved = _normalize_direct_target(match.group(1))
        if resolved is not None:
            return resolved

    # 2. Construct /mooc-ans/mooc2/work/list params using workEnc + stuenc + openc
    params: Dict[str, Any] = {
        "courseId": course_id,
        "classId": clazz_id,
        "cpi": cpi,
        "ut": "s",
        "t": t_val,
    }
    if work_enc:
        params["enc"] = work_enc
        if stu_enc:
            params["stuenc"] = stu_enc
    elif stu_enc:
        params["enc"] = stu_enc
    if openc:
        params["openc"] = openc
    return WORK_LIST_URL, params


def _extract_candidate_dowork_url(node, base_url: str) -> str:
    """Extract and validate a Chaoxing dowork URL from a homework list item."""
    candidates: List[str] = []
    for attr in ("data", "data-url", "href", "onclick"):
        val = str(node.get(attr) or "").strip()
        if val:
            candidates.append((attr, val))
    for anchor in node.find_all(["a", "div", "span", "button"]):
        for attr in ("data", "data-url", "href", "onclick"):
            val = str(anchor.get(attr) or "").strip()
            if val and ("dowork" in val.lower() or "dohomeworknew" in val.lower()):
                candidates.append((attr, val))

    for attr, raw in candidates:
        text = html.unescape(raw)
        if attr == "onclick":
            match = _URL_IN_ATTR_RE.search(text)
            if not match:
                continue
            text = match.group(1)
        if "dowork" not in text.lower() and "dohomeworknew" not in text.lower():
            continue
        try:
            return _trusted_homework_url(text, purpose="dowork", base=base_url)
        except ValueError:
            continue
    return ""


def _classify_homework_status(status_text: str, deadline_text: str, has_url: bool) -> Tuple[bool, bool, bool, bool]:
    """Return (expired, submitted, not_started, doable)."""
    st = status_text.strip()
    dl = deadline_text.strip()
    expired = any(k in st for k in _EXPIRED_KEYWORDS) or any(k in dl for k in ("已过期", "已截止", "已结束"))
    submitted = any(k in st for k in _SUBMITTED_KEYWORDS)
    not_started = any(k in st for k in _NOT_STARTED_KEYWORDS)
    doable = bool(has_url and not expired and not submitted and not not_started)
    return expired, submitted, not_started, doable


def parse_homework_list(
    html_content: str,
    course: Dict[str, Any],
    *,
    base_url: str = WORK_LIST_URL,
) -> List[Dict[str, Any]]:
    """Parse Chaoxing mooc2 homework list HTML into structured homework items."""
    soup = check_html(html_content, "课程作业列表")
    course_id = scalar(course.get("courseId"))
    clazz_id = scalar(course.get("clazzId"))
    cpi = scalar(course.get("cpi"))
    course_title = str(course.get("title") or f"课程 {course_id}")[:120]

    # Match mooc2 homework list items
    containers = soup.select(
        ".bottomList ul li, ul.ulDiv > li, .work-list li, li[data*='work'], li[onclick*='goTask'], li[onclick*='goDoWork']"
    )
    if not containers:
        containers = [
            li for li in soup.find_all("li")
            if li.get("data") or li.get("onclick") or li.select_one("a[href*='work']")
        ]
    if not containers:
        compact = re.sub(r"\s+", "", soup.get_text())
        if len(compact) < 200 and any(err in compact for err in ("无权限", "参数错误", "非法请求", "非法访问", "验证失败")):
            raise RuntimeError(f"课程作业列表访问受限：{compact[:80]}")

    items: List[Dict[str, Any]] = []
    seen_ids = set()

    for idx, node in enumerate(containers, 1):
        do_url = _extract_candidate_dowork_url(node, base_url)

        title_el = (
            node.select_one(".overHidden2, .workName, .work-title, .title, h3, h4, p.fl")
            or node.find("a")
        )
        title = title_el.get_text(" ", strip=True) if title_el else ""
        if not title and not do_url:
            continue

        status_el = node.select_one(".status, .workStatus, .pt5, span.fr, p.status")
        status_text = status_el.get_text(" ", strip=True) if status_el else ""
        if not status_text:
            full_text = node.get_text(" ", strip=True)
            for keyword in (*_EXPIRED_KEYWORDS, *_SUBMITTED_KEYWORDS, *_NOT_STARTED_KEYWORDS, *_PENDING_KEYWORDS):
                if keyword in full_text:
                    status_text = keyword
                    break
        status_text = status_text or ("待做" if do_url else "未知")

        deadline_el = node.select_one(".time, .notOver, .deadline, .endTime, .workTime")
        deadline_text = deadline_el.get_text(" ", strip=True) if deadline_el else ""
        if not deadline_text:
            dl_match = re.search(
                r"(?:剩余\s*[^\s，。,;；]+(?:\s*[^\s，。,;；]+)?|截止(?:时间)?\s*[:：]?\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2})?)",
                node.get_text(" ", strip=True),
            )
            if dl_match:
                deadline_text = dl_match.group(0).strip()

        qparams = _query_map(do_url) if do_url else {}
        work_id = (
            qparams.get("workid")
            or qparams.get("workrelationid")
            or scalar(node.get("workid"))
            or scalar(node.get("data-workid"))
            or ""
        )
        work_answer_id = (
            qparams.get("answerid")
            or qparams.get("workanswerid")
            or scalar(node.get("answerid"))
            or scalar(node.get("data-answerid"))
            or ""
        )

        # Skip non-homework navigation <li> elements that lack both work_id and known status
        if not do_url and not work_id and status_text == "未知":
            continue

        expired, submitted, not_started, doable = _classify_homework_status(
            status_text, deadline_text, bool(do_url),
        )

        identity_key = [course_id, clazz_id, work_id or f"idx-{idx}", work_answer_id, title]
        hw_id = hashlib.sha256(
            json.dumps(identity_key, ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        if hw_id in seen_ids:
            continue
        seen_ids.add(hw_id)

        clean_title = (title or f"作业 {work_id or idx}")[:160]
        items.append({
            "id": hw_id,
            "course_id": course_id,
            "course_title": course_title,
            "clazz_id": clazz_id,
            "cpi": cpi,
            "work_id": work_id,
            "work_answer_id": work_answer_id,
            "name": clean_title,
            "title": clean_title,
            "status": status_text[:40],
            "deadline": deadline_text[:80],
            "expired": expired,
            "submitted": submitted,
            "not_started": not_started,
            "doable": doable,
            "kind": "homework",
            "do_url": do_url,
        })

    return items


def parse_homework_list_total_pages(html_content: str) -> int:
    """Detect total pages from a mooc2 homework list page (defaults to 1, capped)."""
    soup = BeautifulSoup(html_content, "lxml")
    for selector in ("input#totalPage", "input[name='totalPage']", "input#pageCount", "input[name='pageCount']"):
        node = soup.select_one(selector)
        if node is not None and str(node.get("value") or "").isdigit():
            return max(1, min(MAX_WORK_LIST_PAGES, int(node.get("value"))))
    match = re.search(r"""\b(?:totalPage|pageCount)\s*[:=]\s*['"]?(\d{1,3})['"]?""", html_content)
    if match:
        return max(1, min(MAX_WORK_LIST_PAGES, int(match.group(1))))
    page_nums = [
        int(m.group(1))
        for m in re.finditer(r"""(?:goPage\(\s*(\d{1,3})\s*\)|[?&]pageNum=(\d{1,3})\b)""", html_content)
        for val in (m.group(1) or m.group(2),)
        if val and val.isdigit()
    ]
    if page_nums:
        return max(1, min(MAX_WORK_LIST_PAGES, max(page_nums)))
    return 1


def _parse_existing_reading_answers(raw_value: str) -> Dict[str, Any]:
    """Load previously saved reading comprehension answer JSON object if present."""
    if not raw_value or not raw_value.strip():
        return {}
    try:
        parsed = json.loads(raw_value)
        if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
            return dict(parsed[0])
        if isinstance(parsed, dict):
            return dict(parsed)
    except (ValueError, TypeError):
        pass
    return {}


def apply_solved_answers_to_homework(
    parsed_page: Dict[str, Any],
    raw_answers: Dict[int, Optional[str]],
    answer_metas: Optional[Dict[int, Dict[str, Any]]] = None,
    *,
    true_list: Tuple[str, ...] = DEFAULT_TRUE_LIST,
    false_list: Tuple[str, ...] = DEFAULT_FALSE_LIST,
) -> Tuple[Dict[str, str], Dict[str, Any]]:
    """Map solved answers into Chaoxing form fields with partial-success preservation.

    Args:
        parsed_page: Output of ``decode_homework_page``.
        raw_answers: Mapping of question index (in ``parsed_page['questions']``) to raw answer string.
        answer_metas: Optional mapping of question index to ``{"source": ..., "modelName": ...}``.

    Returns:
        ``(form_updates, summary)`` where ``form_updates`` contains only updated form
        fields (including aggregated reading comprehension JSON), and ``summary``
        tracks solved/unanswered/unsupported counts, sources, and display numbers.
    """
    questions = parsed_page.get("questions", [])
    metas = answer_metas or {}

    form_updates: Dict[str, str] = {}
    reading_groups: Dict[str, Dict[str, Any]] = {}
    reading_dirty: set[str] = set()

    solved_count = 0
    unanswered_numbers: List[str] = []
    unsupported_numbers: List[str] = []
    undecodable_numbers: List[str] = []
    source_counts: Dict[str, int] = {}
    question_summaries: List[Dict[str, Any]] = []

    for idx, q in enumerate(questions):
        display_num = str(q.get("display_num") or q.get("id") or (idx + 1))
        qid = str(q.get("id") or "")
        qtype = str(q.get("type") or "unknown")
        meta = metas.get(idx) or {}
        source = str(meta.get("source") or "none")
        model_name = str(meta.get("modelName") or "")

        if q.get("is_reading_sub"):
            parent_id = str(q.get("parent_id") or "")
            if parent_id and parent_id not in reading_groups:
                reading_groups[parent_id] = _parse_existing_reading_answers(
                    str(q.get("parent_existing_answer") or "")
                )

        if q.get("unsupported"):
            unsupported_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unsupported",
                "source": "unsupported",
                "reason": str(q.get("unsupported_reason") or "暂不支持该题型"),
            })
            continue

        if q.get("undecodable"):
            undecodable_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "undecodable",
                "source": "undecodable",
                "reason": "加密字体解码失败",
            })
            continue

        raw_ans = raw_answers.get(idx)
        if raw_ans is None or not str(raw_ans).strip():
            unanswered_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unanswered",
                "source": "none",
                "reason": "题库与 AI 未返回有效答案",
            })
            continue

        matched = match_answer(str(raw_ans).strip(), q, true_list, false_list)
        if matched.answer is None:
            unanswered_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unanswered",
                "source": source,
                "reason": f"答案校验未通过（{matched.reason}）",
            })
            continue

        # Apply to reading comprehension parent JSON or top-level form fields
        if q.get("is_reading_sub"):
            parent_id = str(q.get("parent_id") or "")
            item_id = str(q.get("item_id") or "")
            sub_code_raw = str(q.get("sub_qtype_code") or "0")
            sub_code = int(sub_code_raw) if sub_code_raw.isdigit() else 0
            if sub_code == 3:
                sub_val: Any = True if matched.answer == "true" else False
            elif sub_code == 2:
                blank_fields = q.get("blankFields") or []
                sub_val = [
                    {"content": matched.fields.get(bf, ""), "name": str(i)}
                    for i, bf in enumerate(blank_fields, 1)
                ]
            else:
                sub_val = matched.answer
            reading_groups.setdefault(parent_id, {})[item_id] = {
                "type": sub_code,
                "answer": sub_val,
            }
            reading_dirty.add(parent_id)
        else:
            if qtype == "completion":
                if matched.fields:
                    for key, val in matched.fields.items():
                        form_updates[key] = str(val)
                else:
                    primary = str(q.get("primaryAnswerKey") or f"answer{qid}")
                    form_updates[primary] = str(matched.answer)
            elif qtype == "matching":
                if matched.fields:
                    for key, val in matched.fields.items():
                        form_updates[key] = str(val)
                else:
                    form_updates[f"answer{qid}"] = str(matched.answer)
            else:
                primary = str(q.get("primaryAnswerKey") or f"answer{qid}")
                form_updates[primary] = str(matched.answer)

        solved_count += 1
        source_counts[source] = source_counts.get(source, 0) + 1
        question_summaries.append({
            "number": display_num,
            "type": qtype,
            "status": "saved",
            "source": source,
            "model_name": model_name,
        })

    # Serialize updated reading comprehension parent answer fields
    for parent_id in reading_dirty:
        form_updates[f"answer{parent_id}"] = json.dumps(
            [reading_groups[parent_id]],
            ensure_ascii=False,
            separators=(",", ":"),
        )

    summary = {
        "total_questions": len(questions),
        "solved_count": solved_count,
        "unanswered_numbers": unanswered_numbers,
        "unsupported_numbers": unsupported_numbers,
        "undecodable_numbers": undecodable_numbers,
        "sources": source_counts,
        "question_summaries": question_summaries,
    }
    return form_updates, summary


def build_homework_payload(
    parsed_page: Dict[str, Any],
    form_updates: Dict[str, str],
    *,
    submit: bool = False,
    base_url: Optional[str] = None,
) -> Tuple[str, Dict[str, str]]:
    """Build Chaoxing standalone homework save/submit URL and POST body.

    Args:
        parsed_page: Output of ``decode_homework_page``.
        form_updates: Mapping of newly solved form fields.
        submit: ``True`` for formal submission (``pyFlag=""``), ``False`` for
            temporary save (``pyFlag="1"``).
        base_url: Optional base URL to resolve relative ``form_action``.
    """
    py_flag = SUBMIT_PY_FLAG if submit else SAVE_ONLY_PY_FLAG
    save_status = SAVE_STATUS

    excluded_keys = {
        "questions",
        "form_action",
        "form_method",
        "top_question_ids",
        "homework_title",
        "submitted_status",
    }
    payload: Dict[str, str] = {}
    for key, val in parsed_page.items():
        if key in excluded_keys or not isinstance(key, str):
            continue
        if isinstance(val, (str, int, float)):
            payload[key] = str(val)

    # Back-fill core homework identifiers from the dowork URL when the form omits them
    if base_url:
        base_q = _query_map(base_url)
        for field_key, q_key in (
            ("courseId", "courseid"),
            ("classId", "classid"),
            ("cpi", "cpi"),
            ("standardEnc", "standardenc"),
            ("workRelationId", "workid"),
            ("workAnswerId", "answerid"),
        ):
            q_val = base_q.get(q_key)
            if q_val and not payload.get(field_key):
                payload[field_key] = q_val

    # Preserve existing form values for all questions first so partial solve never wipes prior saves
    for q in parsed_page.get("questions", []):
        if q.get("is_reading_sub"):
            parent_id = str(q.get("parent_id") or "")
            if parent_id:
                payload.setdefault(f"answertype{parent_id}", str(q.get("parent_type_code") or "15"))
                payload.setdefault(f"answer{parent_id}", str(q.get("parent_existing_answer") or ""))
            continue
        for field_key, field_val in (q.get("answerField") or {}).items():
            if isinstance(field_key, str) and field_key:
                payload[field_key] = str(field_val if field_val is not None else "")

    # Overlay newly solved answers
    for key, val in form_updates.items():
        if key.lower() in ("pyflag", "savestatus"):
            continue
        payload[str(key)] = str(val)

    top_ids = parsed_page.get("top_question_ids") or []
    if top_ids:
        payload["answerwqbid"] = ",".join(str(x) for x in top_ids) + ","

    payload["pyFlag"] = py_flag
    payload["saveStatus"] = save_status

    raw_action = str(parsed_page.get("form_action") or "").strip()
    if raw_action:
        resolved_base = _trusted_homework_url(
            raw_action,
            purpose="save",
            base=base_url or WORK_SAVE_FALLBACK_URL,
        )
    else:
        resolved_base = WORK_SAVE_FALLBACK_URL

    parts = urlsplit(resolved_base)
    filtered_query = [
        (k, v)
        for k, v in parse_qsl(parts.query, keep_blank_values=True)
        if k.lower() not in {"pyflag", "savestatus", "ua", "formtype", "version"}
    ]
    existing_lower = {k.lower() for k, _ in filtered_query}
    # When <form> omits query params (JS-built action), supply standard addStudentWorkNewWeb query tokens
    extra_query_candidates = [
        ("_classId", payload.get("classId") or payload.get("_classId") or payload.get("clazzid") or ""),
        ("courseid", payload.get("courseId") or payload.get("courseid") or ""),
        ("token", payload.get("enc_work") or payload.get("token") or ""),
        ("totalQuestionNum", payload.get("totalQuestionNum") or (str(len(top_ids)) if top_ids else "")),
        ("standardEnc", payload.get("standardEnc") or ""),
    ]
    for qk, qv in extra_query_candidates:
        if qv and qk.lower() not in existing_lower:
            filtered_query.append((qk, qv))
            existing_lower.add(qk.lower())
    filtered_query.extend([
        ("pyFlag", py_flag),
        ("ua", "pc"),
        ("formType", "post"),
        ("saveStatus", save_status),
        ("version", "1"),
    ])
    target_url = urlunsplit(("https", parts.netloc, parts.path, urlencode(filtered_query), ""))

    # Runtime invariant guard (cannot be bypassed by python -O)
    final_query = dict(parse_qsl(urlsplit(target_url).query, keep_blank_values=True))
    if (
        payload.get("pyFlag") != py_flag
        or payload.get("saveStatus") != save_status
        or final_query.get("pyFlag") != py_flag
        or final_query.get("saveStatus") != save_status
    ):
        raise RuntimeError("校验失败：独立作业请求参数与目标提交模式不一致，已中止请求")

    return target_url, payload


def build_save_only_payload(
    parsed_page: Dict[str, Any],
    form_updates: Dict[str, str],
    *,
    base_url: Optional[str] = None,
) -> Tuple[str, Dict[str, str]]:
    """Build Chaoxing temporary-save URL and POST body (``pyFlag="1"``)."""
    return build_homework_payload(parsed_page, form_updates, submit=False, base_url=base_url)


def _extract_mobilelearn_fragment(raw_html: Any) -> Tuple[str, List[str]]:
    """Normalize an HTML fragment from mobilelearn quiz JSON into plain text (+ LaTeX) and image URLs."""
    text = str(raw_html or "").strip()
    if not text:
        return "", []
    soup = BeautifulSoup(f"<div>{text}</div>", "lxml")
    root = soup.div or soup
    extracted, urls, _ = extract_image_text_with_meta(root)
    cleaned = re.sub(r"\s+", " ", extracted).strip()
    return cleaned, list(urls)


def _mobilelearn_question_answered(raw_q: Dict[str, Any]) -> bool:
    """Mirror answerQuestion2.doneJudgment(que) to detect whether a quiz question has a saved answer."""
    qtype = raw_q.get("type")
    person = raw_q.get("personAnswer")
    if not isinstance(person, dict):
        return False
    if qtype in (0, 1, 3, 16):
        return bool(str(person.get("myoption") or "").strip())
    if qtype in (2, 9, 10):
        blanks = person.get("blankAnswer")
        if isinstance(blanks, list):
            return any(isinstance(b, dict) and str(b.get("content") or "").strip() for b in blanks)
        return False
    if qtype in (4, 5, 6, 7, 18):
        if str(person.get("content") or "").strip():
            return True
        recs = person.get("recs")
        return isinstance(recs, list) and len(recs) > 0
    return False


def _ensure_mobilelearn_person_answer(raw_q: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure ``raw_q['personAnswer']`` matches the structure expected by answerQuestion2."""
    qtype = raw_q.get("type")
    person = raw_q.get("personAnswer")
    if not isinstance(person, dict):
        person = {}
        raw_q["personAnswer"] = person
    if qtype in (0, 1, 3, 16):
        if person.get("myoption") is None:
            person["myoption"] = ""
    elif qtype in (2, 9, 10):
        blanks = person.get("blankAnswer")
        if not isinstance(blanks, list):
            answers = raw_q.get("answer") if isinstance(raw_q.get("answer"), list) else []
            person["blankAnswer"] = [
                {"name": str(item.get("name") or i), "content": ""}
                for i, item in enumerate(answers, 1)
                if isinstance(item, dict)
            ]
    elif qtype in (4, 5, 6, 7, 18):
        if person.get("content") is None:
            person["content"] = ""
        if not isinstance(person.get("recs"), list):
            person["recs"] = []
    return person


def parse_mobilelearn_quiz_questions(raw_questions: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Convert mobilelearn ``quizDetail2`` ``questionlist[]`` items into internal solver question dicts."""
    normalized: List[Dict[str, Any]] = []
    for idx, raw_q in enumerate(raw_questions, 1):
        if not isinstance(raw_q, dict):
            continue
        qid = str(raw_q.get("id") or idx)
        raw_type = raw_q.get("type")
        try:
            qtype_code = int(raw_type) if raw_type is not None else -1
        except (TypeError, ValueError):
            qtype_code = -1

        title_text, stem_images = _extract_mobilelearn_fragment(raw_q.get("content"))
        # Include attached question images from imgArray / imgs if present
        for img_key in ("imgArray", "imgs"):
            raw_imgs = raw_q.get(img_key)
            if isinstance(raw_imgs, list):
                for img in raw_imgs:
                    url = img.get("url") if isinstance(img, dict) else (str(img) if isinstance(img, str) else "")
                    if url and url.startswith(("http://", "https://")) and url not in stem_images:
                        stem_images.append(url)

        raw_options = raw_q.get("answer")
        if not isinstance(raw_options, list):
            raw_options = []

        unsupported = False
        unsupported_reason = ""
        qtype = "unknown"
        q_options: List[str] = []
        opt_images: List[str] = []
        option_map: Dict[str, str] = {}
        multi_all_letters = True
        judgement_map: Dict[str, str] = {}
        blank_fields: List[str] = []
        blank_names: List[str] = []

        if qtype_code == 0:
            qtype = "single"
        elif qtype_code == 1:
            qtype = "multiple"
        elif qtype_code in (3, 16):
            qtype = "judgement"
        elif qtype_code in (2, 9, 10):
            qtype = "completion"
        elif qtype_code in (4, 5, 6, 7):
            qtype = "shortanswer"
        elif qtype_code == 18:
            qtype = "unknown"
            unsupported = True
            unsupported_reason = "暂不支持口语题（需录音作答）"
        else:
            qtype = "unknown"
            unsupported = True
            unsupported_reason = f"暂不支持的随堂测验题型（code={qtype_code}）"

        if qtype in ("single", "multiple"):
            names: List[str] = []
            for opt_idx, opt in enumerate(raw_options):
                if not isinstance(opt, dict):
                    continue
                actual_name = str(opt.get("name") or "").strip() or chr(ord("A") + opt_idx)
                display_label = actual_name.upper() if re.fullmatch(r"[A-Za-z]", actual_name) else chr(ord("A") + opt_idx)
                opt_text, imgs = _extract_mobilelearn_fragment(opt.get("content"))
                opt_images.extend(imgs)
                q_options.append(f"{display_label}. {opt_text}" if opt_text else display_label)
                option_map[display_label] = actual_name
                names.append(actual_name)
            multi_all_letters = bool(names) and all(re.fullmatch(r"[a-zA-Z]+", n) for n in names)
            if not q_options:
                unsupported = True
                unsupported_reason = "选择题未解析到有效选项"
        elif qtype == "judgement":
            true_name = ""
            false_name = ""
            fallback_names: List[str] = []
            for opt_idx, opt in enumerate(raw_options):
                if not isinstance(opt, dict):
                    continue
                actual_name = str(opt.get("name") or "").strip() or str(opt_idx + 1)
                opt_text, imgs = _extract_mobilelearn_fragment(opt.get("content"))
                opt_images.extend(imgs)
                display_label = chr(ord("A") + opt_idx)
                q_options.append(f"{display_label}. {opt_text or actual_name}")
                fallback_names.append(actual_name)
                low_text = (opt_text or actual_name).strip().lower()
                if not true_name and any(tok in low_text for tok in ("对", "正确", "是", "true", "√", "✓")):
                    true_name = actual_name
                elif not false_name and any(tok in low_text for tok in ("错", "错误", "否", "false", "×", "✗")):
                    false_name = actual_name
            if not true_name and len(fallback_names) >= 1:
                true_name = fallback_names[0]
            if not false_name and len(fallback_names) >= 2:
                false_name = fallback_names[1]
            judgement_map = {"true": true_name or "1", "false": false_name or "2"}
        elif qtype == "completion":
            for b_idx, opt in enumerate(raw_options, 1):
                bname = str(opt.get("name") or b_idx) if isinstance(opt, dict) else str(b_idx)
                blank_names.append(bname)
                blank_fields.append(f"blank_{qid}_{b_idx}")
            if not blank_fields:
                unsupported = True
                unsupported_reason = "填空题未解析到可填写空位"

        all_images = [*stem_images, *opt_images]
        entry: Dict[str, Any] = {
            "id": qid,
            "display_num": str(idx),
            "title": title_text or f"第 {idx} 题",
            "options": "\n".join(q_options),
            "type": qtype,
            "mobilelearn_type": qtype_code,
            "ismust": bool(raw_q.get("ismust") == 1),
            "answerLimitMap": raw_q.get("answerLimitMap") if isinstance(raw_q.get("answerLimitMap"), dict) else None,
            "optionMap": option_map,
            "multiAllLetters": multi_all_letters,
            "judgementMap": judgement_map,
        }
        if blank_fields:
            entry["blankFields"] = blank_fields
            entry["blankNames"] = blank_names
            entry["blankCount"] = len(blank_fields)
        if unsupported:
            entry["unsupported"] = True
            entry["unsupported_reason"] = unsupported_reason
        if all_images:
            entry["_image_context"] = {
                "title": title_text,
                "options": "\n".join(q_options),
                "urls": all_images,
            }
        normalized.append(entry)
    return normalized


def apply_solved_answers_to_mobilelearn_quiz(
    raw_questions: List[Dict[str, Any]],
    normalized_questions: List[Dict[str, Any]],
    raw_answers: Dict[int, Optional[str]],
    answer_metas: Optional[Dict[int, Dict[str, Any]]] = None,
    *,
    true_list: Tuple[str, ...] = DEFAULT_TRUE_LIST,
    false_list: Tuple[str, ...] = DEFAULT_FALSE_LIST,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any], str]:
    """Populate mobilelearn ``questionlist[]`` ``personAnswer`` objects preserving prior saves.

    Returns ``(updated_raw_questions, summary, submit_blocked_reason)``.
    """
    updated = deepcopy(raw_questions)
    metas = answer_metas or {}

    solved_count = 0
    unanswered_numbers: List[str] = []
    unsupported_numbers: List[str] = []
    source_counts: Dict[str, int] = {}
    question_summaries: List[Dict[str, Any]] = []
    submit_blocked_reason = ""

    for idx, q in enumerate(normalized_questions):
        display_num = str(q.get("display_num") or (idx + 1))
        qtype = str(q.get("type") or "unknown")
        meta = metas.get(idx) or {}
        source = str(meta.get("source") or "none")
        model_name = str(meta.get("modelName") or "")

        raw_q = updated[idx] if idx < len(updated) and isinstance(updated[idx], dict) else {}
        person = _ensure_mobilelearn_person_answer(raw_q)

        if q.get("unsupported"):
            unsupported_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unsupported",
                "source": "unsupported",
                "reason": str(q.get("unsupported_reason") or "暂不支持该题型"),
            })
            continue

        raw_ans = raw_answers.get(idx)
        if raw_ans is None or not str(raw_ans).strip():
            unanswered_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unanswered",
                "source": "none",
                "reason": "题库与 AI 未返回有效答案",
            })
            continue

        matched = match_answer(str(raw_ans).strip(), q, true_list, false_list)
        if matched.answer is None:
            unanswered_numbers.append(display_num)
            question_summaries.append({
                "number": display_num,
                "type": qtype,
                "status": "unanswered",
                "source": source,
                "reason": f"答案校验未通过（{matched.reason}）",
            })
            continue

        if qtype == "single":
            opt_map = q.get("optionMap") or {}
            chosen = opt_map.get(matched.answer, matched.answer)
            person["myoption"] = str(chosen)
        elif qtype == "multiple":
            opt_map = q.get("optionMap") or {}
            chosen_items = sorted(dict.fromkeys(opt_map.get(ch, ch) for ch in str(matched.answer)))
            sep = "" if q.get("multiAllLetters", True) else ","
            person["myoption"] = sep.join(chosen_items)
        elif qtype == "judgement":
            jmap = q.get("judgementMap") or {"true": "1", "false": "2"}
            person["myoption"] = str(jmap.get(matched.answer, matched.answer))
        elif qtype == "completion":
            blank_fields = q.get("blankFields") or []
            blank_names = q.get("blankNames") or [str(i) for i in range(1, len(blank_fields) + 1)]
            if matched.fields:
                person["blankAnswer"] = [
                    {"name": str(bname), "content": str(matched.fields.get(bf, ""))}
                    for bf, bname in zip(blank_fields, blank_names)
                ]
            else:
                person["blankAnswer"] = [
                    {"name": str(blank_names[0] if blank_names else "1"), "content": str(matched.answer)}
                ]
        else:
            person["content"] = str(matched.answer)
            if not isinstance(person.get("recs"), list):
                person["recs"] = []

        solved_count += 1
        source_counts[source] = source_counts.get(source, 0) + 1
        question_summaries.append({
            "number": display_num,
            "type": qtype,
            "status": "saved",
            "source": source,
            "model_name": model_name,
        })

    # Validate answerQuestion2 submission guards (ismust & multi-choice min/max)
    for idx, q in enumerate(normalized_questions):
        raw_q = updated[idx] if idx < len(updated) and isinstance(updated[idx], dict) else {}
        answered = _mobilelearn_question_answered(raw_q)
        if not answered and q.get("ismust"):
            submit_blocked_reason = f"第 {q.get('display_num', idx + 1)} 题为必答题但尚未作答"
            break
        if answered and q.get("type") == "multiple" and isinstance(q.get("answerLimitMap"), dict):
            limits = q["answerLimitMap"]
            myopt = str((raw_q.get("personAnswer") or {}).get("myoption") or "")
            count = len(myopt) if q.get("multiAllLetters", True) else len([p for p in myopt.split(",") if p])
            min_v = limits.get("min")
            max_v = limits.get("max")
            if isinstance(min_v, int) and min_v > 0 and count < min_v:
                submit_blocked_reason = f"第 {q.get('display_num', idx + 1)} 题最少需选 {min_v} 项"
                break
            if isinstance(max_v, int) and max_v > 0 and count > max_v:
                submit_blocked_reason = f"第 {q.get('display_num', idx + 1)} 题最多可选 {max_v} 项"
                break

    summary = {
        "total_questions": len(normalized_questions),
        "solved_count": solved_count,
        "unanswered_numbers": unanswered_numbers,
        "unsupported_numbers": unsupported_numbers,
        "undecodable_numbers": [],
        "sources": source_counts,
        "question_summaries": question_summaries,
    }
    return updated, summary, submit_blocked_reason


def create_homework_tiku(tiku_config: Optional[Dict[str, Any]] = None):
    """Instantiate TikuHybrid honoring the unified submit mode and cover_rate config."""
    from api.ai.tiku_adapter import TikuHybrid

    conf = dict(tiku_config or {})
    tiku = TikuHybrid()
    tiku.config_set(conf)
    tiku.init_tiku()
    return tiku


def create_save_only_tiku(tiku_config: Optional[Dict[str, Any]] = None):
    """Instantiate TikuHybrid configured in save-only mode."""
    safe_conf = dict(tiku_config or {})
    safe_conf["submit"] = "false"
    safe_conf["submit_mode"] = "save"
    safe_conf["retry_on_fail"] = "false"
    return create_homework_tiku(safe_conf)


def format_homework_summary_message(result: Dict[str, Any]) -> str:
    """Format a human-readable summary for logs and UI result rows."""
    total = int(result.get("total_questions") or 0)
    solved = int(result.get("solved_count") or 0)
    unanswered = list(result.get("unanswered_numbers") or [])
    unsupported = list(result.get("unsupported_numbers") or [])
    undecodable = list(result.get("undecodable_numbers") or [])

    if result.get("skipped_by_review"):
        parts = ["人工核验选择跳过本独立作业"]
    elif result.get("submitted"):
        parts = [f"已自动提交 {solved} / {total} 题" if result.get("submit_mode") == "auto" else f"已提交 {solved} / {total} 题"]
    elif not result.get("saved"):
        parts = [f"共 {total} 题，未成功求解任何题目，未执行保存"]
    elif result.get("below_cover_rate"):
        threshold = result.get("cover_rate_threshold")
        cover = result.get("cover_rate")
        if threshold is not None and cover is not None:
            parts = [f"已暂存 {solved} / {total} 题（覆盖率 {cover:.0f}% 低于 {threshold:.0f}%，未自动提交，请前往学习通核对后交卷）"]
        else:
            parts = [f"已暂存 {solved} / {total} 题（覆盖率未达阈值，未自动提交，请前往学习通核对后交卷）"]
    else:
        parts = [f"已暂存 {solved} / {total} 题（未自动提交，请前往学习通核对后交卷）"]

    sources = result.get("sources") or {}
    source_labels = {
        "cache": "缓存",
        "local": "本地题库",
        "local_same": "同题库",
        "ocs": "外部OCS",
        "ai": "AI",
        "ai_batch": "AI批量",
        "ai_single": "AI单题",
        "manual": "人工核验",
    }
    src_bits = [
        f"{source_labels.get(k, k)} {v}"
        for k, v in sources.items()
        if isinstance(v, int) and v > 0
    ]
    if src_bits:
        parts.append("来源：" + "、".join(src_bits))

    if unsupported:
        parts.append("暂不支持题型（需人工补答）：第 " + "、".join(unsupported) + " 题")
    if undecodable:
        parts.append("加密字体解码失败（需人工补答）：第 " + "、".join(undecodable) + " 题")
    if unanswered:
        parts.append("未解答题号（需人工补答）：第 " + "、".join(unanswered) + " 题")

    return "；".join(parts)


class HomeworkService:
    """Account-scoped standalone homework scanner and solver."""

    def __init__(
        self,
        chaoxing,
        *,
        cancel_check: Optional[Callable[[], bool]] = None,
        tiku_config: Optional[Dict[str, Any]] = None,
        tiku_factory: Optional[Callable[[Optional[Dict[str, Any]]], Any]] = None,
        review_handler: Optional[Callable[[Dict[str, Any]], Any]] = None,
    ) -> None:
        self.chaoxing = chaoxing
        self.cancel_check = cancel_check
        self.tiku_config = dict(tiku_config or {})
        self.tiku_factory = tiku_factory or create_homework_tiku
        self.review_handler = review_handler

    def _resolve_submit_mode(self, active_tiku: Any) -> str:
        raw_mode = getattr(active_tiku, "SUBMIT_MODE", None)
        if raw_mode in ("save", "review", "auto"):
            getter = getattr(active_tiku, "get_submit_mode", None)
            if callable(getter):
                mode = getter()
                if mode in ("save", "review", "auto"):
                    return mode
            return raw_mode
        if "submit" in self.tiku_config:
            return normalize_submit_mode(self.tiku_config.get("submit"))
        if "submit_mode" in self.tiku_config:
            return normalize_submit_mode(self.tiku_config.get("submit_mode"))
        getter = getattr(active_tiku, "get_submit_params", None)
        if callable(getter):
            return "save" if getter() == "1" else "auto"
        return "save"

    def _resolve_cover_rate(self, active_tiku: Any) -> float:
        for candidate in (getattr(active_tiku, "COVER_RATE", None), self.tiku_config.get("cover_rate")):
            if candidate is None or isinstance(candidate, bool):
                continue
            try:
                val = float(candidate)
            except (TypeError, ValueError):
                continue
            if 0.0 <= val <= 1.0:
                return val
        return 0.8

    def _active_review_handler(self) -> Optional[Callable[[Dict[str, Any]], Any]]:
        if callable(self.review_handler):
            return self.review_handler
        kwargs = getattr(self.chaoxing, "kwargs", None)
        if isinstance(kwargs, dict) and callable(kwargs.get("quiz_review_handler")):
            return kwargs["quiz_review_handler"]
        return None

    @staticmethod
    def _review_question_id(q: Dict[str, Any], idx: int) -> str:
        if q.get("is_reading_sub"):
            parent_id = str(q.get("parent_id") or "")
            item_id = str(q.get("item_id") or idx)
            return f"{parent_id}:{item_id}"
        return str(q.get("id") or idx)

    @staticmethod
    def _review_options(options_raw: Any) -> List[Dict[str, str]]:
        parsed = parse_options(options_raw)
        if parsed:
            return [{"label": label, "text": text} for label, text in parsed]
        if not options_raw:
            return []
        lines = options_raw if isinstance(options_raw, list) else str(options_raw).splitlines()
        return [{"label": "", "text": str(line).strip()} for line in lines if str(line).strip()]

    def _build_homework_review_payload(
        self,
        course: Dict[str, Any],
        homework: Dict[str, Any],
        parsed_page: Dict[str, Any],
        raw_answers: Dict[int, Optional[str]],
        answer_metas: Dict[int, Dict[str, Any]],
        summary: Dict[str, Any],
        cover_rate: float,
        *,
        true_list: Tuple[str, ...],
        false_list: Tuple[str, ...],
    ) -> Tuple[Dict[str, Any], Dict[str, int]]:
        questions = parsed_page.get("questions", [])
        id_to_index: Dict[str, int] = {}
        q_items: List[Dict[str, Any]] = []
        for idx, q in enumerate(questions):
            review_qid = self._review_question_id(q, idx)
            id_to_index[review_qid] = idx
            raw_ans = raw_answers.get(idx)
            raw_text = str(raw_ans).strip() if raw_ans is not None else ""
            matched_val = ""
            if raw_text and not q.get("unsupported") and not q.get("undecodable"):
                matched = match_answer(raw_text, q, true_list, false_list)
                matched_val = matched.answer if matched.answer is not None else raw_text
            meta = answer_metas.get(idx) or {}
            source = str(meta.get("source") or "none")
            blank_count = int(q.get("blankCount") or len(q.get("blankFields") or []) or 0)
            q_items.append({
                "id": review_qid,
                "title": str(q.get("title") or ""),
                "type": str(q.get("type") or ""),
                "options": self._review_options(q.get("options")),
                "options_raw": str(q.get("options") or ""),
                "answer": matched_val,
                "raw_answer": raw_text or matched_val,
                "source": source if matched_val else "random",
                "is_random": not bool(matched_val),
                "blank_count": blank_count,
            })

        hw_title = str(homework.get("title") or homework.get("name") or parsed_page.get("homework_title") or "独立作业")
        payload = {
            "kind": "homework",
            "course_id": str(course.get("courseId", "")),
            "course_name": str(course.get("title", "")),
            "chapter_name": "独立作业",
            "quiz_title": hw_title,
            "work_id": str(homework.get("work_id") or parsed_page.get("workRelationId") or ""),
            "cover_rate": round(cover_rate, 1),
            "total_questions": len(questions),
            "found_answers": int(summary.get("solved_count") or 0),
            "questions": q_items,
        }
        return payload, id_to_index

    def _save_review_corrections(
        self,
        questions: List[Dict[str, Any]],
        edited_indices: List[Tuple[int, str]],
        active_tiku: Any,
        *,
        true_list: Tuple[str, ...],
        false_list: Tuple[str, ...],
    ) -> None:
        if not edited_indices:
            return
        items = [(questions[idx], raw_val) for idx, raw_val in edited_indices]
        save_review_corrections(
            items,
            true_list=true_list,
            false_list=false_list,
            chaoxing=self.chaoxing,
            tiku=active_tiku,
            log_prefix="独立作业人工核验",
        )

    def _check_cancelled(self) -> None:
        check_cancelled(self.cancel_check)

    def _wait(self, seconds: float) -> None:
        cancellable_wait(seconds, self.cancel_check)

    def _request(self, method: str, url: str, label: str, **kwargs):
        return request_with_captcha(
            self.chaoxing,
            method,
            url,
            label,
            cancel_check=self.cancel_check,
            **kwargs,
        )

    def _text(self, method: str, url: str, label: str, **kwargs) -> str:
        return request_text(
            self.chaoxing,
            method,
            url,
            label,
            cancel_check=self.cancel_check,
            **kwargs,
        )

    def _text_follow(
        self,
        method: str,
        url: str,
        label: str,
        *,
        purpose: str,
        params: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[str, str]:
        """Fetch an HTML page while validating every redirect hop against trusted Chaoxing paths."""
        current_url = _trusted_homework_url(url, purpose=purpose)
        current_params = params
        for _ in range(6):
            response = self._request(
                method,
                current_url,
                label,
                statuses=(200, *_REDIRECTS),
                params=current_params,
                headers=headers,
            )
            current_params = None
            try:
                if response.status_code == 200:
                    return current_url, response.text
                location = response.headers.get("Location")
                if not location:
                    raise RuntimeError(f"{label}重定向缺少目标地址")
                current_url = _trusted_homework_url(location, purpose=purpose, base=current_url)
            finally:
                response.close()
        raise RuntimeError(f"{label}重定向次数过多")

    @staticmethod
    def public_homework(homework: Dict[str, Any]) -> Dict[str, Any]:
        """Return a sanitized copy safe for frontend/task snapshots (no signed URLs)."""
        return {
            key: deepcopy(homework[key])
            for key in PUBLIC_HOMEWORK_FIELDS
            if key in homework
        }

    def _json(self, method: str, url: str, label: str, **kwargs) -> Dict[str, Any]:
        text = self._text(method, url, label, **kwargs)
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            if "<" in text:
                check_html(text, label)
            raise RuntimeError(f"{label}返回了无效响应，请检查登录状态") from None
        if not isinstance(data, dict):
            raise RuntimeError(f"{label}返回的数据格式无效")
        return data

    def _resolve_fid(self, course: Dict[str, Any], explicit_fid: str = "") -> str:
        if explicit_fid and _NUMERIC_ID.fullmatch(explicit_fid):
            return explicit_fid
        for candidate in (
            scalar(course.get("fid")),
            scalar(getattr(self.chaoxing, "get_fid", lambda: "")() if callable(getattr(self.chaoxing, "get_fid", None)) else ""),
        ):
            if candidate and _NUMERIC_ID.fullmatch(candidate):
                return candidate
        return "0"

    def list_course_quiz_actives(
        self,
        course: Dict[str, Any],
        *,
        fid: str = "",
        on_page: Optional[Callable[[int, int], None]] = None,
    ) -> List[Dict[str, Any]]:
        """Fetch course 「任务」(pageHeader=0) in-class quizzes (activeType=42) via mobilelearn API."""
        self._check_cancelled()
        course_id = scalar(course.get("courseId"))
        clazz_id = scalar(course.get("clazzId"))
        cpi = scalar(course.get("cpi"))
        if not (course_id and clazz_id):
            raise ValueError("缺少课程或班级参数")
        course_title = str(course.get("title") or f"课程 {course_id}")[:120]
        resolved_fid = self._resolve_fid(course, fid)

        list_data = self._json(
            "get",
            MOBILELEARN_ACTIVE_LIST_URL,
            "课程任务列表",
            params={
                "fid": resolved_fid,
                "courseId": course_id,
                "classId": clazz_id,
                "showNotStartedActive": 0,
                "_": int(time.time() * 1000),
            },
            headers={"Referer": MOBILELEARN_ACTIVE_LIST_PAGE_URL},
        )
        if list_data.get("result") != 1:
            err = redact(list_data.get("errorMsg") or list_data.get("msg") or "读取课程任务列表失败")
            raise RuntimeError(f"读取课程任务列表失败：{err}")

        active_list = (list_data.get("data") or {}).get("activeList") or []
        if not isinstance(active_list, list):
            active_list = []

        quiz_actives = [
            act for act in active_list
            if isinstance(act, dict)
            and str(act.get("activeType") if act.get("activeType") is not None else act.get("type", "")) == str(MOBILELEARN_QUIZ_ACTIVE_TYPE)
        ]

        items: List[Dict[str, Any]] = []
        seen_ids = set()
        total_steps = max(1, len(quiz_actives))

        for idx, act in enumerate(quiz_actives, 1):
            self._check_cancelled()
            active_id = scalar(act.get("id"))
            if not active_id:
                continue
            raw_title = str(act.get("nameOne") or f"随堂测验 {active_id}").strip()[:160]
            deadline_text = str(act.get("nameFour") or "").strip()[:80]
            act_status = act.get("status")
            expired = act_status == 2
            not_started = act_status == 0
            submitted = False
            doable = False
            status_text = "已结束" if expired else ("未开始" if not_started else "进行中")

            if act_status == 1:
                try:
                    detail = self._json(
                        "get",
                        MOBILELEARN_QUIZ_DETAIL_URL,
                        "随堂测验详情",
                        params={
                            "activeId": active_id,
                            "moreClassAttendEnc": "",
                            "DB_STRATEGY": "PRIMARY_KEY",
                            "STRATEGY_PARA": "activeId",
                        },
                        headers={"Referer": MOBILELEARN_ACTIVE_LIST_PAGE_URL},
                    )
                    detail_data = detail.get("data") if detail.get("result") == 1 and isinstance(detail.get("data"), dict) else {}
                    ppt_active = detail_data.get("pptActive") if isinstance(detail_data.get("pptActive"), dict) else {}
                    user_attend = detail_data.get("pptUserAttend") if isinstance(detail_data.get("pptUserAttend"), dict) else {}
                    has_perm = detail_data.get("hasAnswerPermission", 1)
                    raw_qs = detail_data.get("questionlist") if isinstance(detail_data.get("questionlist"), list) else []

                    if ppt_active.get("status") == 2:
                        expired = True
                        status_text = "已结束"
                    elif has_perm == 0:
                        status_text = "不在参与范围内"
                    elif user_attend.get("status") == 3:
                        submitted = True
                        status_text = "已提交"
                    else:
                        doable = True
                        has_saved = any(isinstance(q, dict) and _mobilelearn_question_answered(q) for q in raw_qs)
                        status_text = "已保存 · 随堂测验" if has_saved else "进行中 · 随堂测验"
                except Exception as exc:
                    logger.warning("读取随堂测验 {} 详情失败，暂标记为进行中：{}", active_id, exc)
                    doable = True
                    status_text = "进行中 · 随堂测验"

            do_url = f"{MOBILELEARN_QUIZ_PAGE_URL}?{urlencode({'activeId': active_id, 'classId': clazz_id, 'fid': resolved_fid, 'courseId': course_id, 'returnType': '0', 'viewType': '2', 'timetable': '0'})}"
            identity_key = [course_id, clazz_id, "mobilelearn_quiz", active_id]
            hw_id = hashlib.sha256(json.dumps(identity_key, ensure_ascii=False).encode("utf-8")).hexdigest()
            if hw_id in seen_ids:
                continue
            seen_ids.add(hw_id)

            items.append({
                "id": hw_id,
                "course_id": course_id,
                "course_title": course_title,
                "clazz_id": clazz_id,
                "cpi": cpi,
                "fid": resolved_fid,
                "work_id": active_id,
                "active_id": active_id,
                "work_answer_id": "",
                "name": raw_title,
                "title": raw_title,
                "status": status_text[:40],
                "deadline": deadline_text,
                "expired": expired,
                "submitted": submitted,
                "not_started": not_started,
                "doable": doable,
                "kind": "homework",
                "source_kind": "mobilelearn_quiz",
                "do_url": do_url,
            })
            if callable(on_page):
                on_page(idx, total_steps)

        if not quiz_actives and callable(on_page):
            on_page(1, 1)
        return items

    def _list_mooc2_work_list(
        self,
        course: Dict[str, Any],
        *,
        on_page: Optional[Callable[[int, int], None]] = None,
        list_url_override: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        course_id = scalar(course.get("courseId"))
        clazz_id = scalar(course.get("clazzId"))
        cpi = scalar(course.get("cpi"))
        if not (course_id and clazz_id and cpi):
            raise ValueError("缺少课程、班级或账号选课参数")

        shell_referer = COURSE_STU_URL
        list_url = ""
        list_params: Dict[str, Any] = {}

        if list_url_override:
            parsed_override = parse_homework_url(list_url_override)
            if parsed_override["kind"] == "work_list":
                parts = urlsplit(parsed_override["url"])
                list_url = urlunsplit(("https", parts.netloc, parts.path, "", ""))
                list_params = dict(parse_qsl(parts.query, keep_blank_values=True))
                list_params.pop("pageNum", None)
                list_params.setdefault("courseId", course_id)
                list_params.setdefault("classId", clazz_id)
                list_params.setdefault("cpi", cpi)
                list_params.setdefault("ut", "s")
            elif parsed_override["kind"] == "course_stu":
                final_shell_url, course_html = self._text_follow(
                    "get",
                    parsed_override["url"],
                    "课程作业主页",
                    purpose="course_shell",
                )
                shell_referer = final_shell_url
                list_url, list_params = extract_work_list_target(course_html, course, page_url=final_shell_url)
            else:
                raise ValueError("作业列表链接格式不受支持，请提供 mycourse/stu 或 mooc2/work/list 链接")
        else:
            raw_course_url = str(course.get("courseUrl") or "").strip()
            shell_start = ""
            shell_params: Optional[Dict[str, Any]] = None
            if raw_course_url:
                try:
                    shell_start = _trusted_homework_url(raw_course_url, purpose="course_shell", base=STUMIDDLE_URL)
                    parts = urlsplit(shell_start)
                    q = dict(parse_qsl(parts.query, keep_blank_values=True))
                    q.setdefault("pageHeader", "8")
                    shell_start = urlunsplit(("https", parts.netloc, parts.path, urlencode(q), ""))
                except ValueError:
                    shell_start = ""
            if not shell_start:
                shell_start = STUMIDDLE_URL
                shell_params = {
                    "courseid": course_id,
                    "clazzid": clazz_id,
                    "vc": "1",
                    "cpi": cpi,
                    "ismooc2": "1",
                    "v": "2",
                    "pageHeader": "8",
                }
            final_shell_url, course_html = self._text_follow(
                "get",
                shell_start,
                "课程主页",
                purpose="course_shell",
                params=shell_params,
            )
            shell_referer = final_shell_url
            list_url, list_params = extract_work_list_target(course_html, course, page_url=final_shell_url)
            if list_url == WORK_LIST_URL and not list_params.get("enc"):
                fallback_url, fallback_html = self._text_follow(
                    "get",
                    COURSE_URL,
                    "课程主页",
                    purpose="course_shell",
                    params={
                        "courseid": course_id,
                        "clazzid": clazz_id,
                        "cpi": cpi,
                        "ut": "s",
                        "t": int(time.time() * 1000),
                    },
                )
                list_url, list_params = extract_work_list_target(fallback_html, course, page_url=fallback_url)

        final_list_url, first_html = self._text_follow(
            "get",
            list_url,
            "课程作业列表",
            purpose="work_list",
            params={**list_params, "pageNum": 1},
            headers={"Referer": shell_referer},
        )
        total_pages = parse_homework_list_total_pages(first_html)
        collected: Dict[str, Dict[str, Any]] = {}
        for item in parse_homework_list(first_html, course, base_url=final_list_url):
            collected[item["id"]] = item
        if callable(on_page):
            on_page(1, total_pages)

        for page in range(2, total_pages + 1):
            self._wait(PAGE_THROTTLE_SECONDS)
            page_url, page_html = self._text_follow(
                "get",
                list_url,
                "课程作业列表",
                purpose="work_list",
                params={**list_params, "pageNum": page},
                headers={"Referer": shell_referer},
            )
            for item in parse_homework_list(page_html, course, base_url=page_url):
                collected.setdefault(item["id"], item)
            if callable(on_page):
                on_page(page, total_pages)

        return list(collected.values())

    def list_course_homeworks(
        self,
        course: Dict[str, Any],
        *,
        on_page: Optional[Callable[[int, int], None]] = None,
        list_url_override: Optional[str] = None,
        include_quiz_actives: bool = True,
    ) -> List[Dict[str, Any]]:
        """Fetch standalone homeworks (pageHeader=8) and/or in-class quizzes (pageHeader=0, activeType=42)."""
        self._check_cancelled()
        if list_url_override:
            parsed_override = parse_homework_url(list_url_override)
            if parsed_override["kind"] == "active_list" or (
                parsed_override["kind"] == "course_stu" and parsed_override.get("pageHeader") == "0"
            ):
                return self.list_course_quiz_actives(course, fid=parsed_override.get("fid", ""), on_page=on_page)
            if parsed_override["kind"] == "work_list" or (
                parsed_override["kind"] == "course_stu" and parsed_override.get("pageHeader") == "8"
            ):
                return self._list_mooc2_work_list(course, on_page=on_page, list_url_override=list_url_override)

        work_items: List[Dict[str, Any]] = []
        quiz_items: List[Dict[str, Any]] = []
        work_error: Optional[Exception] = None

        try:
            work_items = self._list_mooc2_work_list(course, on_page=on_page, list_url_override=list_url_override)
        except Exception as exc:
            work_error = exc
            if not include_quiz_actives:
                raise
            logger.warning("读取课程「{}」独立作业列表失败，将继续尝试读取随堂测验：{}", course.get("title") or course.get("courseId"), exc)

        if include_quiz_actives:
            try:
                quiz_items = self.list_course_quiz_actives(course)
            except Exception as exc:
                if work_error is not None:
                    raise work_error from None
                logger.debug("读取课程「{}」随堂测验列表失败（已忽略）：{}", course.get("title") or course.get("courseId"), exc)

        if work_error is not None and not quiz_items:
            raise work_error

        merged: Dict[str, Dict[str, Any]] = {}
        for item in (*work_items, *quiz_items):
            merged.setdefault(item["id"], item)
        return list(merged.values())

    def solve_and_save_mobilelearn_quiz(
        self,
        course: Dict[str, Any],
        homework: Dict[str, Any],
        *,
        on_progress: Optional[Callable[[int, int], None]] = None,
        tiku: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Fetch a mobilelearn activeType=42 quiz via quizDetail2, solve, and temp-save or submit JSON."""
        self._check_cancelled()
        if homework.get("expired"):
            raise ValueError("该随堂测验已结束，无法作答")
        if homework.get("submitted"):
            raise ValueError("该随堂测验已提交，无需重复作答")
        if homework.get("not_started"):
            raise ValueError("该随堂测验尚未开放")

        do_url = str(homework.get("do_url") or "").strip()
        parsed_do = parse_homework_url(do_url) if do_url else {}
        active_id = scalar(homework.get("active_id")) or scalar(homework.get("work_id")) or parsed_do.get("activeId", "")
        course_id = scalar(course.get("courseId")) or scalar(homework.get("course_id")) or parsed_do.get("courseId", "")
        class_id = scalar(course.get("clazzId")) or scalar(homework.get("clazz_id")) or parsed_do.get("clazzId", "")
        fid = self._resolve_fid(course, scalar(homework.get("fid")) or parsed_do.get("fid", ""))
        if not (active_id and course_id and class_id):
            raise ValueError("缺少有效的随堂测验 activeId、courseId 或 classId 参数")

        referer_url = (
            _trusted_homework_url(do_url, purpose="mobilelearn_quiz")
            if do_url
            else f"{MOBILELEARN_QUIZ_PAGE_URL}?{urlencode({'activeId': active_id, 'classId': class_id, 'fid': fid, 'courseId': course_id, 'returnType': '0', 'viewType': '2', 'timetable': '0'})}"
        )

        owns_tiku = tiku is None
        active_tiku = tiku if tiku is not None else self.tiku_factory(self.tiku_config)
        try:
            if getattr(active_tiku, "DISABLE", False):
                raise RuntimeError("未启用 AI 答题或外部 OCS 题库，请先在答题设置或 AI 工作台中启用后再处理随堂测验")

            detail = self._json(
                "get",
                MOBILELEARN_QUIZ_DETAIL_URL,
                "随堂测验详情",
                params={
                    "activeId": active_id,
                    "moreClassAttendEnc": "",
                    "DB_STRATEGY": "PRIMARY_KEY",
                    "STRATEGY_PARA": "activeId",
                },
                headers={"Referer": referer_url},
            )
            if detail.get("result") != 1 or not isinstance(detail.get("data"), dict):
                err = redact(detail.get("errorMsg") or detail.get("msg") or "读取随堂测验失败")
                raise RuntimeError(f"读取随堂测验失败：{err}")

            data = detail["data"]
            ppt_active = data.get("pptActive") if isinstance(data.get("pptActive"), dict) else {}
            user_attend = data.get("pptUserAttend") if isinstance(data.get("pptUserAttend"), dict) else {}
            if ppt_active.get("status") == 2:
                raise RuntimeError("该随堂测验已结束，无法作答")
            if data.get("hasAnswerPermission") == 0:
                raise RuntimeError("当前账号不在该随堂测验参与人员范围内")
            if user_attend.get("status") == 3:
                raise RuntimeError("该随堂测验已提交，无需重复作答")

            raw_questions = data.get("questionlist")
            if not isinstance(raw_questions, list) or not raw_questions:
                raise RuntimeError("未在随堂测验中解析到题目")

            questions = parse_mobilelearn_quiz_questions(raw_questions)
            total_q = len(questions)
            if callable(on_progress):
                on_progress(0, total_q)

            solvable_indices = [idx for idx, q in enumerate(questions) if not q.get("unsupported")]
            solvable_questions = [questions[idx] for idx in solvable_indices]
            raw_answers: Dict[int, Optional[str]] = {}
            answer_metas: Dict[int, Dict[str, Any]] = {}

            if solvable_questions:
                self._check_cancelled()
                if getattr(active_tiku, "SUPPORTS_BATCH_QUERY", False) and hasattr(active_tiku, "query_batch"):
                    batch_answers = active_tiku.query_batch(solvable_questions, cancel_check=self.cancel_check)
                    batch_metas = list(getattr(active_tiku, "last_batch_meta", []) or [])
                    for pos, q_idx in enumerate(solvable_indices):
                        raw_answers[q_idx] = batch_answers[pos] if pos < len(batch_answers) else None
                        answer_metas[q_idx] = batch_metas[pos] if pos < len(batch_metas) else {"source": "none", "modelName": ""}
                else:
                    for pos, q_idx in enumerate(solvable_indices):
                        self._check_cancelled()
                        ans = active_tiku.query(questions[q_idx])
                        raw_answers[q_idx] = ans
                        answer_metas[q_idx] = {"source": "tiku" if ans else "none", "modelName": ""}
                        if callable(on_progress):
                            on_progress(pos + 1, total_q)

            self._check_cancelled()
            if callable(on_progress):
                on_progress(total_q, total_q)

            true_list = tuple(getattr(active_tiku, "true_list", None) or DEFAULT_TRUE_LIST)
            false_list = tuple(getattr(active_tiku, "false_list", None) or DEFAULT_FALSE_LIST)
            updated_raw, summary, submit_blocked = apply_solved_answers_to_mobilelearn_quiz(
                raw_questions,
                questions,
                raw_answers,
                answer_metas,
                true_list=true_list,
                false_list=false_list,
            )

            hw_label = str(
                ppt_active.get("name")
                or homework.get("title")
                or homework.get("name")
                or f"随堂测验 {active_id}"
            ).strip()
            for item in summary["question_summaries"]:
                if item["status"] == "saved":
                    logger.info("随堂测验「{}」第 {} 题已求解（来源：{}）", hw_label, item["number"], item["source"])
                else:
                    logger.warning(
                        "随堂测验「{}」第 {} 题跳过（状态：{}，原因：{}）",
                        hw_label,
                        item["number"],
                        item["status"],
                        redact(item.get("reason") or ""),
                    )

            submit_mode = self._resolve_submit_mode(active_tiku)
            cover_rate_threshold = self._resolve_cover_rate(active_tiku)
            cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
            will_submit = False
            below_cover_rate = False

            if submit_mode == "review":
                active_review_handler = self._active_review_handler()
                if callable(active_review_handler):
                    review_payload, id_to_index = self._build_homework_review_payload(
                        course,
                        {**homework, "title": hw_label, "work_id": active_id},
                        {"questions": questions, "homework_title": hw_label, "workRelationId": active_id},
                        raw_answers,
                        answer_metas,
                        summary,
                        cover_rate,
                        true_list=true_list,
                        false_list=false_list,
                    )
                    logger.info("随堂测验「{}」进入人工核验模式（覆盖率 {:.0f}%），等待用户确认...", hw_label, cover_rate)
                    decision = active_review_handler(review_payload)
                    self._check_cancelled()
                    if not isinstance(decision, dict) or str(decision.get("action") or "skip").strip().lower() == "skip":
                        summary["saved"] = False
                        summary["submitted"] = False
                        summary["submit_mode"] = submit_mode
                        summary["skipped_by_review"] = True
                        summary["homework_title"] = hw_label
                        summary["message"] = format_homework_summary_message(summary)
                        return summary
                    action = str(decision.get("action") or "skip").strip().lower()
                    edited = decision.get("editedAnswers") or {}
                    if isinstance(edited, dict) and edited:
                        edited_indices: List[Tuple[int, str]] = []
                        for review_qid, new_val in edited.items():
                            q_idx = id_to_index.get(str(review_qid))
                            if q_idx is None:
                                continue
                            cleaned_val = str(new_val if new_val is not None else "").strip()
                            raw_answers[q_idx] = cleaned_val
                            answer_metas[q_idx] = {"source": "manual", "modelName": ""}
                            edited_indices.append((q_idx, cleaned_val))
                        if edited_indices:
                            if bool(decision.get("saveCorrections", False)):
                                self._save_review_corrections(
                                    questions,
                                    edited_indices,
                                    active_tiku,
                                    true_list=true_list,
                                    false_list=false_list,
                                )
                            updated_raw, summary, submit_blocked = apply_solved_answers_to_mobilelearn_quiz(
                                raw_questions,
                                questions,
                                raw_answers,
                                answer_metas,
                                true_list=true_list,
                                false_list=false_list,
                            )
                            cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
                    will_submit = action == "submit"
                else:
                    logger.warning("当前运行环境不支持人工核验界面，随堂测验「{}」自动降级为仅暂存", hw_label)
                    will_submit = False
            elif submit_mode == "auto":
                if summary["solved_count"] > 0 and cover_rate >= cover_rate_threshold * 100.0:
                    will_submit = True
                elif summary["solved_count"] > 0:
                    below_cover_rate = True
                    logger.info(
                        "随堂测验「{}」题库覆盖率 {:.0f}% 低于 {:.0f}%，改为仅暂存",
                        hw_label,
                        cover_rate,
                        cover_rate_threshold * 100.0,
                    )

            if summary["solved_count"] <= 0:
                summary["saved"] = False
                summary["submitted"] = False
                summary["submit_mode"] = submit_mode
                summary["homework_title"] = hw_label
                summary["cover_rate"] = round(cover_rate, 1)
                summary["message"] = format_homework_summary_message(summary)
                return summary

            if will_submit and submit_blocked:
                logger.warning("随堂测验「{}」{}，自动改为仅暂存", hw_label, submit_blocked)
                will_submit = False

            if will_submit:
                post_url = MOBILELEARN_QUIZ_SUBMIT_URL
                post_params = {
                    "activeId": active_id,
                    "courseId": course_id,
                    "classId": class_id,
                    "DB_STRATEGY": "PRIMARY_KEY",
                    "STRATEGY_PARA": "activeId",
                }
                action_label = "提交随堂测验"
            else:
                post_url = MOBILELEARN_QUIZ_SAVE_TEMP_URL
                post_params = {
                    "DB_STRATEGY": "PRIMARY_KEY",
                    "STRATEGY_PARA": "activeId",
                    "activeId": active_id,
                    "courseId": course_id,
                    "answered": "1",
                }
                action_label = "暂存随堂测验"

            res_json = self._json(
                "post",
                post_url,
                action_label,
                params=post_params,
                json=updated_raw,
                headers={
                    "Origin": "https://mobilelearn.chaoxing.com",
                    "Referer": referer_url,
                    "X-Requested-With": "XMLHttpRequest",
                    "Accept": "application/json, text/javascript, */*; q=0.01",
                },
            )
            if res_json.get("result") != 1:
                default_err = "平台拒绝提交" if will_submit else "平台拒绝暂存"
                msg = redact(res_json.get("errorMsg") or res_json.get("msg") or default_err)
                raise RuntimeError(f"{action_label}失败：{msg}")

            summary["saved"] = True
            summary["submitted"] = bool(will_submit)
            summary["submit_mode"] = submit_mode
            summary["homework_title"] = hw_label
            summary["cover_rate"] = round(cover_rate, 1)
            summary["cover_rate_threshold"] = round(cover_rate_threshold * 100.0, 1)
            if below_cover_rate:
                summary["below_cover_rate"] = True
            summary["save_msg"] = redact(res_json.get("msg") or ("提交成功" if will_submit else "保存成功"))
            summary["message"] = format_homework_summary_message(summary)
            return summary
        finally:
            if owns_tiku and hasattr(active_tiku, "close"):
                try:
                    active_tiku.close()
                except Exception as exc:
                    logger.debug("关闭随堂测验题库资源失败: {}", exc)

    def solve_and_save_homework(
        self,
        course: Dict[str, Any],
        homework: Dict[str, Any],
        *,
        on_progress: Optional[Callable[[int, int], None]] = None,
        tiku: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Fetch a homework (dowork) or mobilelearn activeType=42 quiz, solve, and save/submit per config."""
        self._check_cancelled()
        do_url_raw = str(homework.get("do_url") or "").strip()
        is_mobilelearn = (
            homework.get("source_kind") == "mobilelearn_quiz"
            or (do_url_raw and (urlsplit(do_url_raw).hostname or "").lower() == "mobilelearn.chaoxing.com")
        )
        if is_mobilelearn:
            return self.solve_and_save_mobilelearn_quiz(
                course,
                homework,
                on_progress=on_progress,
                tiku=tiku,
            )

        if homework.get("expired"):
            raise ValueError("该作业已过期/已截止，无法作答")
        if homework.get("submitted"):
            raise ValueError("该作业已提交，无需重复暂存")
        if homework.get("not_started"):
            raise ValueError("该作业尚未开放")

        do_url = do_url_raw
        if not do_url:
            raise ValueError("缺少有效的作业答题链接，请重新读取作业列表")
        do_url = _trusted_homework_url(do_url, purpose="dowork", base=WORK_LIST_URL)

        owns_tiku = tiku is None
        active_tiku = tiku if tiku is not None else self.tiku_factory(self.tiku_config)
        try:
            if getattr(active_tiku, "DISABLE", False):
                raise RuntimeError("未启用 AI 答题或外部 OCS 题库，请先在答题设置或 AI 工作台中启用后再处理独立作业")

            final_do_url, page_html = self._text_follow(
                "get",
                do_url,
                "独立作业页面",
                purpose="dowork_or_view",
                headers={"Referer": WORK_LIST_URL},
            )
            if _WORK_VIEW_PATH.fullmatch(urlsplit(final_do_url).path):
                raise RuntimeError("该作业已提交，当前页面为只读查看页，无需重复作答")
            check_html(page_html, "独立作业页面")
            parsed = decode_homework_page(page_html)
            if parsed.get("submitted_status"):
                raise RuntimeError(f"该作业已提交（{parsed['submitted_status']}），无需重复作答")
            questions = parsed.get("questions", [])
            if not questions:
                raise RuntimeError("未在作业页面中解析到题目，可能作业已关闭或页面结构不受支持")

            total_q = len(questions)
            if callable(on_progress):
                on_progress(0, total_q)

            # Collect solvable question indices (unsupported/undecodable stay untouched)
            solvable_indices = [
                idx for idx, q in enumerate(questions)
                if not q.get("unsupported") and not q.get("undecodable")
            ]
            solvable_questions = [questions[idx] for idx in solvable_indices]

            raw_answers: Dict[int, Optional[str]] = {}
            answer_metas: Dict[int, Dict[str, Any]] = {}

            if solvable_questions:
                self._check_cancelled()
                if getattr(active_tiku, "SUPPORTS_BATCH_QUERY", False) and hasattr(active_tiku, "query_batch"):
                    batch_answers = active_tiku.query_batch(
                        solvable_questions,
                        cancel_check=self.cancel_check,
                    )
                    batch_metas = list(getattr(active_tiku, "last_batch_meta", []) or [])
                    for pos, q_idx in enumerate(solvable_indices):
                        raw_answers[q_idx] = batch_answers[pos] if pos < len(batch_answers) else None
                        answer_metas[q_idx] = batch_metas[pos] if pos < len(batch_metas) else {"source": "none", "modelName": ""}
                else:
                    for pos, q_idx in enumerate(solvable_indices):
                        self._check_cancelled()
                        ans = active_tiku.query(questions[q_idx])
                        raw_answers[q_idx] = ans
                        answer_metas[q_idx] = {"source": "tiku" if ans else "none", "modelName": ""}
                        if callable(on_progress):
                            on_progress(pos + 1, total_q)

            self._check_cancelled()
            if callable(on_progress):
                on_progress(total_q, total_q)

            true_list = tuple(getattr(active_tiku, "true_list", None) or DEFAULT_TRUE_LIST)
            false_list = tuple(getattr(active_tiku, "false_list", None) or DEFAULT_FALSE_LIST)
            form_updates, summary = apply_solved_answers_to_homework(
                parsed,
                raw_answers,
                answer_metas,
                true_list=true_list,
                false_list=false_list,
            )

            # Log per-question breakdown (sanitized via redact)
            hw_label = str(homework.get("title") or homework.get("name") or parsed.get("homework_title") or "未命名作业")
            for item in summary["question_summaries"]:
                if item["status"] == "saved":
                    logger.info(
                        "独立作业「{}」第 {} 题已求解（来源：{}）",
                        hw_label,
                        item["number"],
                        item["source"],
                    )
                else:
                    logger.warning(
                        "独立作业「{}」第 {} 题跳过（状态：{}，原因：{}）",
                        hw_label,
                        item["number"],
                        item["status"],
                        redact(item.get("reason") or ""),
                    )

            submit_mode = self._resolve_submit_mode(active_tiku)
            cover_rate_threshold = self._resolve_cover_rate(active_tiku)
            cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
            will_submit = False
            below_cover_rate = False

            if submit_mode == "review":
                active_review_handler = self._active_review_handler()
                if callable(active_review_handler):
                    review_payload, id_to_index = self._build_homework_review_payload(
                        course,
                        homework,
                        parsed,
                        raw_answers,
                        answer_metas,
                        summary,
                        cover_rate,
                        true_list=true_list,
                        false_list=false_list,
                    )
                    logger.info(
                        "独立作业「{}」进入人工核验模式（覆盖率 {:.0f}%），等待用户确认...",
                        hw_label,
                        cover_rate,
                    )
                    decision = active_review_handler(review_payload)
                    self._check_cancelled()
                    if not isinstance(decision, dict):
                        summary["saved"] = False
                        summary["submitted"] = False
                        summary["submit_mode"] = submit_mode
                        summary["skipped_by_review"] = True
                        summary["message"] = format_homework_summary_message(summary)
                        return summary
                    action = str(decision.get("action") or "skip").strip().lower()
                    if action == "skip":
                        logger.info("人工核验选择跳过独立作业「{}」", hw_label)
                        summary["saved"] = False
                        summary["submitted"] = False
                        summary["submit_mode"] = submit_mode
                        summary["skipped_by_review"] = True
                        summary["message"] = format_homework_summary_message(summary)
                        return summary
                    edited = decision.get("editedAnswers") or {}
                    if isinstance(edited, dict) and edited:
                        edited_indices: List[Tuple[int, str]] = []
                        for review_qid, new_val in edited.items():
                            q_idx = id_to_index.get(str(review_qid))
                            if q_idx is None:
                                continue
                            cleaned_val = str(new_val if new_val is not None else "").strip()
                            raw_answers[q_idx] = cleaned_val
                            answer_metas[q_idx] = {"source": "manual", "modelName": ""}
                            edited_indices.append((q_idx, cleaned_val))
                        if edited_indices:
                            if bool(decision.get("saveCorrections", False)):
                                self._save_review_corrections(
                                    questions,
                                    edited_indices,
                                    active_tiku,
                                    true_list=true_list,
                                    false_list=false_list,
                                )
                            form_updates, summary = apply_solved_answers_to_homework(
                                parsed,
                                raw_answers,
                                answer_metas,
                                true_list=true_list,
                                false_list=false_list,
                            )
                            cover_rate = (summary["solved_count"] / total_q) * 100.0 if total_q else 0.0
                    will_submit = action == "submit"
                else:
                    logger.warning("当前运行环境不支持人工核验界面，独立作业「{}」自动降级为仅暂存", hw_label)
                    will_submit = False
            elif submit_mode == "auto":
                if summary["solved_count"] > 0 and cover_rate >= cover_rate_threshold * 100.0:
                    will_submit = True
                elif summary["solved_count"] > 0:
                    below_cover_rate = True
                    logger.info(
                        "独立作业「{}」题库覆盖率 {:.0f}% 低于 {:.0f}%，改为仅暂存",
                        hw_label,
                        cover_rate,
                        cover_rate_threshold * 100.0,
                    )

            if summary["solved_count"] <= 0:
                summary["saved"] = False
                summary["submitted"] = False
                summary["submit_mode"] = submit_mode
                summary["cover_rate"] = round(cover_rate, 1)
                summary["message"] = format_homework_summary_message(summary)
                return summary

            target_url, payload = build_homework_payload(
                parsed,
                form_updates,
                submit=will_submit,
                base_url=final_do_url,
            )
            action_label = "提交独立作业" if will_submit else "暂存独立作业"
            target_origin = f"https://{urlsplit(target_url).netloc}"
            headers = {
                "Origin": target_origin,
                "Referer": final_do_url,
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            }
            resp_text = self._text(
                "post",
                target_url,
                action_label,
                data=payload,
                headers=headers,
            )
            try:
                res_json = json.loads(resp_text)
            except (ValueError, TypeError):
                if "<" in resp_text:
                    check_html(resp_text, action_label)
                raise RuntimeError(f"{action_label}返回了无效响应，请检查登录状态") from None

            if not isinstance(res_json, dict) or not res_json.get("status"):
                default_err = "平台拒绝提交" if will_submit else "平台拒绝暂存"
                msg = redact(res_json.get("msg", default_err)) if isinstance(res_json, dict) else default_err
                if "已过期" in msg or "已截止" in msg:
                    raise RuntimeError(f"作业已过期或已截止：{msg}")
                raise RuntimeError(f"{action_label}失败：{msg}")

            summary["saved"] = True
            summary["submitted"] = bool(will_submit)
            summary["submit_mode"] = submit_mode
            summary["homework_title"] = hw_label
            summary["cover_rate"] = round(cover_rate, 1)
            summary["cover_rate_threshold"] = round(cover_rate_threshold * 100.0, 1)
            if below_cover_rate:
                summary["below_cover_rate"] = True
            summary["save_msg"] = redact(res_json.get("msg", "提交成功" if will_submit else "保存成功"))
            summary["message"] = format_homework_summary_message(summary)
            return summary
        finally:
            if owns_tiku and hasattr(active_tiku, "close"):
                try:
                    active_tiku.close()
                except Exception as exc:
                    logger.debug("关闭独立作业题库资源失败: {}", exc)
