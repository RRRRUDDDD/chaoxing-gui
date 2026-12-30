"""Read-only work-result inspection; never retries or changes a submission."""

import math
import re

from bs4 import BeautifulSoup

from api.captcha import is_captcha_response
from api.logger import logger
from api.session import HTTP_TIMEOUT
from api.url_policy import UrlMessages, canonical_https_url

_MOOC_BASE = 'https://mooc1.chaoxing.com'
_MOOC_HOST_RE = re.compile(r'mooc\d+(?:-\d+|-ans)?\.chaoxing\.com')
_WORK_PAGE_PATH_RE = re.compile(
    r'/(?:mooc-ans/|mooc2-ans/)?(?:'
    r'api/work'
    r'|workHandle/handle'
    r'|(?:mooc2/)?work/(?:doHomeWorkNew|dowork|redo|retest|view|selectWorkQuestionYiPiYue|handle|record-list|record-detail)'
    r')'
)
_WORK_URL_MESSAGES = UrlMessages(
    invalid='测验链接格式无效',
    untrusted='拒绝非受信任的超星测验地址',
    path='拒绝非受信任的超星测验路径',
)


def canonical_work_url(value: str, *, base: str = _MOOC_BASE) -> str:
    """Validate a Chaoxing work/quiz/redo URL via api/url_policy and force HTTPS."""
    if not isinstance(value, str):
        raise ValueError(_WORK_URL_MESSAGES.invalid)
    cleaned = value.strip()
    if not cleaned:
        raise ValueError(_WORK_URL_MESSAGES.invalid)

    def _allowed(host: str, parts) -> bool:
        return bool(re.fullmatch(r'[a-z0-9.-]+', host) and _MOOC_HOST_RE.fullmatch(host))

    return canonical_https_url(
        cleaned,
        messages=_WORK_URL_MESSAGES,
        allowed=_allowed,
        base=base,
        path=lambda p: bool(_WORK_PAGE_PATH_RE.fullmatch(p)),
    )

WORK_SUBMITTED_MARKS = (
    '待批阅',
    '已批阅',
    '已提交',
    '已完成',
    '本次成绩',
    '最终成绩',
    '查看作答记录',
)
WORK_CLOSED_MARKS = (
    '已截止',
    '已过期',
    '截止时间已过',
    '作答时间已结束',
    '不在作答时间',
    '未开始',
    '未到开始时间',
    '不允许作答',
    '已关闭',
)
_GRADED_MARK_RE = re.compile(r'class="[^"]*(?:myAnswerBx|marking_(?:dui|cuo|bandui))')
_FILLABLE_ANSWER_INPUT_RE = re.compile(r'name="answer\d+"')


def is_captcha_page(url: str, html: str) -> bool:
    """Detect Chaoxing's anti-spider image verification page by URL or body markers."""
    url_low = str(url or '').lower()
    html_low = str(html or '').lower()
    return (
        'antispidershowverify' in url_low
        or 'processverify.ac' in html_low
        or 'processverifypng.ac' in html_low
    )


def is_graded_work_page(url: str, html: str) -> bool:
    """Detect Chaoxing's marked/graded (已批阅) work view without fillable inputs."""
    if 'selectWorkQuestionYiPiYue' in str(url or ''):
        return True
    text = str(html or '')
    return bool(_GRADED_MARK_RE.search(text) and not _FILLABLE_ANSWER_INPUT_RE.search(text))


def classify_empty_work_page(status: int, text: str) -> str:
    """Classify a work page with no decoded questions: 'submitted', 'closed', 'empty', or ''."""
    if status != 200:
        return ''
    body = str(text or '')
    if any(mark in body for mark in WORK_SUBMITTED_MARKS):
        return 'submitted'
    if any(mark in body for mark in WORK_CLOSED_MARKS):
        return 'closed'
    return 'empty'


