"""Read-only work-result inspection; never retries or changes a submission."""

import math
import re

from bs4 import BeautifulSoup

from api.captcha import is_captcha_response
from api.logger import logger
from api.session import HTTP_TIMEOUT

_RECORDS = 'https://mooc1.chaoxing.com/mooc-ans/work/record-list'
_DETAIL = 'https://mooc1.chaoxing.com/mooc-ans/work/record-detail'
# 平台在打开作业页时就以 0 分占位创建作答记录，提交后原地更新同一条记录的成绩
# （2026-10-04 实测：22:22:09.687 提交成功，22:22:10 该记录即为 100 分，序号不变）。
# 因此判定本次提交不能只看新增序号，还要比对已有记录的分数变化。
_RECHECK_ATTEMPTS = 3
_RECHECK_INTERVALS = (4.0, 8.0)


def parse_records(text):
    soup = BeautifulSoup(text, 'lxml')
    records = {}
    for number in soup.select('.viewNum'):
        match = re.fullmatch(r'第\s*(\d+)\s*次', number.get_text(strip=True))
        if not match:
            raise ValueError('作答序号无法解析')
        container = number.parent
        score_node = None
        while container is not None:
            if len(container.select('.viewNum')) != 1:
                break
            candidates = container.select('.viewScore')
            if candidates:
                if len(candidates) != 1:
                    raise ValueError('作答成绩不唯一')
                score_node = candidates[0]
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
        records[times] = score
    if not records and not re.search(r'暂无(?:作答|答题|提交)?记录|没有作答记录', soup.get_text()):
        raise ValueError('未能确认作答记录列表')
    return records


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
    soup = BeautifulSoup(text, 'lxml')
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
        parse_ok = all(a is not None for a in answers)
        same_text = answers[0] == answers[1] if parse_ok else None
        if status == 'unknown' and parse_ok:
            status = 'right' if _normalize_grade_text(answers[0]) == _normalize_grade_text(answers[1]) else 'wrong'

        # Equality of displayed strings is informative, not a grading oracle.
        rows.append({
            'id': node.get('data', ''),
            'parse_ok': parse_ok,
            'same_text': same_text,
            'status': status,
            'my_answer': my_answer,
            'correct_answer': correct_answer,
        })
    return rows


_REDO_TEXT_RE = re.compile(r'重做|重新作答|再做一次|重新测验')
_REMAINING_REDO_RE = re.compile(r'(?:剩余(?:重做|作答)?(?:次数)?|还剩(?:重做|作答)?(?:次数)?|还可(?:重做|作答)|可重做)\s*[:：]?\s*(\d+)\s*次?')
_PASS_SCORE_RE = re.compile(r'及格(?:分|线|标准)\s*[:：]?\s*(\d+(?:\.\d+)?)')
_FULL_SCORE_RE = re.compile(r'(?:满分|总分)\s*[:：]?\s*(\d+(?:\.\d+)?)')
_ONCLICK_URL_RE = re.compile(r"""['"]((?:https?://[^'"]+|/mooc-ans/[^'"]+))['"]""")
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
    soup = BeautifulSoup(text or '', 'lxml')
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
            redo_button = el
            if href and not href.startswith('#') and not href.lower().startswith('javascript:'):
                redo_url = href
            else:
                url_match = _ONCLICK_URL_RE.search(onclick)
                if url_match:
                    redo_url = url_match.group(1)
            if not redo_url and 'redotest' in onclick_lower:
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
    def __init__(self, session, course, form, *, cancelled, wait, rate_limit):
        self.session = session
        self.cancelled = cancelled
        self.wait = wait
        self.rate_limit = rate_limit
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
            self.baseline = parse_records(self._read(_RECORDS))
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
        saw_matched_record = False
        for attempt in range(_RECHECK_ATTEMPTS):
            try:
                records_html = self._read(_RECORDS)
                records = parse_records(records_html)
            except InterruptedError:
                return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
            except Exception as exc:
                result['reason'] = '成绩回查失败: ' + type(exc).__name__
                break
            new = set(records) - set(self.baseline)
            updated = {times for times, score in records.items()
                       if times in self.baseline and self.baseline[times] != score}
            logger.debug('成绩回查第{}/{}次：平台共{}条记录，新增{}，更新{}，对应成绩{}',
                         attempt + 1, _RECHECK_ATTEMPTS, len(records), sorted(new),
                         sorted(updated), [records[times] for times in sorted(new | updated)])
            # More than one changed record could be a concurrent submission elsewhere.
            if len(new) + len(updated) > 1:
                result['reason'] = '发现{}条与本次提交相关的作答记录，无法确认对应关系'.format(
                    len(new) + len(updated))
                break
            if new or updated:
                times = next(iter(new | updated))
                score = records[times]
                if score is not None:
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
                saw_matched_record = True
            if attempt < _RECHECK_ATTEMPTS - 1 and self.wait(_RECHECK_INTERVALS[attempt]):
                return {**result, 'result_status': 'cancelled', 'reason': '已停止成绩回查'}
        if saw_matched_record:
            result['reason'] = '已定位本次提交对应的作答记录，成绩尚未生成'
        elif result['reason'] == '无法确认本次提交对应的作答记录':
            result['reason'] = '未见本次提交引起的作答记录变化'
        return result
