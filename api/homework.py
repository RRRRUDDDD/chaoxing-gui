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
import requests

from api.answer import CacheDAO, normalize_submit_mode
from api.answer_check import match_answer, parse_options
from api.captcha import is_captcha_response
from api.course_tools import ToolCancelled, _check_html, _scalar
from api.decode import decode_homework_page
from api.logger import logger
from api.privacy import redact
from api.session import HTTP_TIMEOUT
from api.url_policy import UrlMessages, canonical_https_url


DEFAULT_TRUE_LIST: Tuple[str, ...] = ("正确", "对", "T", "True", "true", "√", "✓", "是")
DEFAULT_FALSE_LIST: Tuple[str, ...] = ("错误", "错", "F", "False", "false", "×", "✗", "否")


COURSE_URL = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse"
WORK_LIST_URL = "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/list"
WORK_SAVE_FALLBACK_URL = "https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNewWeb"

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
_WORK_LIST_PATH = re.compile(r"/(?:mooc-ans/)?(?:mooc2/)?work/(?:list|stuworklist|getAllWork)")
_DOWORK_PATH = re.compile(r"/(?:mooc-ans/)?(?:mooc2/)?work/(?:dowork|doHomeWorkNew)")
_SAVE_WORK_PATH = re.compile(r"/(?:mooc-ans/)?work/addStudentWorkNew(?:Web)?")
_TOKEN_VALUE = re.compile(r"[a-zA-Z0-9_-]{8,128}")
_URL_IN_ATTR_RE = re.compile(r"""['"]((?:https?://[^'"]+|/(?:mooc-ans/|mooc2/)?work/[^'"]+))['"]""")

_EXPIRED_KEYWORDS = ("已过期", "已截止", "已结束", "已关闭", "已超时")
_SUBMITTED_KEYWORDS = ("已完成", "已交", "已提交", "待批阅", "已批阅", "已打分", "已完成批阅")
_NOT_STARTED_KEYWORDS = ("未开始", "未开放", "暂未开放", "尚未开始", "未发布")
_PENDING_KEYWORDS = ("未交", "待做", "未完成", "未提交", "已保存", "暂存", "保存", "进行中", "退回", "打回", "重做", "待重做")


def _trusted_homework_url(value: str, *, purpose: str, base: Optional[str] = None) -> str:
    """Validate Chaoxing homework endpoints and upgrade to canonical HTTPS."""
    def allowed(host: str, parts) -> bool:
        if not re.fullmatch(r"[a-z0-9.-]+", host):
            return False
        if not _MOOC_HOST.fullmatch(host):
            raise ValueError(_TRUSTED_MESSAGES.untrusted)
        if purpose == "work_list":
            ok = bool(_WORK_LIST_PATH.fullmatch(parts.path))
        elif purpose == "dowork":
            ok = bool(_DOWORK_PATH.fullmatch(parts.path))
        elif purpose == "save":
            ok = bool(_SAVE_WORK_PATH.fullmatch(parts.path))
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