def refusal_kind(msg: str) -> str:
    """Classify a work/quiz submission refusal message into a fixed category.

    Returns one of: 'login', 'busy', 'closed', 'submitted', 'verify', 'access', 'param', 'other'.
    """
    text = str(msg or '')

    def _has(marks):
        return any(m in text for m in marks)

    no_attempts = _has(('没有作答机会', '没有答题机会')) or (
        _has(('作答次数', '答题次数', '提交次数', '重做次数'))
        and _has(('用完', '用尽', '超过', '超出', '上限', '已达'))
    )
    work_context = _has(('作业', '测验', '检测', '考试', '作答', '答题', '提交时间'))
    closed = any(
        mark in text and (mark not in ('已过期', '已关闭', '已结束') or work_context)
        for mark in (*WORK_CLOSED_MARKS, '已结束')
    )

    if _has(('登录', '登陆')):
        return 'login'
    if _has(('频繁', '过快', '太快', '稍后')):
        return 'busy'
    if closed or no_attempts:
        return 'closed'
    if _has(('已提交', '已经提交', '重复提交', '已批阅')):
        return 'submitted'
    if _has(('人脸', '验证')):
        return 'verify'
    if _has(('权限', '不在班级', '没有加入')):
        return 'access'
    if _has(('参数', '无效', '非法')):
        return 'param'
    return 'other'


def status_kind(status: int) -> str:
    """Normalize a non-200 HTTP status into a fixed category name."""
    if status == 401:
        return 'http401'
    if status == 403:
        return 'http403'
    if status == 404:
        return 'http404'
    if status == 429:
        return 'http429'
    if 500 <= status <= 599:
        return 'http5xx'
    return 'http_other'


_RECORDS = 'https://mooc1.chaoxing.com/mooc-ans/work/record-list'
_DETAIL = 'https://mooc1.chaoxing.com/mooc-ans/work/record-detail'
# 平台在打开作业页时就以 0 分占位创建作答记录，提交后原地更新同一条记录的成绩
# （2026-10-04 实测：22:22:09.687 提交成功，22:22:10 该记录即为 100 分，序号不变）。
# 因此判定本次提交不能只看新增序号，还要比对已有记录的分数变化。
_RECHECK_ATTEMPTS = 3
_RECHECK_INTERVALS = (4.0, 8.0)
_SUBJECTIVE_RECHECK_ATTEMPTS = 3
_SUBJECTIVE_RECHECK_INTERVALS = (3.0, 5.0)

_ROW_CONTAINER_STOP_TAGS = frozenset({'ul', 'ol', 'table', 'tbody', 'thead', 'body', 'html', '[document]'})
_PENDING_GRADE_RE = re.compile(
    r'待批阅|待批改|待评阅|待评分|待(?:教师|老师)(?:批阅|批改|评阅|评分)'
    r'|等待(?:教师|老师)?(?:批阅|批改|评阅|评分)|批阅中|批改中|评阅中|评分中|人工批阅'
)
_UNSUBMITTED_RE = re.compile(r'未提交|未作答|未交卷|待提交|待作答|进行中|答题中|已保存|草稿')
_COMPLETED_RE = re.compile(r'已完成|已批阅|已批改|已评阅|已评分')
_SUBMITTED_RE = re.compile(r'已提交|已交卷|提交成功')
_ATTR_PENDING_GRADE_RE = re.compile(
    r'(?:^|[\s,;|:/])(?:pending[_-]?grade|pending|wait[_-]?mark|waiting[_-]?grade'
    r'|to[_-]?(?:be[_-]?)?mark(?:ed)?|ungraded|unmarked|marking|grading)(?:$|[\s,;|:/])',
    re.I,
)
_ATTR_UNSUBMITTED_RE = re.compile(
    r'(?:^|[\s,;|:/])(?:unsubmitted|not[_-]?submitted|draft|doing|in[_-]?progress|answering)(?:$|[\s,;|:/])',
    re.I,
)
_ATTR_COMPLETED_RE = re.compile(
    r'(?:^|[\s,;|:/])(?:completed|graded|marked|finished|done|checked)(?:$|[\s,;|:/])',
    re.I,
)
_ATTR_SUBMITTED_RE = re.compile(
    r'(?:^|[\s,;|:/])(?:submitted|committed)(?:$|[\s,;|:/])',
    re.I,
)
_STATUS_ATTRS = ('data-status', 'data-state', 'data-work-status', 'data-record-status', 'data-mark-status')
_HINT_ATTRS = ('title', 'aria-label', 'alt')
_TIME_ATTRS = ('data-submit-time', 'data-submittime', 'data-commit-time', 'data-update-time', 'data-time', 'datetime')
_RECORD_TIME_RE = re.compile(
    r'(?<!\d)(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}[\sT]+\d{1,2}:\d{2}(?::\d{2})?'
    r'|\d{1,2}[-/.]\d{1,2}[\sT]+\d{1,2}:\d{2}(?::\d{2})?'
    r'|(?:\d{4}年)?\d{1,2}月\d{1,2}日\s*\d{1,2}:\d{2}(?::\d{2})?)(?!\d)'
)
_EPOCH_TIME_RE = re.compile(r'^\d{10}(?:\d{3})?$')


