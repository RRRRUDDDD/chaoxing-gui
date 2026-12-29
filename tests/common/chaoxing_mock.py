"""Thread-safe local HTTP mock server simulating real Chaoxing endpoints over 127.0.0.1:0.

Designed for fast, deterministic end-to-end scenario tests using real ``requests`` TCP
sockets, headers, cookies (including session cookies with ``expires=None``), redirects,
status codes, and abrupt socket disconnects — without hitting the network or editing
production ``api/`` code.
"""
from __future__ import annotations

import base64
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from hashlib import md5
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import socket
import threading
import time
from typing import Any, Callable
from unittest.mock import patch
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

import api.cxsecret_font as cxfont
from api.base import Account, Chaoxing
from api.quiz_retry import canonical_objective_answer


def compute_video_enc(
    clazz_id: str,
    job_id: str,
    object_id: str,
    playing_time: int,
    duration: int,
    user_id: str,
) -> str:
    """Compute the exact Chaoxing multimedia/log/a ``enc`` MD5 digest."""
    raw = (
        f"[{clazz_id}][{user_id}][{job_id}][{object_id}]"
        f"[{int(playing_time) * 1000}][d_yHJ!$pdA~5][{int(duration) * 1000}][0_{int(duration)}]"
    )
    return md5(raw.encode("utf-8")).hexdigest()


def build_obfuscated_font_ttf(
    obfuscated_to_plain: dict[str, str],
    *,
    post_format_3: bool = True,
) -> tuple[str, dict[str, str]]:
    """Build a valid synthetic TrueType font mapping obfuscated chars to distinct glyphs.

    Returns ``(base64_ttf, hash_to_uni)`` where ``hash_to_uni`` maps each generated
    glyph's MD5 contour hash (computed by ``api.cxsecret_font.hash_glyph``) to the
    target plaintext Unicode name (``"uniXXXX"``).
    """
    fb = FontBuilder(1000, isTTF=True)
    glyph_order = [".notdef"]
    cmap: dict[int, str] = {}
    glyphs: dict[str, Any] = {}
    metrics: dict[str, tuple[int, int]] = {}

    notdef_pen = TTGlyphPen(None)
    notdef_pen.moveTo((50, 0))
    notdef_pen.lineTo((450, 0))
    notdef_pen.lineTo((450, 700))
    notdef_pen.lineTo((50, 700))
    notdef_pen.closePath()
    glyphs[".notdef"] = notdef_pen.glyph()
    metrics[".notdef"] = (500, 50)

    hash_to_uni: dict[str, str] = {}
    for idx, (obf_char, plain_char) in enumerate(obfuscated_to_plain.items(), start=1):
        if len(obf_char) != 1 or len(plain_char) != 1:
            raise ValueError("obfuscated_to_plain must map single characters to single characters")
        cp = ord(obf_char)
        gname = f"glyph_{idx:03d}" if post_format_3 else f"uni{cp:04X}"
        glyph_order.append(gname)
        cmap[cp] = gname

        # Construct a unique, valid non-empty contour for every character so hash_glyph()
        # produces a distinct deterministic MD5 digest.
        x0 = 40 + idx * 17
        y0 = 20 + idx * 13
        x1 = x0 + 260 + (idx % 7) * 19
        y1 = y0 + 520 + (idx % 5) * 23
        pen = TTGlyphPen(None)
        pen.moveTo((x0, y0))
        pen.lineTo((x1, y0))
        pen.lineTo((x1, y1))
        pen.lineTo((x0 + idx * 3, y1))
        pen.closePath()
        glyph = pen.glyph()
        glyphs[gname] = glyph
        metrics[gname] = (1000, x0)

        digest = cxfont.hash_glyph(glyph)
        hash_to_uni[digest] = f"uni{ord(plain_char):X}"

    fb.setupGlyphOrder(glyph_order)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "MockCxSecret", "styleName": "Regular"})
    fb.setupOS2()
    fb.setupPost(keepGlyphNames=not post_format_3)

    buf = io.BytesIO()
    fb.font.save(buf)
    fb.font.close()
    return base64.b64encode(buf.getvalue()).decode("ascii"), hash_to_uni


def build_course_list_html(courses: list[dict[str, Any]]) -> str:
    """Build Chaoxing ``/mooc2-ans/visit/courselistdata`` HTML."""
    blocks = []
    for c in courses:
        cid = str(c["courseId"])
        clazz_id = str(c["clazzId"])
        cpi = str(c["cpi"])
        title = str(c.get("title") or f"Course {cid}")
        href = f"https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid={cid}&clazzid={clazz_id}&cpi={cpi}&ut=s"
        blocks.append(
            f'<div class="course" id="course_{cid}_{clazz_id}" info="" roleid="3">'
            f'<a href="{href}">'
            f'<span class="course-name" title="{title}">{title}</span>'
            f"</a>"
            f'<input class="clazzId" value="{clazz_id}" />'
            f'<input class="courseId" value="{cid}" />'
            f'<p class="margint10" title="{title}"></p>'
            f'<p class="color3" title="MockTeacher"></p>'
            f"</div>"
        )
    return "<html><body>" + "".join(blocks) + "</body></html>"


def build_course_point_html(
    points: list[dict[str, Any]],
    *,
    job_progress: tuple[int, int] | None = None,
) -> str:
    """Build Chaoxing ``/mooc2-ans/mycourse/studentcourse`` chapter tree HTML."""
    items = []
    for pt in points:
        pid = str(pt["id"])
        title = str(pt.get("title") or f"章节 {pid}")
        job_count = int(pt.get("jobCount", 1))
        if pt.get("need_unlock"):
            tip = "需解锁"
        elif pt.get("has_finished"):
            tip = "已完成"
        else:
            tip = f"待完成任务点 {job_count}"
        items.append(
            f'<li><div id="cur{pid}">'
            f'<a class="clicktitle">{title}</a>'
            f'<input class="knowledgeJobCount" value="{job_count}" />'
            f'<span class="bntHoverTips">{tip}</span>'
            f"</div></li>"
        )
    progress_html = ""
    if job_progress is not None:
        done, total = job_progress
        progress_html = f'<div class="jobProgress">已完成任务点: {done} / {total}</div>'
    return (
        "<!DOCTYPE html><html><body>"
        f"{progress_html}"
        '<div class="chapter_unit"><ul>'
        + "".join(items)
        + "</ul></div></body></html>"
    )


def build_cards_html(
    attachments: list[dict[str, Any]],
    defaults: dict[str, Any] | None = None,
    *,
    not_open: bool = False,
    cardcount: int | None = 1,
) -> str:
    """Build Chaoxing ``/mooc-ans/knowledge/cards`` HTML."""
    if not_open:
        return "<!DOCTYPE html><html><body><p>该章节未开放，请完成前置章节后再试</p></body></html>"
    payload = {
        "attachments": attachments,
        "defaults": defaults or {},
    }
    count_input = (
        f'<input type="hidden" id="cardcount" name="cardcount" value="{int(cardcount)}" />'
        if cardcount is not None
        else ""
    )
    return (
        "<!DOCTYPE html><html><body>"
        f"{count_input}"
        f"<script>mArg = {json.dumps(payload, ensure_ascii=False, separators=(',', ':'))};</script>"
        "</body></html>"
    )