def extract_work_list_target(course_html: str, course: Dict[str, Any]) -> Tuple[str, Dict[str, Any]]:
    """Extract Chaoxing mooc2 homework list URL and query params from course HTML."""
    soup = _check_html(course_html, "课程主页")
    course_id = _scalar(course.get("courseId"))
    clazz_id = _scalar(course.get("clazzId"))
    cpi = _scalar(course.get("cpi"))
    if not (course_id and clazz_id and cpi):
        raise ValueError("缺少课程、班级或账号选课参数")

    # 1. Check direct nav link or data-url pointing to /mooc2/work/list
    for node in soup.find_all(["a", "li", "div"]):
        for attr in ("data-url", "data", "href", "onclick"):
            raw = str(node.get(attr) or "").strip()
            if not raw or "/work/list" not in raw:
                continue
            candidate = raw
            if attr == "onclick":
                match = _URL_IN_ATTR_RE.search(raw)
                if not match:
                    continue
                candidate = match.group(1)
            try:
                url = _trusted_homework_url(candidate, purpose="work_list", base=WORK_LIST_URL)
                parts = urlsplit(url)
                existing = dict(parse_qsl(parts.query, keep_blank_values=True))
                existing.setdefault("courseId", course_id)
                existing.setdefault("classId", clazz_id)
                existing.setdefault("cpi", cpi)
                existing.setdefault("ut", "s")
                clean_url = urlunsplit(("https", parts.netloc, parts.path, "", ""))
                return clean_url, existing
            except ValueError:
                continue

    # 2. Extract workEnc (fallback to enc)
    work_enc = ""
    for selector in (
        "input#workEnc",
        "input[name='workEnc']",
        "input#enc",
        "input[name='enc']",
    ):
        node = soup.select_one(selector)
        if node is not None:
            val = _scalar(node.get("value"))
            if _TOKEN_VALUE.fullmatch(val):
                work_enc = val
                break

    if not work_enc:
        for pattern in (
            r"""\bworkEnc\s*[:=]\s*['"]([a-zA-Z0-9_-]{8,128})['"]""",
            r"""[?&]enc=([a-zA-Z0-9_-]{16,128})\b""",
        ):
            match = re.search(pattern, course_html)
            if match:
                work_enc = match.group(1)
                break

    params: Dict[str, Any] = {
        "courseId": course_id,
        "classId": clazz_id,
        "cpi": cpi,
        "ut": "s",
    }
    if work_enc:
        params["enc"] = work_enc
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
    soup = _check_html(html_content, "课程作业列表")
    course_id = _scalar(course.get("courseId"))
    clazz_id = _scalar(course.get("clazzId"))
    cpi = _scalar(course.get("cpi"))
    course_title = str(course.get("title") or f"课程 {course_id}")[:120]

    # Match mooc2 homework list items
    containers = soup.select(".bottomList ul li, ul.ulDiv > li, .work-list li, li[data*='work']")
    if not containers:
        containers = [
            li for li in soup.find_all("li")
            if li.get("data") or li.get("onclick") or li.select_one("a[href*='work']")
        ]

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
            or _scalar(node.get("workid"))
            or _scalar(node.get("data-workid"))
            or ""
        )
        work_answer_id = (
            qparams.get("answerid")
            or qparams.get("workanswerid")
            or _scalar(node.get("answerid"))
            or _scalar(node.get("data-answerid"))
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
    for selector in ("input#totalPage", "input[name='totalPage']", "input#pageCount"):
        node = soup.select_one(selector)
        if node is not None and str(node.get("value") or "").isdigit():
            return max(1, min(MAX_WORK_LIST_PAGES, int(node.get("value"))))
    match = re.search(r"""\btotalPage\s*[:=]\s*['"]?(\d{1,3})['"]?""", html_content)
    if match:
        return max(1, min(MAX_WORK_LIST_PAGES, int(match.group(1))))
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
    }
    payload: Dict[str, str] = {}
    for key, val in parsed_page.items():
        if key in excluded_keys or not isinstance(key, str):
            continue
        if isinstance(val, (str, int, float)):
            payload[key] = str(val)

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
        db = None
        resolve_db = getattr(self.chaoxing, "_resolve_ai_db", None)
        if callable(resolve_db):
            try:
                db = resolve_db()
            except Exception:
                db = None
        if db is None:
            try:
                from api.ai import get_ai_db
                db = get_ai_db()
            except Exception as exc:
                logger.debug("独立作业核验回写获取 AI 题库失败: {}", exc)
                return
        if db is None:
            return
        try:
            from api.ai.engine import normalize_question_type
        except Exception:
            return
        for idx, raw_val in edited_indices:
            q = questions[idx]
            text = str(raw_val or "").strip()
            if not text:
                continue
            qtype = str(q.get("type") or "")
            bank_ans = text
            if qtype == "judgement":
                low = text.lower()
                if low in ("true", "正确", "对", "t", "√", "✓"):
                    bank_ans = "正确"
                elif low in ("false", "错误", "错", "f", "×", "✗"):
                    bank_ans = "错误"
            elif qtype in ("single", "multiple"):
                parsed_opts = parse_options(q.get("options"))
                if parsed_opts:
                    label_map = {label: opt_text for label, opt_text in parsed_opts}
                    matched = match_answer(text, q, true_list, false_list)
                    if matched.answer:
                        parts = [label_map[ch] for ch in matched.answer if ch in label_map]
                        if parts:
                            bank_ans = "###".join(parts)
            try:
                db.upsert_cached_answer(
                    question=str(q.get("title") or ""),
                    options=q.get("options") or "",
                    question_type=normalize_question_type(qtype),
                    answer=bank_ans,
                    model_name="人工核验纠错",
                    is_ai=False,
                )
                cache_key = CacheDAO.question_key(q)
                CacheDAO.get_shared().add_cache(cache_key, bank_ans)
            except Exception as exc:
                logger.warning("独立作业人工核验答案回写本地题库失败: {}", exc)

    def _check_cancelled(self) -> None:
        if callable(self.cancel_check) and self.cancel_check():
            raise ToolCancelled("任务已停止")

    def _wait(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while True:
            self._check_cancelled()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            time.sleep(min(0.2, remaining))

    def _request(self, method: str, url: str, label: str, **kwargs):
        self._check_cancelled()
        session = self.chaoxing.session_manager.get_session()
        response = None
        try:
            response = getattr(session, method)(
                url, timeout=HTTP_TIMEOUT, allow_redirects=False, **kwargs,
            )
            if is_captcha_response(response, inspect_body=True):
                response.close()
                response = None
                if not self.chaoxing.solve_captcha(self.cancel_check):
                    self._check_cancelled()
                    raise RuntimeError(f"{label}需要验证码，自动识别未通过，请在浏览器中手动完成验证")
                self._check_cancelled()
                response = getattr(session, method)(
                    url, timeout=HTTP_TIMEOUT, allow_redirects=False, **kwargs,
                )
                if is_captcha_response(response, inspect_body=True):
                    raise RuntimeError(f"{label}需要验证码，自动识别未通过，请在浏览器中手动完成验证")
            if response.status_code != 200:
                if response.status_code in {401, 403}:
                    raise RuntimeError(f"{label}访问受限或登录已失效（HTTP {response.status_code}）")
                raise RuntimeError(f"{label}请求失败（HTTP {response.status_code}）")
            return response
        except requests.RequestException as exc:
            if response is not None:
                response.close()
            raise RuntimeError(f"{label}网络请求失败（{type(exc).__name__}）") from None
        except BaseException:
            if response is not None:
                response.close()
            raise

    def _text(self, method: str, url: str, label: str, **kwargs) -> str:
        response = self._request(method, url, label, **kwargs)
        try:
            return response.text
        finally:
            response.close()

    @staticmethod
    def public_homework(homework: Dict[str, Any]) -> Dict[str, Any]:
        """Return a sanitized copy safe for frontend/task snapshots (no signed URLs)."""
        return {
            key: deepcopy(homework[key])
            for key in PUBLIC_HOMEWORK_FIELDS
            if key in homework
        }

    def list_course_homeworks(
        self,
        course: Dict[str, Any],
        *,
        on_page: Optional[Callable[[int, int], None]] = None,
    ) -> List[Dict[str, Any]]:
        """Fetch and parse all homework items for a course."""
        self._check_cancelled()
        params = {
            "courseid": _scalar(course.get("courseId")),
            "clazzid": _scalar(course.get("clazzId")),
            "cpi": _scalar(course.get("cpi")),
            "ut": "s",
            "t": int(time.time() * 1000),
        }
        if not all(params[k] for k in ("courseid", "clazzid", "cpi")):
            raise ValueError("缺少课程、班级或账号选课参数")

        course_html = self._text("get", COURSE_URL, "课程主页", params=params)
        list_url, list_params = extract_work_list_target(course_html, course)

        first_html = self._text(
            "get",
            list_url,
            "课程作业列表",
            params={**list_params, "pageNum": 1},
            headers={"Referer": COURSE_URL},
        )
        total_pages = parse_homework_list_total_pages(first_html)
        collected: Dict[str, Dict[str, Any]] = {}
        for item in parse_homework_list(first_html, course, base_url=list_url):
            collected[item["id"]] = item
        if callable(on_page):
            on_page(1, total_pages)

        for page in range(2, total_pages + 1):
            self._wait(PAGE_THROTTLE_SECONDS)
            page_html = self._text(
                "get",
                list_url,
                "课程作业列表",
                params={**list_params, "pageNum": page},
                headers={"Referer": COURSE_URL},
            )
            for item in parse_homework_list(page_html, course, base_url=list_url):
                collected.setdefault(item["id"], item)
            if callable(on_page):
                on_page(page, total_pages)

        return list(collected.values())

    def solve_and_save_homework(
        self,
        course: Dict[str, Any],
        homework: Dict[str, Any],
        *,
        on_progress: Optional[Callable[[int, int], None]] = None,
        tiku: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Fetch a homework page, solve questions with partial-success support, and save-only."""
        self._check_cancelled()
        if homework.get("expired"):
            raise ValueError("该作业已过期/已截止，无法作答")
        if homework.get("submitted"):
            raise ValueError("该作业已提交，无需重复暂存")
        if homework.get("not_started"):
            raise ValueError("该作业尚未开放")

        do_url = str(homework.get("do_url") or "").strip()
        if not do_url:
            raise ValueError("缺少有效的作业答题链接，请重新读取作业列表")
        do_url = _trusted_homework_url(do_url, purpose="dowork", base=WORK_LIST_URL)

        owns_tiku = tiku is None
        active_tiku = tiku if tiku is not None else self.tiku_factory(self.tiku_config)
        try:
            if getattr(active_tiku, "DISABLE", False):
                raise RuntimeError("未启用 AI 答题或外部 OCS 题库，请先在答题设置或 AI 工作台中启用后再处理独立作业")

            page_html = self._text(
                "get",
                do_url,
                "独立作业页面",
                headers={"Referer": WORK_LIST_URL},
            )
            _check_html(page_html, "独立作业页面")
            parsed = decode_homework_page(page_html)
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
                base_url=do_url,
            )
            action_label = "提交独立作业" if will_submit else "暂存独立作业"
            headers = {
                "Referer": do_url,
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
                    _check_html(resp_text, action_label)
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