def _classify_record_status(texts, *, allow_attr_tokens=False):
    """按优先级从候选状态文本中归类单条作答记录状态。"""
    matched = set()
    for text in texts:
        if not text:
            continue
        if _PENDING_GRADE_RE.search(text) or (allow_attr_tokens and _ATTR_PENDING_GRADE_RE.search(text)):
            matched.add('pending_grade')
        if _UNSUBMITTED_RE.search(text) or (allow_attr_tokens and _ATTR_UNSUBMITTED_RE.search(text)):
            matched.add('unsubmitted')
        if _COMPLETED_RE.search(text) or (allow_attr_tokens and _ATTR_COMPLETED_RE.search(text)):
            matched.add('completed')
        if _SUBMITTED_RE.search(text) or (allow_attr_tokens and _ATTR_SUBMITTED_RE.search(text)):
            matched.add('submitted')
    for status in ('pending_grade', 'unsubmitted', 'completed', 'submitted'):
        if status in matched:
            return status
    return None


def _iter_attr_values(nodes, attr_names):
    for node in nodes:
        for attr in attr_names:
            raw = node.get(attr)
            if raw:
                val = str(raw).strip()
                if val:
                    yield val


def _extract_record_status(row_container, score_node=None):
    """提取单条作答记录的状态标签（pending_grade / unsubmitted / completed / submitted / None）。"""
    status_nodes = []
    if row_container is not None:
        status_nodes.extend(
            row_container.select('.viewStatus, .recordStatus, .workStatus, .status, .state, .viewState, .recordState, .viewScore')
        )
    if score_node is not None and score_node not in status_nodes:
        status_nodes.append(score_node)

    fallback = None

    def _resolve(candidate):
        nonlocal fallback
        if not candidate:
            return None
        if candidate in ('pending_grade', 'completed'):
            return candidate
        if candidate == 'unsubmitted':
            return None if fallback == 'submitted' else 'unsubmitted'
        if fallback is None:
            fallback = candidate
        return None

    # 1. 优先识别显式状态/成绩节点的文本、提示属性与结构化状态属性
    dedicated_texts = [t for node in status_nodes if (t := node.get_text(' ', strip=True))]
    dedicated_texts.extend(_iter_attr_values(status_nodes, _HINT_ATTRS))
    resolved = _resolve(_classify_record_status(dedicated_texts))
    if resolved:
        return resolved
    dedicated_attrs = list(_iter_attr_values(status_nodes, _STATUS_ATTRS))
    resolved = _resolve(_classify_record_status(dedicated_attrs, allow_attr_tokens=True))
    if resolved:
        return resolved

    if row_container is None:
        return fallback

    # 2. 检查行容器及子节点上的隐藏状态表单项与 data-status / title 等属性
    row_nodes = [row_container, *row_container.find_all(True)]
    attr_candidates = list(_iter_attr_values(row_nodes, _STATUS_ATTRS))
    for inp in row_container.find_all('input'):
        key = f"{inp.get('name') or ''} {inp.get('id') or ''}".lower()
        if 'status' in key or 'state' in key:
            val = str(inp.get('value') or '').strip()
            if val:
                attr_candidates.append(val)
    resolved = _resolve(_classify_record_status(attr_candidates, allow_attr_tokens=True))
    if resolved:
        return resolved

    hint_candidates = list(_iter_attr_values(row_nodes, _HINT_ATTRS))
    resolved = _resolve(_classify_record_status(hint_candidates))
    if resolved:
        return resolved

    # 3. 回退到行容器完整行内文本
    full = row_container.get_text(' ', strip=True)
    if full:
        resolved = _resolve(_classify_record_status([full]))
        if resolved:
            return resolved
    return fallback


def _match_time_value(raw, *, allow_epoch=False):
    text = str(raw or '').strip()
    if not text:
        return None
    match = _RECORD_TIME_RE.search(text)
    if match:
        return match.group(0)
    if allow_epoch and _EPOCH_TIME_RE.fullmatch(text):
        return text
    return None