def build_captcha_page_html(*, include_form: bool = True) -> str:
    """Build Chaoxing anti-spider image verification HTML."""
    form = (
        '<form action="/html/processVerify.ac" method="get">'
        '<img src="/processVerifyPng.ac?t=12345" />'
        '<input name="ucode" value="" />'
        "</form>"
        if include_form
        else '<img src="/processVerifyPng.ac?t=12345" />'
    )
    return f"<!DOCTYPE html><html><head><title>验证码</title></head><body>{form}</body></html>"


def build_work_page_html(
    *,
    course_id: str,
    clazz_id: str,
    work_id: str,
    work_answer_id: str,
    questions: list[dict[str, Any]],
    enc: str = "mock-work-enc",
    knowledge_id: str = "",
    job_id: str = "",
    cpi: str = "",
    font_b64: str | None = None,
) -> str:
    """Build Chaoxing chapter-quiz form HTML (with optional obfuscated TTF & multi-blanks)."""
    style_tag = ""
    if font_b64:
        style_tag = (
            '<style id="cxSecretStyle">'
            "@font-face {"
            "font-family: 'font-cxsecret';"
            f"src: url('data:application/font-ttf;charset=utf-8;base64,{font_b64}') format('truetype');"
            "}"
            ".font-cxsecret { font-family: 'font-cxsecret' !important; }"
            "</style>"
        )

    qids = [str(q["id"]) for q in questions]
    hidden_inputs = [
        f'<input type="hidden" name="courseId" value="{course_id}" />',
        f'<input type="hidden" name="classId" value="{clazz_id}" />',
        f'<input type="hidden" name="workId" value="{work_id}" />',
        f'<input type="hidden" name="workAnswerId" value="{work_answer_id}" />',
        f'<input type="hidden" name="enc" value="{enc}" />',
        f'<input type="hidden" name="knowledgeid" value="{knowledge_id}" />',
        f'<input type="hidden" name="jobid" value="{job_id}" />',
        f'<input type="hidden" name="originJobId" value="{job_id}" />',
        f'<input type="hidden" name="cpi" value="{cpi}" />',
        '<input type="hidden" name="pyFlag" value="1" />',
        f'<input type="hidden" name="answerwqbid" value="{",".join(qids)}," />',
    ]

    blocks: list[str] = []
    for idx, q in enumerate(questions, start=1):
        qid = str(q["id"])
        qtype = str(q.get("type") or "single")
        type_code = {"single": "0", "multiple": "1", "completion": "2", "judgement": "3"}.get(qtype, "0")
        title_cls = "clearfix font-cxsecret" if q.get("obfuscated") else "clearfix"
        title_text = str(q["title"])

        if qtype in ("single", "multiple", "judgement"):
            lis = []
            for opt in q.get("options", []):
                opt_cls = ' class="font-cxsecret"' if q.get("obfuscated") else ""
                lis.append(f'<li aria-label="{opt} 选择"{opt_cls}>{opt}</li>')
            body_html = f'<ul class="Zy_ulTop">{"".join(lis)}</ul>'
            extra_inputs = (
                f'<input type="hidden" name="answer{qid}" value="" />'
                f'<input type="hidden" name="answertype{qid}" value="{type_code}" />'
            )
        elif qtype == "completion":
            blanks = max(1, int(q.get("blank_count", 1)))
            hidden_inputs.append(f'<input type="hidden" name="tiankongsize{qid}" value="{blanks}" />')
            blank_inputs = "".join(
                f'<textarea name="answerEditor{qid}{b}"></textarea>'
                for b in range(1, blanks + 1)
            )
            body_html = f'<div class="completionBlanks">{blank_inputs}</div>'
            extra_inputs = (
                f'<input type="hidden" name="answer{qid}" value="" />'
                f'<input type="hidden" name="answertype{qid}" value="2" />'
            )
        else:
            body_html = f'<textarea name="answer{qid}"></textarea>'
            extra_inputs = f'<input type="hidden" name="answertype{qid}" value="{type_code}" />'

        blocks.append(
            f'<div class="singleQuesId" data="{qid}">'
            f'<div class="TiMu" data="{type_code}">'
            f'<div class="Zy_TItle clearfix"><div class="{title_cls}">{idx}. {title_text}</div></div>'
            f"{body_html}"
            f"</div>"
            f"{extra_inputs}"
            f"</div>"
        )

    return (
        "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='utf-8' />"
        f"{style_tag}"
        "</head><body>"
        '<form id="submitForm" action="/mooc-ans/work/addStudentWorkNew" method="post">'
        + "".join(hidden_inputs)
        + "".join(blocks)
        + "</form></body></html>"
    )


def build_record_list_html(
    records: list[dict[str, Any]],
    *,
    pass_score: float = 60.0,
    can_redo: bool = False,
    remaining_redos: int | None = None,
    redo_url: str | None = None,
    uses_retest: bool = False,
    retest_params: dict[str, str] | None = None,
) -> str:
    """Build Chaoxing ``/mooc-ans/work/record-list`` HTML."""
    if not records:
        return "<!DOCTYPE html><html><body><div>暂无作答记录</div></body></html>"
    rows = []
    for rec in records:
        times = int(rec["times"])
        score = rec.get("score")
        status = str(rec.get("status") or ("已完成" if score is not None else "未提交"))
        score_text = f"{score:g}分" if score is not None else "--"
        submit_time = str(rec.get("submit_time") or "")
        time_html = f'<span class="viewTime">{submit_time}</span>' if submit_time else ""
        rows.append(
            f'<li class="recordRow">'
            f'<span class="viewNum">第{times}次</span>'
            f'<span class="viewScore">{score_text}</span>'
            f'<span class="viewStatus">{status}</span>'
            f"{time_html}"
            f"</li>"
        )
    meta_parts = [f"<div>及格线：{pass_score:g}</div>"]
    if remaining_redos is not None:
        meta_parts.append(f"<div>剩余重做次数：{remaining_redos}次</div>")
    if can_redo:
        if redo_url:
            meta_parts.append(f'<a class="redoBtn" href="{redo_url}">重做</a>')
        elif uses_retest:
            meta_parts.append('<button type="button" onclick="redoTest()">重做</button>')
        else:
            meta_parts.append('<a class="redoBtn" href="javascript:void(0)" onclick="redoTest()">重做</a>')
    hidden = "".join(
        f'<input type="hidden" name="{k}" value="{v}" />'
        for k, v in (retest_params or {}).items()
    )
    return (
        "<!DOCTYPE html><html><body>"
        f"{hidden}"
        f"{''.join(meta_parts)}"
        f"<ul>{''.join(rows)}</ul>"
        "</body></html>"
    )


