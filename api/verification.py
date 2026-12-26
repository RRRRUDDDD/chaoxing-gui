"""Read-only reconciliation of platform task completion, not answer correctness."""

from api.course_tools import CourseTools, ToolCancelled
from api.decode import (
    _IGNORED_CARD_MODULES,
    _IGNORED_CARD_TYPES,
    decode_job_progress,
    is_live_card,
)
from api.logger import logger
from api.privacy import redact

_KINDS = frozenset({'video', 'audio', 'document', 'doc', 'read', 'work', 'workid', 'live'})


def _boolean(value):
    if value is True or type(value) is int and value == 1 or isinstance(value, str) and value.strip().lower() in {'true', '1'}:
        return True
    if value is False or type(value) is int and value == 0 or isinstance(value, str) and value.strip().lower() in {'false', '0'}:
        return False
    return None


def _scalar_id(value):
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return ''
    return str(value).strip()


def _card_identity(tools, card, prop, kind, job_id):
    identity = job_id or tools._object_id(card) or _scalar_id(card.get('id'))
    if identity:
        return identity
    if kind in {'work', 'workid'}:
        return _scalar_id(prop.get('workid'))
    if kind == 'read':
        return _scalar_id(prop.get('id'))
    if kind == 'live':
        return _scalar_id(prop.get('liveId')) or _scalar_id(prop.get('liveid'))
    return ''


def _safe_label(value, *, default='<empty>', limit=60):
    if value is None:
        return default
    text = redact(value).replace('\r', ' ').replace('\n', ' ').strip()
    return text[:limit] if text else default


def _format_card_error(message, chapter, kind=None, module=None):
    safe_chapter = _safe_label(
        chapter.get('title') if isinstance(chapter, dict) else '',
        default='<unknown>',
        limit=60,
    )
    if kind is None and module is None:
        return f'{message} (chapter={safe_chapter})'
    safe_kind = _safe_label(kind, default='<empty>', limit=40)
    safe_module = _safe_label(module, default='<none>', limit=40)
    return f'{message} ({safe_kind}, module={safe_module}, chapter={safe_chapter})'


def verify_course(chaoxing, course, cancel_check=None):
    report = {'status': 'unknown', 'progress': None, 'chapters_checked': 0,
              'tasks_checked': 0, 'pending': 0, 'reason': '平台完成状态未确认'}
    tools = CourseTools(chaoxing, cancel_check, read_only=True)
    try:
        tools._check_cancelled()
        before = tools._course_page(course)
        chapters = tools._chapters(before)
        baseline = decode_job_progress(before)
        if not chapters or baseline is None:
            raise ValueError('缺少明确章节清单或平台总任务进度')
        states = {}
        for chapter in chapters:
            for page, data in tools.iter_card_pages(course, chapter, strict=True):
                for card in data.get('attachments', []):
                    tools._check_cancelled()
                    prop = card.get('property', {})
                    if not isinstance(prop, dict):
                        raise ValueError(_format_card_error('附件属性格式异常', chapter))
                    raw_type = card.get('type')
                    kind = 'live' if is_live_card(card) else ('' if raw_type is None else str(raw_type).strip().lower())
                    raw_module = prop.get('module')
                    module = '' if raw_module is None else str(raw_module).strip().lower()
                    job_id = tools._job_id(card)
                    is_task = _boolean(card.get('job'))
                    if is_task is None and 'job' in card:
                        raise ValueError(_format_card_error('任务标记无法识别', chapter, kind, module))
                    # Passed cards can lose the job flag but retain their job ID.
                    if not is_task and not job_id:
                        continue
                    if kind not in _KINDS:
                        if is_task is not True and (
                            kind in _IGNORED_CARD_TYPES or module in _IGNORED_CARD_MODULES
                        ):
                            continue
                        raise ValueError(_format_card_error('存在未支持的任务类型', chapter, kind, module))
                    identity = _card_identity(tools, card, prop, kind, job_id)
                    if not identity:
                        raise ValueError(_format_card_error('任务缺少稳定标识', chapter, kind, module))
                    raw_passed = card.get('isPassed')
                    passed = _boolean(raw_passed)
                    raw_read = prop.get('read')
                    if passed is None and raw_passed is None and kind == 'read':
                        passed = _boolean(raw_read)
                    if passed is None:
                        if is_task is False and raw_passed is None and (kind != 'read' or raw_read is None):
                            continue
                        raise ValueError(_format_card_error('任务缺少明确完成状态', chapter, kind, module))
                    key = (chapter['id'], kind, identity)
                    if key in states and states[key] != passed:
                        raise ValueError(_format_card_error('重复任务的完成状态不一致', chapter, kind, module))
                    states[key] = passed
            report['chapters_checked'] += 1
        tools._check_cancelled()
        after = tools._course_page(course)
        progress = decode_job_progress(after)
        report.update(progress=progress, tasks_checked=len(states), pending=sum(not v for v in states.values()))
        if baseline != progress or chapters != tools._chapters(after):
            raise ValueError('复核期间平台进度或章节清单发生变化')
        if len(states) != progress['total'] or sum(states.values()) != progress['done']:
            raise ValueError('原始任务附件与平台总进度不一致')
        tools._check_cancelled()
        if report['pending']:
            report.update(status='pending', reason='平台仍有未完成任务点')
        else:
            report.update(status='confirmed', reason='平台总进度与全部任务卡片均已确认完成')
    except ToolCancelled:
        report.update(status='cancelled', reason='已停止平台复核')
    except (RuntimeError, ValueError) as exc:
        report['reason'] = redact(exc)[:300]
    except Exception as exc:
        report['reason'] = '平台复核读取失败: ' + type(exc).__name__
    logger.info('课程执行结束，平台复核 {}：{}', report['status'], report['reason'])
    return report