def _extract_record_submit_time(row_container):
    """提取单条作答记录中的提交时间字符串（若存在）。"""
    if row_container is None:
        return None
    time_nodes = row_container.select('.viewTime, .submitTime, .submit-time, .commitTime, .updateTime, .recordTime, .time, time')
    for node in time_nodes:
        found = _match_time_value(node.get_text(' ', strip=True))
        if found:
            return found
        for val in _iter_attr_values((node,), _TIME_ATTRS):
            found = _match_time_value(val, allow_epoch=True)
            if found:
                return found
        for val in _iter_attr_values((node,), _HINT_ATTRS):
            found = _match_time_value(val)
            if found:
                return found

    row_nodes = [row_container, *row_container.find_all(True)]
    for val in _iter_attr_values(row_nodes, _TIME_ATTRS):
        found = _match_time_value(val, allow_epoch=True)
        if found:
            return found
    for inp in row_container.find_all('input'):
        key = f"{inp.get('name') or ''} {inp.get('id') or ''}".lower()
        if 'time' in key:
            found = _match_time_value(inp.get('value'), allow_epoch=True)
            if found:
                return found
    for val in _iter_attr_values(row_nodes, _HINT_ATTRS):
        found = _match_time_value(val)
        if found:
            return found

    return _match_time_value(row_container.get_text(' ', strip=True))


def _records_meta_snapshot(records_meta):
    """构建仅包含结构化安全字段的作答记录快照，用于 DEBUG 诊断日志。"""
    if not records_meta:
        return {}
    return {
        times: {
            'score': meta.get('score'),
            'status': meta.get('status'),
            'submit_time': meta.get('submit_time'),
        }
        for times, meta in sorted(records_meta.items())
    }


def parse_records_meta(text):
    """解析作答记录列表，返回 {times: {'score': float|None, 'status': str|None, 'submit_time': str|None}}。"""
    soup = BeautifulSoup(text, 'html.parser')
    records = {}
    for number in soup.select('.viewNum'):
        match = re.fullmatch(r'第\s*(\d+)\s*次', number.get_text(strip=True))
        if not match:
            raise ValueError('作答序号无法解析')
        container = number.parent
        row_container = None
        score_node = None
        while container is not None:
            if len(container.select('.viewNum')) != 1:
                break
            if getattr(container, 'name', None) not in _ROW_CONTAINER_STOP_TAGS:
                row_container = container
            candidates = container.select('.viewScore')
            if candidates:
                if len(candidates) != 1:
                    raise ValueError('作答成绩不唯一')
                score_node = candidates[0]
                break
            if getattr(container, 'name', None) in ('li', 'tr'):
                break
            container = container.parent
        score = None
        if score_node is not None:
            value = re.fullmatch(r'(\d+(?:\.\d+)?)\s*分', score_node.get_text(strip=True))
            if value:
                parsed = float(value[1])
                score = parsed if math.isfinite(parsed) else None
        times = int(match[1])
        if times in records:
            raise ValueError('重复的作答记录')
        records[times] = {
            'score': score,
            'status': _extract_record_status(row_container, score_node),
            'submit_time': _extract_record_submit_time(row_container),
        }
    if not records and not re.search(r'暂无(?:作答|答题|提交)?记录|没有作答记录', soup.get_text()):
        raise ValueError('未能确认作答记录列表')
    return records


def parse_records(text):
    return {times: entry['score'] for times, entry in parse_records_meta(text).items()}


def _extract_question_grade_status(node) -> str:
    """Detect Chaoxing per-question grading mark: 'right' | 'wrong' | 'half' | 'unknown'."""
    box = node.select_one('.newAnswerBx, .mark_answer, .Py_answer') or node
    if box.select_one('.marking_bandui, .bandui, .ans-half'):
        return 'half'
    if box.select_one('.marking_dui, .ans-right, .icon-right, span.ri, i.ri'):
        return 'right'
    if box.select_one('.marking_cuo, .ans-wrong, .icon-wrong, span.wr, i.wr'):
        return 'wrong'
    # Check element classes/attributes inside grading box
    for el in box.find_all(['span', 'i', 'em', 'img', 'div']):
        classes = ' '.join(el.get('class') or ()).lower()
        if 'marking_bandui' in classes or 'bandui' in classes:
            return 'half'
        if 'marking_dui' in classes:
            return 'right'
        if 'marking_cuo' in classes:
            return 'wrong'
        hint = (str(el.get('title') or '') + ' ' + str(el.get('alt') or '')).strip()
        if hint:
            if '半对' in hint:
                return 'half'
            if '正确' in hint or hint == '对':
                return 'right'
            if '错误' in hint or hint == '错':
                return 'wrong'
    return 'unknown'