def build_hidden_answer_detail_html(
    question_grades: list[dict[str, Any]],
    *,
    score: float,
    passed: bool,
    can_redo: bool = False,
    remaining_redos: int | None = None,
    redo_url: str | None = None,
    uses_retest: bool = True,
    retest_params: dict[str, str] | None = None,
) -> str:
    """Build a graded ``/mooc-ans/work/record-detail`` page with hidden correct answers.

    Intentionally omits ``正确答案`` and exposes only ``marking_dui`` / ``marking_cuo`` /
    ``marking_bandui`` CSS classes alongside ``我的答案``.
    """
    status_label = "已通过" if passed else "未及格"
    blocks = [
        f'<div class="testTit_status">{status_label}（{score:g}分）</div>',
    ]
    if remaining_redos is not None:
        blocks.append(f"<div>剩余重做次数：{remaining_redos}次</div>")
    if can_redo:
        if redo_url:
            blocks.append(f'<a class="redoBtn" href="{redo_url}">重做</a>')
        elif uses_retest:
            blocks.append('<a class="redoBtn" href="javascript:void(0)" onclick="redoTest()">重做</a>')
    for k, v in (retest_params or {}).items():
        blocks.append(f'<input type="hidden" name="{k}" value="{v}" />')

    cls_map = {
        "right": "marking_dui",
        "wrong": "marking_cuo",
        "half": "marking_bandui",
    }
    for row in question_grades:
        qid = str(row["id"])
        mark_cls = cls_map.get(str(row.get("status") or "wrong"), "marking_cuo")
        my_answer = str(row.get("my_answer") or "")
        blocks.append(
            f'<div class="TiMu singleQuesId" data="{qid}">'
            f'<div class="newAnswerBx">'
            f'<span class="{mark_cls}"></span>'
            f'<div class="answerCon">我的答案：{my_answer}</div>'
            f"</div>"
            f"</div>"
        )
    return "<!DOCTYPE html><html><body>" + "".join(blocks) + "</body></html>"


@dataclass
class RecordedRequest:
    seq: int
    method: str
    host: str
    path: str
    query: dict[str, list[str]]
    headers: dict[str, str]
    cookies: dict[str, str]
    form: dict[str, list[str]]
    body: bytes
    status: int
    timestamp: float

    def param(self, key: str, default: str = "") -> str:
        values = self.query.get(key)
        return values[0] if values else default

    def form_value(self, key: str, default: str = "") -> str:
        values = self.form.get(key)
        return values[0] if values else default


@dataclass
class MockVideo:
    objectid: str
    jobid: str
    name: str = "Mock Video"
    duration: int = 60
    dtoken: str = "dtoken-v1"
    report_time_interval: int = 30
    play_time_ms: int = 0
    rt: str = "0.9"
    mid: str = "mid-video-1"
    aid: str = "aid-video-1"
    otherinfo: str = "nodeId_101-cpi_3003"
    # Optional token rotation: list of (dtoken, duration, play_time_ms_or_None) returned across status refreshes
    status_sequence: list[dict[str, Any]] = field(default_factory=list)
    # Return 403 on the first N multimedia/log/a requests (forcing status refresh & dtoken rotation)
    forbidden_on_logs: int = 0
    # When > 0, isdrag=4 returns isPassed=False and knowledge/cards confirms isPassed=True after N card polls
    confirm_after_card_reads: int = 0
    # Runtime state
    status_calls: int = 0
    log_calls: int = 0
    end_reported: bool = False
    card_reads_after_end: int = 0
    passed: bool = False
    logs: list[dict[str, Any]] = field(default_factory=list)
    active_dtoken: str = ""
    active_duration: int = 0

    def __post_init__(self) -> None:
        self.active_dtoken = self.dtoken
        self.active_duration = self.duration


@dataclass
class MockWork:
    work_id: str
    jobid: str
    name: str = "Mock Quiz"
    work_answer_id: str = "wa-1001"
    enc: str = "mock-work-enc"
    mid: str = "mid-work-1"
    aid: str = "aid-work-1"
    otherinfo: str = "nodeId_101-cpi_3003"
    questions: list[dict[str, Any]] = field(default_factory=list)
    answer_key: dict[str, Any] = field(default_factory=dict)
    font_b64: str | None = None
    # Redirect /mooc-ans/api/work -> /mooc-ans/workHandle/handle
    redirect_to_handle: bool = True
    # Anti-spider / refusal simulation
    captcha_before_work: int = 0
    always_captcha: bool = False
    always_status: int | None = None
    # Grading & hidden-answer redo configuration
    pass_score: float = 60.0
    hide_correct_answers: bool = True
    remaining_redos: int = 1
    uses_retest: bool = True
    initial_placeholder_record: bool = True
    # Runtime state
    fetch_calls: int = 0
    submissions: list[dict[str, str]] = field(default_factory=list)
    records: list[dict[str, Any]] = field(default_factory=list)
    detail_by_times: dict[int, list[dict[str, Any]]] = field(default_factory=dict)
    passed: bool = False
    current_work_answer_id: str = ""

    def __post_init__(self) -> None:
        self.current_work_answer_id = self.work_answer_id
        if self.initial_placeholder_record and not self.records:
            self.records.append({"times": 1, "score": 0.0, "status": "未提交", "submit_time": ""})


@dataclass
class MockChapter:
    chapter_id: str
    title: str
    videos: list[MockVideo] = field(default_factory=list)
    works: list[MockWork] = field(default_factory=list)
    documents: list[dict[str, Any]] = field(default_factory=list)
    reads: list[dict[str, Any]] = field(default_factory=list)
    unlocked_by: str | None = None
    permanently_not_open: bool = False
    need_unlock_flag: bool = False
    ktoken: str = "mock-ktoken"
    mt_enc: str = "mock-mtenc"
    report_time_interval: int = 30
    empty_completed: bool = False

    def total_job_count(self) -> int:
        return len(self.videos) + len(self.works) + len(self.documents) + len(self.reads)


@dataclass
class MockCourse:
    course_id: str
    clazz_id: str
    cpi: str
    title: str = "Mock Course"
    chapters: list[MockChapter] = field(default_factory=list)

    def as_dict(self) -> dict[str, str]:
        return {
            "courseId": self.course_id,
            "clazzId": self.clazz_id,
            "cpi": self.cpi,
            "title": self.title,
        }