def _normalize_grade_text(value: str) -> str:
    return re.sub(r'\s+', '', str(value or '')).strip().upper()


def parse_detail(text):
    soup = BeautifulSoup(text, 'html.parser')
    rows = []
    for node in soup.select('.TiMu.singleQuesId'):
        answers = []
        for label in ('我的答案', '正确答案'):
            element = next((span for span in node.find_all('span')
                            if re.fullmatch(label + r'\s*[:：]', span.get_text(strip=True))), None)
            answer = element.find_next_sibling(['div', 'span']) if element is not None else None
            answers.append(answer.get_text(' ', strip=True) if answer is not None else None)

        my_answer = answers[0]
        correct_answer = answers[1]
        if my_answer is None:
            fallback = node.select_one('.newAnswerBx .answerCon')
            if fallback is not None:
                raw_text = fallback.get_text(' ', strip=True)
                my_answer = re.sub(r'^我的答案\s*[:：]\s*', '', raw_text).strip() or None

        status = _extract_question_grade_status(node)
        has_both_answers = all(a is not None for a in answers)
        same_text = answers[0] == answers[1] if has_both_answers else None
        if status == 'unknown' and has_both_answers:
            status = 'right' if _normalize_grade_text(answers[0]) == _normalize_grade_text(answers[1]) else 'wrong'
        parse_ok = (my_answer is not None) and (correct_answer is not None or status in ('right', 'wrong', 'half'))
        correct_flag = True if status == 'right' else (False if status in ('wrong', 'half') else None)

        # Equality of displayed strings is informative, not a grading oracle.
        rows.append({
            'id': node.get('data', ''),
            'parse_ok': parse_ok,
            'same_text': same_text,
            'status': status,
            'correct': correct_flag,
            'my_answer': my_answer,
            'correct_answer': correct_answer,
        })
    return rows


_REDO_TEXT_RE = re.compile(r'重做|重新作答|再做一次|重新测验')
_REMAINING_REDO_RE = re.compile(r'(?:剩余(?:重做|作答)?(?:次数)?|还剩(?:重做|作答)?(?:次数)?|还可(?:重做|作答)|可重做)\s*[:：]?\s*(\d+)\s*次?')
_PASS_SCORE_RE = re.compile(r'及格(?:分|线|标准)\s*[:：]?\s*(\d+(?:\.\d+)?)')
_FULL_SCORE_RE = re.compile(r'(?:满分|总分)\s*[:：]?\s*(\d+(?:\.\d+)?)')
_ONCLICK_URL_RE = re.compile(
    r"""['"]((?:https?://[^'"]+|//[^'"]+|/(?:mooc-ans/|mooc2-ans/|mooc2/|work/)[^'"]+))['"]"""
)
_RETEST_PARAM_KEYS = (
    'courseId',
    'classId',
    'workId',
    'workAnswerId',
    'knowledgeid',
    'jobid',
    'originJobId',
    'enc',
    'cpi',
)
_RETEST_PARAM_ALIASES = {
    'courseId': ('courseId', 'courseid'),
    'classId': ('classId', 'clazzId', 'classid', 'clazzid'),
    'workId': ('workId', 'workid', 'workRelationId'),
    'workAnswerId': ('workAnswerId', 'workanswerid', 'answerId'),
    'knowledgeid': ('knowledgeid', 'knowledgeId'),
    'jobid': ('jobid', 'jobId'),
    'originJobId': ('originJobId', 'originjobid'),
    'enc': ('enc',),
    'cpi': ('cpi',),
}
_RETEST_SCRIPT_RES = {
    alias: re.compile(rf"""\b(?:var|let|const)\s+{re.escape(alias)}\s*=\s*(?:['"]([^'"]*)['"]|(\d+))""")
    for aliases in _RETEST_PARAM_ALIASES.values()
    for alias in aliases
}