class LocalChaoxingAdapter(HTTPAdapter):
    """Requests HTTPAdapter routing ``*.chaoxing.com`` to local ``127.0.0.1:<port>``.

    Preserves real TCP/HTTP framing, logical ``https://*.chaoxing.com/...`` URLs,
    ``Host`` headers, redirects, and ``Set-Cookie`` parsing (including ``Secure`` and
    ``expires=None`` session cookies).
    """

    def __init__(
        self,
        port: int,
        *,
        fast_retries: bool = True,
        chaoxing_hosts: tuple[str, ...] = (".chaoxing.com", "chaoxing.com"),
        **kwargs: Any,
    ) -> None:
        self._mock_port = int(port)
        self._chaoxing_hosts = chaoxing_hosts
        if fast_retries and isinstance(kwargs.get("max_retries"), Retry):
            orig: Retry = kwargs["max_retries"]
            kwargs["max_retries"] = Retry(
                total=orig.total,
                connect=orig.connect,
                read=orig.read,
                redirect=orig.redirect,
                status=orig.status,
                status_forcelist=orig.status_forcelist,
                allowed_methods=orig.allowed_methods,
                backoff_factor=0.0,
                respect_retry_after_header=orig.respect_retry_after_header,
            )
        super().__init__(**kwargs)

    def _is_chaoxing_host(self, hostname: str | None) -> bool:
        if not hostname:
            return False
        low = hostname.lower()
        return any(
            low == domain or (domain.startswith(".") and low.endswith(domain))
            for domain in self._chaoxing_hosts
        )

    def send(
        self,
        request,
        stream=False,
        timeout=None,
        verify=True,
        cert=None,
        proxies=None,
    ):
        parts = urlsplit(request.url)
        if not self._is_chaoxing_host(parts.hostname):
            return super().send(
                request,
                stream=stream,
                timeout=timeout,
                verify=verify,
                cert=cert,
                proxies=proxies,
            )

        rewritten = request.copy()
        rewritten.url = urlunsplit(
            ("http", f"127.0.0.1:{self._mock_port}", parts.path or "/", parts.query, parts.fragment)
        )
        rewritten.headers["Host"] = parts.netloc
        rewritten.headers["X-Chaoxing-Origin-Host"] = parts.netloc
        rewritten._chaoxing_original_request = request  # type: ignore[attr-defined]
        return super().send(
            rewritten,
            stream=stream,
            timeout=timeout,
            verify=False,
            cert=cert,
            proxies={"http": None, "https": None},
        )

    def build_response(self, req, resp):
        original_req = getattr(req, "_chaoxing_original_request", req)
        return super().build_response(original_req, resp)


class _NoOpRateLimiter:
    """Zero-delay rate limiter drop-in for fast deterministic tests."""

    call_interval = 0.0

    def limit_rate(self, *args: Any, **kwargs: Any) -> None:
        return None


class _QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def handle_error(self, request, client_address) -> None:  # pragma: no cover - intentional reset noise
        return None