def _extract_retest_params(soup: BeautifulSoup) -> dict[str, str]:
    """从批改页隐藏表单项或 <script> 变量中提取 /mooc-ans/work/retest 所需参数。"""
    input_values: dict[str, str] = {}
    for inp in soup.find_all('input'):
        raw_val = str(inp.get('value') or '').strip()
        if not raw_val:
            continue
        for attr in ('name', 'id'):
            key = str(inp.get(attr) or '').strip()
            if key and key not in input_values:
                input_values[key] = raw_val

    script_text = '\n'.join(
        script.string or script.get_text() or ''
        for script in soup.find_all('script')
    )

    extracted: dict[str, str] = {}
    for canonical, aliases in _RETEST_PARAM_ALIASES.items():
        value = ''
        for alias in aliases:
            if alias in input_values:
                value = input_values[alias]
                break
        if not value and script_text:
            for alias in aliases:
                match = _RETEST_SCRIPT_RES[alias].search(script_text)
                if match:
                    candidate = (match.group(1) if match.group(1) is not None else match.group(2) or '').strip()
                    if candidate:
                        value = candidate
                        break
        if value:
            extracted[canonical] = value
    return extracted


def parse_detail_meta(text, *, score=None):
    """Parse pass/fail verdict and redo eligibility/remaining attempts from a work result page."""
    soup = BeautifulSoup(text or '', 'html.parser')
    full_text = soup.get_text(' ', strip=True)

    # 1. Pass / fail detection
    passed = None
    status_nodes = soup.select('.testTit_status, .mark_title, .status, .resultStatus')
    status_text = ' '.join(node.get_text(' ', strip=True) for node in status_nodes)
    check_text = status_text or full_text

    if re.search(r'未达到及格线|未及格|不及格|未通过', check_text) or re.search(r'未达到及格线|未及格|不及格|未通过', full_text):
        passed = False
    elif re.search(r'已通过|已及格|达到及格线|(?<![未不])及格', check_text):
        passed = True
    elif score is not None:
        pass_match = _PASS_SCORE_RE.search(full_text)
        if pass_match:
            passed = float(score) >= float(pass_match.group(1))
        else:
            full_match = _FULL_SCORE_RE.search(full_text)
            threshold = float(full_match.group(1)) * 0.6 if full_match else 60.0
            passed = float(score) >= threshold

    # 2. Remaining redo attempts
    remaining_redos = None
    rem_match = _REMAINING_REDO_RE.search(full_text)
    if rem_match:
        remaining_redos = int(rem_match.group(1))

    # 3. Redo entry button/link detection
    redo_button = None
    redo_url = None
    uses_retest = False
    for el in soup.find_all(['a', 'button']):
        classes = ' '.join(el.get('class') or ()).lower()
        if el.has_attr('disabled') or 'disabled' in classes:
            continue
        onclick = str(el.get('onclick') or '')
        onclick_lower = onclick.lower()
        href = str(el.get('href') or '').strip()
        label = el.get_text(' ', strip=True)
        is_redo = (
            'reediter' in onclick_lower
            or 'redotest' in onclick_lower
            or 'redo' in onclick_lower
            or 'rework' in onclick_lower
            or 'reedit' in classes
            or 'redobtn' in classes
            or bool(_REDO_TEXT_RE.search(label))
        )
        if is_redo:
            raw_redo_url = None
            if href and not href.startswith('#') and not href.lower().startswith('javascript:'):
                raw_redo_url = href
            else:
                url_match = _ONCLICK_URL_RE.search(onclick)
                if url_match:
                    raw_redo_url = url_match.group(1)
            if raw_redo_url:
                try:
                    redo_url = canonical_work_url(raw_redo_url, base=_MOOC_BASE)
                    redo_button = el
                except ValueError as exc:
                    logger.warning('忽略非受信任的测验重做链接: {}', exc)
                    redo_url = None
                    if 'redotest' in onclick_lower:
                        uses_retest = True
                        redo_button = el
            else:
                redo_button = el
                if 'redotest' in onclick_lower:
                    uses_retest = True
            break

    retest_params = _extract_retest_params(soup)

    if remaining_redos is not None:
        can_redo = remaining_redos > 0
    else:
        can_redo = redo_button is not None

    return {
        'passed': passed,
        'can_redo': can_redo,
        'remaining_redos': remaining_redos,
        'redo_url': redo_url,
        'uses_retest': uses_retest,
        'retest_params': retest_params,
    }


class WorkResultReader:
    def __init__(self, session, course, form, *, cancelled, wait, rate_limit, has_subjective=False):
        self.session = session
        self.cancelled = cancelled
        self.wait = wait
        self.rate_limit = rate_limit
        self.has_subjective = bool(has_subjective)
        self.params = {
            'courseId': str(course.get('courseId', '')), 'classId': str(course.get('clazzId', '')),
            'cpi': str(course.get('cpi', '')), 'workId': str(form.get('workId') or form.get('workRelationId') or ''),
            'workAnswerId': str(form.get('workAnswerId') or ''), 'api': '1', 'mooc2': '1', 'ut': 's',
        }
        self._retest_fallback = {
            key: val
            for key, val in {
                'courseId': self.params['courseId'],
                'classId': self.params['classId'],
                'cpi': self.params['cpi'],
                'workId': self.params['workId'],
                'workAnswerId': self.params['workAnswerId'],
                'knowledgeid': str(form.get('knowledgeid') or form.get('knowledgeId') or ''),
                'jobid': str(form.get('jobid') or ''),
                'originJobId': str(form.get('originJobId') or ''),
                'enc': str(form.get('enc') or ''),
            }.items()
            if val
        }
        self.baseline = None
        self.baseline_meta = None

    def _read(self, url, **extra):
        if self.cancelled():
            raise InterruptedError('已停止成绩回查')
        self.rate_limit()
        if self.cancelled():
            raise InterruptedError('已停止成绩回查')
        response = self.session.get(url, params={**self.params, **extra}, timeout=HTTP_TIMEOUT,
                                    allow_redirects=False)
        try:
            if response.status_code != 200 or is_captcha_response(response):
                raise ValueError('成绩页面不可用或需要验证')
            if self.cancelled():
                raise InterruptedError('已停止成绩回查')
            return response.text
        finally:
            response.close()

    def capture_baseline(self):
        if not all(self.params[key] for key in ('courseId', 'classId', 'workId', 'workAnswerId')):
            return
        try:
            self.baseline_meta = parse_records_meta(self._read(_RECORDS))
            self.baseline = {times: entry['score'] for times, entry in self.baseline_meta.items()}
            logger.debug('提交前作答记录基线：{}', dict(sorted(self.baseline.items())))
        except Exception as exc:
            logger.debug('提交前作答记录不可用: {}: {}', type(exc).__name__, exc)

    def check(self):
        result = {
            'submitted': True, 'result_status': 'unknown', 'score': None,
            'unknown': None, 'reason': '无法确认本次提交对应的作答记录',
            'questions': [], 'has_question_feedback': False,
            'passed': None, 'can_redo': False, 'remaining_redos': None, 'redo_url': None,
            'uses_retest': False, 'retest_params': {},
        }
        if self.cancelled():
            return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
        if self.baseline is None:
            return result
        baseline_meta = (
            self.baseline_meta
            if self.baseline_meta is not None
            else {t: {'score': s, 'status': None, 'submit_time': None} for t, s in self.baseline.items()}
        )
        max_attempts = _SUBJECTIVE_RECHECK_ATTEMPTS if self.has_subjective else _RECHECK_ATTEMPTS
        intervals = _SUBJECTIVE_RECHECK_INTERVALS if self.has_subjective else _RECHECK_INTERVALS
        saw_matched_record = False
        last_records_meta = None
        for attempt in range(max_attempts):
            try:
                records_html = self._read(_RECORDS)
                records_meta = parse_records_meta(records_html)
                records = {times: entry['score'] for times, entry in records_meta.items()}
                last_records_meta = records_meta
            except InterruptedError:
                return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
            except Exception as exc:
                result['reason'] = '成绩回查失败: ' + type(exc).__name__
                break
            new = set(records) - set(self.baseline)
            updated = {times for times, score in records.items()
                       if times in self.baseline and self.baseline[times] != score}
            meta_updated = {
                times for times, meta in records_meta.items()
                if times in baseline_meta
                and times not in updated
                and (
                    (meta['status'] is not None and meta['status'] != baseline_meta[times]['status'])
                    or (meta['submit_time'] is not None and meta['submit_time'] != baseline_meta[times]['submit_time'])
                )
            }
            changed = new | updated | meta_updated
            logger.debug('成绩回查第{}/{}次：平台共{}条记录，新增{}，更新{}，状态/时间变化{}，对应成绩{}',
                         attempt + 1, max_attempts, len(records), sorted(new),
                         sorted(updated), sorted(meta_updated), [records[times] for times in sorted(changed)])
            # More than one changed record could be a concurrent submission elsewhere.
            if len(changed) > 1:
                result['reason'] = '发现{}条与本次提交相关的作答记录，无法确认对应关系'.format(
                    len(changed))
                break
            if changed:
                times = next(iter(changed))
                score = records[times]
                meta = records_meta[times]
                is_pending_status = meta['status'] == 'pending_grade'
                if is_pending_status and (score is None or times in meta_updated or (self.has_subjective and score == 0)):
                    result.update(
                        result_status='pending_grade',
                        score=score,
                        reason='已提交，等待教师批阅',
                    )
                    return result
                if score is not None and (times in new or times in updated or meta['status'] == 'completed'):
                    result.update(result_status='confirmed', score=score,
                                  reason='已读取本次提交后新增记录的成绩' if new
                                  else '已读取本次提交更新的作答记录成绩')
                    list_meta = parse_detail_meta(records_html, score=score)
                    result['passed'] = list_meta['passed']
                    result['can_redo'] = list_meta['can_redo']
                    result['remaining_redos'] = list_meta['remaining_redos']
                    result['redo_url'] = list_meta['redo_url']
                    result['uses_retest'] = bool(list_meta.get('uses_retest'))
                    if list_meta.get('retest_params') or list_meta.get('uses_retest'):
                        result['retest_params'] = {
                            **self._retest_fallback,
                            **(list_meta.get('retest_params') or {}),
                        }
                    try:
                        detail_html = self._read(_DETAIL, times=str(times), isdisplaytable='0',
                                                 firstHeader='2', isWork='false', workSystem='0', archive='false')
                        rows = parse_detail(detail_html)
                        result['unknown'] = sum(not row['parse_ok'] for row in rows) if rows else None
                        result['questions'] = rows
                        result['has_question_feedback'] = any(
                            row['status'] in ('right', 'wrong', 'half') for row in rows
                        )
                        detail_meta = parse_detail_meta(detail_html, score=score)
                        if detail_meta['passed'] is not None:
                            result['passed'] = detail_meta['passed']
                        if detail_meta['remaining_redos'] is not None:
                            result['remaining_redos'] = detail_meta['remaining_redos']
                            result['can_redo'] = detail_meta['can_redo']
                        elif detail_meta['can_redo']:
                            result['can_redo'] = True
                        if detail_meta['redo_url']:
                            result['redo_url'] = detail_meta['redo_url']
                        if detail_meta.get('uses_retest'):
                            result['uses_retest'] = True
                        if detail_meta.get('retest_params') or detail_meta.get('uses_retest'):
                            merged_retest = dict(self._retest_fallback)
                            merged_retest.update(list_meta.get('retest_params') or {})
                            merged_retest.update(detail_meta.get('retest_params') or {})
                            result['retest_params'] = merged_retest
                    except InterruptedError:
                        return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
                    except Exception:
                        result['reason'] += '；逐题详情未能确认'
                    return result
                if times in meta_updated and score is None:
                    result.update(
                        result_status='pending_grade',
                        score=None,
                        reason='已提交，等待教师批阅',
                    )
                    return result
                saw_matched_record = True
            if attempt < max_attempts - 1 and self.wait(intervals[attempt]):
                return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
        if self.has_subjective and last_records_meta is not None:
            latest_meta = last_records_meta[max(last_records_meta)] if last_records_meta else None
            if saw_matched_record or (latest_meta is not None and latest_meta['score'] is None):
                result.update(
                    result_status='pending_grade',
                    score=None,
                    reason='测验含主观题，已提交，等待教师批阅',
                )
                return result
        if saw_matched_record:
            result['reason'] = '已定位本次提交对应的作答记录，成绩尚未生成'
        elif result['reason'] == '无法确认本次提交对应的作答记录':
            if self.has_subjective and baseline_meta:
                logger.debug(
                    '主观题成绩回查未检测到作答记录变化，基线快照={}，最终快照={}',
                    _records_meta_snapshot(baseline_meta),
                    _records_meta_snapshot(last_records_meta),
                )
            result['reason'] = '未见本次提交引起的作答记录变化'
        return result