class ChaoxingMockServer:
    """Reusable local Chaoxing HTTP mock server bound to ``127.0.0.1:0``."""

    def __init__(self, *, expected_uid: str = "10086", expected_fid: str = "1024") -> None:
        self._lock = threading.RLock()
        self.expected_uid = str(expected_uid)
        self.expected_fid = str(expected_fid)

        self._courses: dict[str, MockCourse] = {}
        self._chapters_by_id: dict[str, tuple[MockCourse, MockChapter]] = {}
        self._videos_by_objectid: dict[str, tuple[MockCourse, MockChapter, MockVideo]] = {}
        self._works_by_id: dict[str, tuple[MockCourse, MockChapter, MockWork]] = {}

        self._faults: list[tuple[str, deque[Any]]] = []
        self._custom_handlers: list[tuple[str, Callable[[RecordedRequest], tuple[int, dict[str, str], bytes] | None]]] = []
        self._required_cookies: dict[str, str] = {}
        self._required_cookie_paths: tuple[str, ...] = ()
        self._login_set_cookies: list[str] = [
            f"_uid={self.expected_uid}; Domain=.chaoxing.com; Path=/",
            f"fid={self.expected_fid}; Domain=.chaoxing.com; Path=/",
            "JSESSIONID=mock-session-no-expiry; Domain=.chaoxing.com; Path=/; Secure",
        ]

        self._requests: list[RecordedRequest] = []
        self._seq = 0
        self._server: _QuietThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> "ChaoxingMockServer":
        if self._server is not None:
            return self
        mock = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            timeout = 2.0

            def log_message(self, format: str, *args: Any) -> None:
                return None

            def do_GET(self) -> None:
                mock._dispatch(self, "GET")

            def do_POST(self) -> None:
                mock._dispatch(self, "POST")

            def do_HEAD(self) -> None:
                mock._dispatch(self, "HEAD")

        self._server = _QuietThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.port = int(self._server.server_address[1])
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.05},
            name=f"chaoxing-mock-{self.port}",
            daemon=True,
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        server = self._server
        thread = self._thread
        self._server = None
        self._thread = None
        if server is not None:
            try:
                server.shutdown()
            finally:
                server.server_close()
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)

    def __enter__(self) -> "ChaoxingMockServer":
        return self.start()

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()

    @contextmanager
    def route_sessions(self, *, fast_retries: bool = True):
        """Patch ``api.session.HTTPAdapter`` so all ``SessionManager`` traffic hits this server."""
        port = self.port
        if not port:
            raise RuntimeError("ChaoxingMockServer must be started before routing sessions")

        class _BoundLocalAdapter(LocalChaoxingAdapter):
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                super().__init__(port, fast_retries=fast_retries, *args, **kwargs)

        with patch("api.session.HTTPAdapter", _BoundLocalAdapter):
            yield self

    def make_chaoxing(
        self,
        *,
        username: str = "mock-user",
        password: str = "mock-pass",
        tiku: Any = None,
        cookies: dict[str, str] | None = None,
        fast_limiters: bool = True,
        **kwargs: Any,
    ) -> Chaoxing:
        """Create a real ``Chaoxing`` client pre-configured with cookies & optional zero-wait limiters."""
        client = Chaoxing(account=Account(username, password), tiku=tiku, **kwargs)
        if fast_limiters:
            client.rate_limiter = _NoOpRateLimiter()
            client.video_log_limiter = _NoOpRateLimiter()
        if cookies is not None:
            client.session_manager.set_cookies(cookies)
        else:
            client.session_manager.set_cookies(
                {"_uid": self.expected_uid, "fid": self.expected_fid}
            )
        return client

    # ------------------------------------------------------------------
    # State registration & fault injection
    # ------------------------------------------------------------------

    def register_course(self, course: MockCourse) -> MockCourse:
        with self._lock:
            self._courses[course.course_id] = course
            for ch in course.chapters:
                self._index_chapter(course, ch)
        return course

    def _index_chapter(self, course: MockCourse, ch: MockChapter) -> None:
        self._chapters_by_id[ch.chapter_id] = (course, ch)
        for v in ch.videos:
            self._videos_by_objectid[v.objectid] = (course, ch, v)
        for w in ch.works:
            self._works_by_id[w.work_id] = (course, ch, w)
            self._works_by_id[w.jobid] = (course, ch, w)

    def inject_faults(self, path_substring: str, sequence: list[Any]) -> None:
        """Queue FIFO faults for requests whose path contains ``path_substring``.

        Supported fault entries:
        - ``"reset"`` / ``"drop"``: abruptly close TCP socket without sending HTTP status.
        - ``int`` (e.g. ``502``, ``503``, ``403``, ``500``): respond with that HTTP status.
        - ``"captcha"``: respond 200 with ``/processVerifyPng.ac`` + ``/html/processVerify.ac`` HTML.
        - ``"captcha_url_only"``: respond 200 ``text/plain`` containing ``processVerify.ac``
          (bypasses ``is_captcha_response`` body HTML check so ``_fetch_work_page`` exercises backoff).
        - ``"ok"``: pass through to normal handler.
        """
        with self._lock:
            self._faults.append((path_substring, deque(sequence)))

    def require_cookies(self, cookies: dict[str, str], *, paths: tuple[str, ...] = ()) -> None:
        """Require specific Cookie name/value pairs (returning 401 if missing or mismatched)."""
        with self._lock:
            self._required_cookies = dict(cookies)
            self._required_cookie_paths = tuple(paths)

    def set_login_cookies(self, set_cookie_headers: list[str]) -> None:
        with self._lock:
            self._login_set_cookies = list(set_cookie_headers)

    def add_handler(
        self,
        path_substring: str,
        handler: Callable[[RecordedRequest], tuple[int, dict[str, str], bytes] | None],
    ) -> None:
        with self._lock:
            self._custom_handlers.append((path_substring, handler))

    @property
    def requests(self) -> list[RecordedRequest]:
        with self._lock:
            return list(self._requests)

    def requests_for(self, path_substring: str) -> list[RecordedRequest]:
        with self._lock:
            return [r for r in self._requests if path_substring in r.path]

    def clear_requests(self) -> None:
        with self._lock:
            self._requests.clear()

    # ------------------------------------------------------------------
    # Chapter lock/completion helpers
    # ------------------------------------------------------------------

    def _chapter_is_completed(self, ch: MockChapter) -> bool:
        if ch.permanently_not_open:
            return False
        if ch.total_job_count() == 0:
            return ch.empty_completed
        return (
            all(v.passed for v in ch.videos)
            and all(w.passed for w in ch.works)
            and all(bool(d.get("passed")) for d in ch.documents)
            and all(bool(r.get("passed")) for r in ch.reads)
        )

    def _chapter_is_locked(self, ch: MockChapter) -> bool:
        if ch.permanently_not_open:
            return True
        if ch.unlocked_by:
            prereq_entry = self._chapters_by_id.get(ch.unlocked_by)
            if prereq_entry is not None:
                _, prereq = prereq_entry
                return not self._chapter_is_completed(prereq)
        return False

    def _course_progress_counts(self, course: MockCourse) -> tuple[int, int]:
        done = 0
        total = 0
        for ch in course.chapters:
            for v in ch.videos:
                total += 1
                if v.passed:
                    done += 1
            for w in ch.works:
                total += 1
                if w.passed:
                    done += 1
            for d in ch.documents:
                total += 1
                if d.get("passed"):
                    done += 1
            for r in ch.reads:
                total += 1
                if r.get("passed"):
                    done += 1
        return done, total

    def _build_chapter_attachments(self, ch: MockChapter) -> list[dict[str, Any]]:
        attachments: list[dict[str, Any]] = []
        for v in ch.videos:
            if v.end_reported and not v.passed and v.confirm_after_card_reads > 0:
                v.card_reads_after_end += 1
                if v.card_reads_after_end >= v.confirm_after_card_reads:
                    v.passed = True
            attachments.append(
                {
                    "type": "video",
                    "job": True,
                    "jobid": v.jobid,
                    "objectId": v.objectid,
                    "mid": v.mid,
                    "aid": v.aid,
                    "otherInfo": v.otherinfo,
                    "playTime": v.play_time_ms,
                    "isPassed": v.passed,
                    "attDuration": "",
                    "attDurationEnc": "",
                    "videoFaceCaptureEnc": "",
                    "property": {
                        "name": v.name,
                        "objectid": v.objectid,
                        "rt": v.rt,
                        "module": "insertvideo",
                        "_jobid": v.jobid,
                    },
                }
            )
        for w in ch.works:
            attachments.append(
                {
                    "type": "workid",
                    "job": True,
                    "jobid": w.jobid,
                    "mid": w.mid,
                    "aid": w.aid,
                    "enc": w.enc,
                    "otherInfo": w.otherinfo,
                    "isPassed": w.passed,
                    "property": {
                        "title": w.name,
                        "workid": w.work_id,
                        "_jobid": w.jobid,
                    },
                }
            )
        for d in ch.documents:
            attachments.append(
                {
                    "type": "document",
                    "job": True,
                    "jobid": d["jobid"],
                    "mid": d.get("mid", "mid-doc"),
                    "aid": d.get("aid", "aid-doc"),
                    "jtoken": d.get("jtoken", "jtok-doc"),
                    "enc": d.get("enc", "enc-doc"),
                    "otherInfo": d.get("otherinfo", f"nodeId_{ch.chapter_id}-cpi_0"),
                    "isPassed": bool(d.get("passed")),
                    "property": {
                        "objectid": d.get("objectid", d["jobid"]),
                        "title": d.get("title", "Mock Doc"),
                    },
                }
            )
        for r in ch.reads:
            attachments.append(
                {
                    "type": "read",
                    "job": True,
                    "jobid": r["jobid"],
                    "mid": r.get("mid", "mid-read"),
                    "aid": r.get("aid", "aid-read"),
                    "jtoken": r.get("jtoken", "jtok-read"),
                    "enc": r.get("enc", "enc-read"),
                    "otherInfo": r.get("otherinfo", f"nodeId_{ch.chapter_id}-cpi_0"),
                    "isPassed": bool(r.get("passed")),
                    "property": {
                        "id": r.get("id", r["jobid"]),
                        "title": r.get("title", "Mock Read"),
                        "read": bool(r.get("passed")),
                    },
                }
            )
        return attachments

    # ------------------------------------------------------------------
    # HTTP Dispatch
    # ------------------------------------------------------------------

    @staticmethod
    def _parse_cookies(raw_cookie_header: str) -> dict[str, str]:
        if not raw_cookie_header:
            return {}
        jar = SimpleCookie()
        try:
            jar.load(raw_cookie_header)
        except Exception:
            return {}
        return {name: morsel.value for name, morsel in jar.items()}

    def _pop_fault(self, path: str) -> Any | None:
        with self._lock:
            for pattern, queue in self._faults:
                if pattern in path and queue:
                    return queue.popleft()
        return None

    def _dispatch(self, handler: BaseHTTPRequestHandler, method: str) -> None:
        parsed = urlsplit(handler.path)
        path = parsed.path or "/"
        query = parse_qs(parsed.query, keep_blank_values=True)

        content_length = int(handler.headers.get("Content-Length") or "0")
        body = handler.rfile.read(content_length) if content_length > 0 else b""
        headers = {k.lower(): v for k, v in handler.headers.items()}
        host = headers.get("x-chaoxing-origin-host") or headers.get("host") or ""
        cookies = self._parse_cookies(headers.get("cookie", ""))
        form: dict[str, list[str]] = {}
        if body and "application/x-www-form-urlencoded" in headers.get("content-type", "").lower():
            form = parse_qs(body.decode("utf-8", errors="replace"), keep_blank_values=True)

        with self._lock:
            self._seq += 1
            rec = RecordedRequest(
                seq=self._seq,
                method=method,
                host=host,
                path=path,
                query=query,
                headers=headers,
                cookies=cookies,
                form=form,
                body=body,
                status=0,
                timestamp=time.monotonic(),
            )
            self._requests.append(rec)

        # 1. Fault injection check (before normal routing)
        fault = self._pop_fault(path)
        if fault in ("reset", "drop"):
            # Abrupt TCP close without writing any HTTP status line.
            try:
                handler.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                handler.connection.close()
            except OSError:
                pass
            handler.close_connection = True
            return
        if isinstance(fault, int):
            self._send(handler, rec, fault, {"Content-Type": "text/plain; charset=utf-8"}, f"fault HTTP {fault}".encode())
            return
        if fault == "captcha":
            self._send(
                handler,
                rec,
                200,
                {"Content-Type": "text/html; charset=utf-8"},
                build_captcha_page_html().encode("utf-8"),
            )
            return
        if fault == "captcha_url_only":
            self._send(
                handler,
                rec,
                200,
                {"Content-Type": "text/plain; charset=utf-8"},
                b'<form action="/html/processVerify.ac"><img src="/processVerifyPng.ac" /></form>',
            )
            return

        # 2. Required cookie gate (for session-cookie preservation verification)
        with self._lock:
            req_cookies = dict(self._required_cookies)
            req_paths = self._required_cookie_paths
        if req_cookies and (not req_paths or any(p in path for p in req_paths)):
            for cname, cval in req_cookies.items():
                if cookies.get(cname) != cval:
                    self._send(
                        handler,
                        rec,
                        401,
                        {"Content-Type": "application/json; charset=utf-8"},
                        json.dumps({"status": False, "msg": f"missing cookie {cname}"}).encode("utf-8"),
                    )
                    return

        # 3. Custom handler overrides
        with self._lock:
            custom_list = list(self._custom_handlers)
        for pattern, fn in custom_list:
            if pattern in path:
                override = fn(rec)
                if override is not None:
                    status, resp_headers, payload = override
                    self._send(handler, rec, status, resp_headers, payload)
                    return

        # 4. Built-in Chaoxing route table
        status, resp_headers, payload, extra_cookies = self._route_builtin(rec)
        self._send(handler, rec, status, resp_headers, payload, set_cookies=extra_cookies)

    def _send(
        self,
        handler: BaseHTTPRequestHandler,
        rec: RecordedRequest,
        status: int,
        resp_headers: dict[str, str],
        payload: bytes,
        *,
        set_cookies: list[str] | None = None,
    ) -> None:
        rec.status = status
        try:
            handler.send_response(status)
            has_cl = False
            for k, v in resp_headers.items():
                if k.lower() == "content-length":
                    has_cl = True
                handler.send_header(k, v)
            for sc in set_cookies or ():
                handler.send_header("Set-Cookie", sc)
            if not has_cl:
                handler.send_header("Content-Length", str(len(payload)))
            handler.send_header("Connection", "close")
            handler.end_headers()
            if rec.method != "HEAD" and payload:
                handler.wfile.write(payload)
            handler.wfile.flush()
            handler.close_connection = True
        except (BrokenPipeError, ConnectionResetError, OSError):
            handler.close_connection = True

    def _route_builtin(
        self,
        rec: RecordedRequest,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        path = rec.path

        # --- Login ---
        if path == "/fanyalogin":
            with self._lock:
                cookies_to_set = list(self._login_set_cookies)
            return (
                200,
                {"Content-Type": "application/json; charset=utf-8"},
                json.dumps({"status": True, "msg": "ok"}).encode("utf-8"),
                cookies_to_set,
            )

        # --- Course list & folders ---
        if path == "/mooc2-ans/visit/courselistdata":
            with self._lock:
                courses = [c.as_dict() for c in self._courses.values()]
            return (
                200,
                {"Content-Type": "text/html; charset=utf-8"},
                build_course_list_html(courses).encode("utf-8"),
                [],
            )
        if path == "/mooc2-ans/visit/interaction":
            return (200, {"Content-Type": "text/html; charset=utf-8"}, b"<html><body><ul class='file-list'></ul></body></html>", [])

        # --- Chapter list (studentcourse) ---
        if path == "/mooc2-ans/mycourse/studentcourse":
            course_id = rec.param("courseid")
            with self._lock:
                course = self._courses.get(course_id)
                if course is None:
                    return (404, {"Content-Type": "text/plain"}, b"course not found", [])
                pts = []
                for ch in course.chapters:
                    locked = self._chapter_is_locked(ch)
                    done = self._chapter_is_completed(ch)
                    pts.append(
                        {
                            "id": ch.chapter_id,
                            "title": ch.title,
                            "jobCount": max(1, ch.total_job_count()),
                            "has_finished": done,
                            "need_unlock": bool(ch.need_unlock_flag and locked),
                        }
                    )
                progress = self._course_progress_counts(course)
                html = build_course_point_html(pts, job_progress=progress)
            return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])

        # --- Knowledge cards ---
        if path == "/mooc-ans/knowledge/cards":
            knowledge_id = rec.param("knowledgeid")
            num = int(rec.param("num", "0") or "0")
            with self._lock:
                entry = self._chapters_by_id.get(knowledge_id)
                if entry is None:
                    return (404, {"Content-Type": "text/plain"}, b"chapter not found", [])
                course, ch = entry
                if self._chapter_is_locked(ch):
                    html = build_cards_html([], not_open=True)
                    return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])
                if num > 0:
                    return (200, {"Content-Type": "text/html; charset=utf-8"}, b"<html><body></body></html>", [])
                attachments = self._build_chapter_attachments(ch)
                defaults = {
                    "ktoken": ch.ktoken,
                    "mtEnc": ch.mt_enc,
                    "reportTimeInterval": ch.report_time_interval,
                    "cpi": course.cpi,
                    "knowledgeid": ch.chapter_id,
                }
                html = build_cards_html(attachments, defaults, cardcount=1)
            return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])

        # --- Video status (/ananas/status/<objectid>) ---
        if path.startswith("/ananas/status/"):
            objectid = path.rsplit("/", 1)[-1]
            with self._lock:
                entry = self._videos_by_objectid.get(objectid)
                if entry is None:
                    return (404, {"Content-Type": "application/json"}, b'{"status":"failed"}', [])
                _, _, video = entry
                idx = video.status_calls
                video.status_calls += 1
                if video.status_sequence:
                    spec = video.status_sequence[min(idx, len(video.status_sequence) - 1)]
                    dtoken = str(spec.get("dtoken", video.dtoken))
                    duration = int(spec.get("duration", video.duration))
                    report_interval = int(spec.get("reportTimeInterval", video.report_time_interval))
                    payload_dict: dict[str, Any] = {
                        "status": "success",
                        "objectid": video.objectid,
                        "dtoken": dtoken,
                        "duration": duration,
                        "reportTimeInterval": report_interval,
                    }
                    if "playTime" in spec:
                        payload_dict["playTime"] = spec["playTime"]
                else:
                    dtoken = video.dtoken
                    duration = video.duration
                    payload_dict = {
                        "status": "success",
                        "objectid": video.objectid,
                        "dtoken": dtoken,
                        "duration": duration,
                        "reportTimeInterval": video.report_time_interval,
                    }
                video.active_dtoken = dtoken
                video.active_duration = duration
            return (
                200,
                {"Content-Type": "application/json; charset=utf-8"},
                json.dumps(payload_dict).encode("utf-8"),
                [],
            )

        # --- Video progress log (/mooc-ans/multimedia/log/a/<cpi>/<dtoken>) ---
        if path.startswith("/mooc-ans/multimedia/log/a/"):
            parts = path.strip("/").split("/")
            req_dtoken = parts[-1] if len(parts) >= 6 else ""
            objectid = rec.param("objectId")
            with self._lock:
                entry = self._videos_by_objectid.get(objectid)
                if entry is None:
                    return (404, {"Content-Type": "application/json"}, b'{"isPassed":false}', [])
                _, _, video = entry
                video.log_calls += 1

                if video.forbidden_on_logs > 0:
                    video.forbidden_on_logs -= 1
                    return (
                        403,
                        {"Content-Type": "application/json; charset=utf-8"},
                        json.dumps({"isPassed": False, "msg": "dtoken expired"}).encode("utf-8"),
                        [],
                    )

                if req_dtoken != video.active_dtoken:
                    return (
                        403,
                        {"Content-Type": "application/json; charset=utf-8"},
                        json.dumps({"isPassed": False, "msg": "stale dtoken"}).encode("utf-8"),
                        [],
                    )

                playing_time = int(rec.param("playingTime", "0") or "0")
                duration = int(rec.param("duration", "0") or "0")
                isdrag = rec.param("isdrag", "")
                clazz_id = rec.param("clazzId")
                job_id = rec.param("jobid")
                user_id = rec.param("userid")
                got_enc = rec.param("enc")

                expected_enc = compute_video_enc(clazz_id, job_id, objectid, playing_time, duration, user_id)
                if got_enc != expected_enc:
                    return (
                        403,
                        {"Content-Type": "application/json; charset=utf-8"},
                        json.dumps({"isPassed": False, "msg": "invalid enc"}).encode("utf-8"),
                        [],
                    )

                if isdrag not in {"0", "3", "4"}:
                    return (
                        400,
                        {"Content-Type": "application/json; charset=utf-8"},
                        json.dumps({"isPassed": False, "msg": "invalid isdrag"}).encode("utf-8"),
                        [],
                    )

                video.logs.append(
                    {
                        "dtoken": req_dtoken,
                        "isdrag": isdrag,
                        "playingTime": playing_time,
                        "duration": duration,
                        "enc": got_enc,
                        "rt": rec.param("rt"),
                        "dtype": rec.param("dtype"),
                    }
                )

                passed_now = False
                if isdrag == "4" and playing_time >= video.active_duration:
                    video.end_reported = True
                    if video.confirm_after_card_reads <= 0:
                        video.passed = True
                        passed_now = True
                elif video.passed:
                    passed_now = True

            return (
                200,
                {"Content-Type": "application/json; charset=utf-8"},
                json.dumps({"isPassed": passed_now}).encode("utf-8"),
                [],
            )

        # --- Document / Read / Empty Page ---
        if path == "/ananas/job/document":
            jobid = rec.param("jobid")
            with self._lock:
                for _, ch in self._chapters_by_id.values():
                    for d in ch.documents:
                        if d["jobid"] == jobid:
                            d["passed"] = True
            return (200, {"Content-Type": "application/json"}, b'{"status":true,"msg":"ok"}', [])

        if path == "/ananas/job/readv2":
            jobid = rec.param("jobid")
            with self._lock:
                for _, ch in self._chapters_by_id.values():
                    for r in ch.reads:
                        if r["jobid"] == jobid:
                            r["passed"] = True
            return (200, {"Content-Type": "application/json"}, b'{"status":true,"msg":"read ok"}', [])

        if path == "/mooc-ans/mycourse/studentstudyAjax":
            chapter_id = rec.param("chapterId")
            with self._lock:
                entry = self._chapters_by_id.get(chapter_id)
                if entry is not None:
                    _, ch = entry
                    if self._chapter_is_locked(ch):
                        return (
                            200,
                            {"Content-Type": "text/html; charset=utf-8"},
                            "<html><body>章节未开放</body></html>".encode("utf-8"),
                            [],
                        )
                    ch.empty_completed = True
            return (
                200,
                {"Content-Type": "text/html; charset=utf-8"},
                b'<html><body><input type="hidden" id="cardcount" value="1" /></body></html>',
                [],
            )

        # --- Work / Chapter Quiz entry (/mooc-ans/api/work & /mooc-ans/workHandle/handle) ---
        if path == "/mooc-ans/api/work":
            work_id = rec.param("workId") or rec.param("jobid")
            with self._lock:
                entry = self._works_by_id.get(work_id)
                if entry is None:
                    return (404, {"Content-Type": "text/plain"}, b"work not found", [])
                _, _, work = entry
                if work.redirect_to_handle:
                    qs = urlencode({k: v[0] for k, v in rec.query.items()})
                    loc = f"https://mooc1.chaoxing.com/mooc-ans/workHandle/handle?{qs}"
                    return (302, {"Location": loc, "Content-Type": "text/html"}, b"", [])
            return self._serve_work_page(rec, work_id)

        if path in ("/mooc-ans/workHandle/handle", "/mooc-ans/work/doHomeWorkNew", "/mooc-ans/mooc2/work/dowork"):
            work_id = rec.param("workId") or rec.param("jobid")
            return self._serve_work_page(rec, work_id)

        # --- Work submission (/mooc-ans/work/addStudentWorkNew) ---
        if path == "/mooc-ans/work/addStudentWorkNew":
            return self._handle_work_submit(rec)

        # --- Work records & detail & retest ---
        if path == "/mooc-ans/work/record-list":
            return self._handle_record_list(rec)

        if path == "/mooc-ans/work/record-detail":
            return self._handle_record_detail(rec)

        if path == "/mooc-ans/work/retest":
            return self._handle_retest(rec)

        # --- Captcha image/submit endpoints ---
        if path == "/processVerifyPng.ac":
            return (200, {"Content-Type": "image/png"}, b"\x89PNG\r\n\x1a\nmock", [])
        if path == "/html/processVerify.ac":
            return (200, {"Content-Type": "text/html; charset=utf-8"}, build_captcha_page_html().encode("utf-8"), [])

        return (404, {"Content-Type": "text/plain; charset=utf-8"}, f"unhandled path: {path}".encode("utf-8"), [])

    def _serve_work_page(
        self,
        rec: RecordedRequest,
        work_id: str,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        with self._lock:
            entry = self._works_by_id.get(work_id)
            if entry is None:
                return (404, {"Content-Type": "text/plain"}, b"work not found", [])
            course, ch, work = entry
            work.fetch_calls += 1

            if work.always_status is not None:
                code = int(work.always_status)
                return (code, {"Content-Type": "text/html; charset=utf-8"}, f"HTTP {code}".encode("utf-8"), [])

            if work.always_captcha or work.captcha_before_work > 0:
                if work.captcha_before_work > 0:
                    work.captcha_before_work -= 1
                return (
                    200,
                    {"Content-Type": "text/html; charset=utf-8"},
                    build_captcha_page_html().encode("utf-8"),
                    [],
                )

            html = build_work_page_html(
                course_id=course.course_id,
                clazz_id=course.clazz_id,
                work_id=work.work_id,
                work_answer_id=work.current_work_answer_id,
                questions=work.questions,
                enc=work.enc,
                knowledge_id=ch.chapter_id,
                job_id=work.jobid,
                cpi=course.cpi,
                font_b64=work.font_b64,
            )
        return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])

    def _handle_work_submit(
        self,
        rec: RecordedRequest,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        work_id = rec.form_value("workId") or rec.form_value("jobid")
        flat_form = {k: v[0] if v else "" for k, v in rec.form.items()}
        with self._lock:
            entry = self._works_by_id.get(work_id)
            if entry is None:
                return (
                    404,
                    {"Content-Type": "application/json"},
                    json.dumps({"status": False, "msg": "work not found"}).encode("utf-8"),
                    [],
                )
            _, _, work = entry
            work.submissions.append(flat_form)
            py_flag = flat_form.get("pyFlag", "")
            if py_flag == "1":
                return (
                    200,
                    {"Content-Type": "application/json; charset=utf-8"},
                    json.dumps({"status": True, "msg": "保存成功"}).encode("utf-8"),
                    [],
                )

            # Grade submitted answers against answer_key
            total_q = max(1, len(work.questions))
            right_count = 0
            detail_rows: list[dict[str, Any]] = []
            for q in work.questions:
                qid = str(q["id"])
                qtype = str(q.get("type") or "single")
                expected = work.answer_key.get(qid)
                if qtype == "completion":
                    blanks = max(1, int(q.get("blank_count", 1)))
                    submitted_parts = [flat_form.get(f"answerEditor{qid}{i}", "").strip() for i in range(1, blanks + 1)]
                    my_display = "；".join(submitted_parts)
                    if isinstance(expected, (list, tuple)):
                        is_right = [str(x).strip() for x in expected] == submitted_parts
                    else:
                        is_right = str(expected or "").strip() == flat_form.get(f"answer{qid}", "").strip()
                    status = "right" if is_right else "wrong"
                else:
                    submitted_raw = flat_form.get(f"answer{qid}", "")
                    my_display = submitted_raw
                    canon_sub = canonical_objective_answer(submitted_raw, qtype)
                    canon_exp = canonical_objective_answer(str(expected or ""), qtype)
                    if canon_sub == canon_exp:
                        status = "right"
                    elif qtype == "multiple" and canon_sub and set(canon_sub) < set(canon_exp):
                        status = "half"
                    else:
                        status = "wrong"
                if status == "right":
                    right_count += 1
                detail_rows.append({"id": qid, "status": status, "my_answer": my_display})

            score = round((right_count / total_q) * 100.0, 1)
            passed = score >= work.pass_score

            # Update existing placeholder record on first submit, or append new attempt record.
            if work.records and work.records[-1].get("status") == "未提交":
                attempt_no = int(work.records[-1]["times"])
                work.records[-1] = {
                    "times": attempt_no,
                    "score": score,
                    "status": "已完成",
                    "submit_time": f"2026-12-29 12:00:{attempt_no:02d}",
                }
            else:
                attempt_no = (int(work.records[-1]["times"]) + 1) if work.records else 1
                work.records.append(
                    {
                        "times": attempt_no,
                        "score": score,
                        "status": "已完成",
                        "submit_time": f"2026-12-29 12:00:{attempt_no:02d}",
                    }
                )
            work.detail_by_times[attempt_no] = detail_rows
            if passed:
                work.passed = True

        return (
            200,
            {"Content-Type": "application/json; charset=utf-8"},
            json.dumps({"status": True, "msg": "提交成功"}).encode("utf-8"),
            [],
        )

    def _handle_record_list(
        self,
        rec: RecordedRequest,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        work_id = rec.param("workId")
        with self._lock:
            entry = self._works_by_id.get(work_id)
            if entry is None:
                return (404, {"Content-Type": "text/plain"}, b"work not found", [])
            course, ch, work = entry
            can_redo = (not work.passed) and work.remaining_redos > 0
            retest_params = {
                "courseId": course.course_id,
                "classId": course.clazz_id,
                "workId": work.work_id,
                "workAnswerId": work.current_work_answer_id,
                "knowledgeid": ch.chapter_id,
                "jobid": work.jobid,
                "originJobId": work.jobid,
                "enc": work.enc,
                "cpi": course.cpi,
            }
            html = build_record_list_html(
                work.records,
                pass_score=work.pass_score,
                can_redo=can_redo,
                remaining_redos=work.remaining_redos,
                uses_retest=work.uses_retest,
                retest_params=retest_params,
            )
        return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])

    def _handle_record_detail(
        self,
        rec: RecordedRequest,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        work_id = rec.param("workId")
        times = int(rec.param("times", "1") or "1")
        with self._lock:
            entry = self._works_by_id.get(work_id)
            if entry is None:
                return (404, {"Content-Type": "text/plain"}, b"work not found", [])
            course, ch, work = entry
            rows = work.detail_by_times.get(times, [])
            rec_item = next((r for r in work.records if int(r["times"]) == times), None)
            score = float(rec_item["score"]) if (rec_item and rec_item.get("score") is not None) else 0.0
            passed = score >= work.pass_score
            can_redo = (not passed) and work.remaining_redos > 0
            retest_params = {
                "courseId": course.course_id,
                "classId": course.clazz_id,
                "workId": work.work_id,
                "workAnswerId": work.current_work_answer_id,
                "knowledgeid": ch.chapter_id,
                "jobid": work.jobid,
                "originJobId": work.jobid,
                "enc": work.enc,
                "cpi": course.cpi,
            }
            html = build_hidden_answer_detail_html(
                rows,
                score=score,
                passed=passed,
                can_redo=can_redo,
                remaining_redos=work.remaining_redos,
                uses_retest=work.uses_retest,
                retest_params=retest_params,
            )
        return (200, {"Content-Type": "text/html; charset=utf-8"}, html.encode("utf-8"), [])

    def _handle_retest(
        self,
        rec: RecordedRequest,
    ) -> tuple[int, dict[str, str], bytes, list[str]]:
        work_id = rec.param("workId")
        with self._lock:
            entry = self._works_by_id.get(work_id)
            if entry is None:
                return (
                    404,
                    {"Content-Type": "application/json"},
                    json.dumps({"status": False, "msg": "work not found"}).encode("utf-8"),
                    [],
                )
            course, ch, work = entry
            if work.remaining_redos <= 0:
                return (
                    200,
                    {"Content-Type": "application/json"},
                    json.dumps({"status": False, "msg": "重做次数已用完"}).encode("utf-8"),
                    [],
                )
            work.remaining_redos -= 1
            next_attempt = len(work.records) + 1
            work.current_work_answer_id = f"{work.work_answer_id}-redo-{next_attempt}"
            work.records.append(
                {
                    "times": next_attempt,
                    "score": 0.0,
                    "status": "未提交",
                    "submit_time": "",
                }
            )
            redo_qs = urlencode(
                {
                    "courseId": course.course_id,
                    "clazzId": course.clazz_id,
                    "workId": work.work_id,
                    "workAnswerId": work.current_work_answer_id,
                    "knowledgeid": ch.chapter_id,
                    "jobid": work.jobid,
                    "enc": work.enc,
                    "cpi": course.cpi,
                }
            )
            target_url = f"https://mooc1.chaoxing.com/mooc-ans/workHandle/handle?{redo_qs}"
        return (
            200,
            {"Content-Type": "application/json; charset=utf-8"},
            json.dumps({"status": True, "url": target_url}).encode("utf-8"),
            [],
        )
