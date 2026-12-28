# -*- coding: utf-8 -*-
"""
超星学习通数据解析模块

该模块负责解析超星学习通平台的课程、章节、任务点等各种数据，
并转换为程序内部使用的结构化数据格式。
"""
import json
import re
from typing import Any, Dict, List, Optional, Tuple, Union

from bs4 import BeautifulSoup, Comment, Declaration, Doctype, NavigableString, ProcessingInstruction

from api.exceptions import FontDecodeError
from api.font_decoder import FontDecoder
from api.logger import logger
from api.ocr import ocr_image_to_text as ocr_image_to_text
from api.question_images import (
    extract_image_text,
    extract_image_text_with_meta,
    extract_latex_formula,
)

# 兼容别名：部分旧调用方及测试以 api.decode._ocr_image_to_text 引用/patch。
_ocr_image_to_text = ocr_image_to_text


def _normalize_bool(value: Union[str, bool, int, float]) -> bool:
    """统一转换布尔值，避免字符串 'false' 被当成 True 等问题"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"true", "1", "yes", "y", "passed"}
    return False


def decode_course_list(html_text: str) -> List[Dict[str, str]]:
    """
    解析课程列表页面，提取课程信息
    
    Args:
        html_text: 课程列表页面的HTML内容
        
    Returns:
        课程信息列表，每个课程包含id、title、teacher等信息
    """
    logger.trace("开始解码课程列表...")
    soup = BeautifulSoup(html_text, "lxml")
    raw_courses = soup.select("div.course")
    course_list = []
    
    for course in raw_courses:
        # 跳过未开放课程
        if course.select_one("a.not-open-tip") or course.select_one("div.not-open-tip"):
            continue
        
        course_anchor = course.select_one("a")
        course_href = str(course_anchor.attrs.get("href") or "").strip() if course_anchor else ""
        clazz_input = course.select_one("input.clazzId")
        course_input = course.select_one("input.courseId")
        name_span = course.select_one("span.course-name")
        desc_node = course.select_one("p.margint10")
        teacher_node = course.select_one("p.color3")
        cpi_matches = re.findall(r"cpi=(.*?)&", course_href)
        course_detail = {
            "id": course.attrs.get("id", ""),
            "info": course.attrs.get("info", ""),
            "roleid": course.attrs.get("roleid", ""),
            "clazzId": clazz_input.attrs.get("value", "") if clazz_input else "",
            "courseId": course_input.attrs.get("value", "") if course_input else "",
            "cpi": cpi_matches[0] if cpi_matches else "",
            "title": name_span.attrs.get("title", "") if name_span else "",
            "desc": desc_node.attrs.get("title", "") if desc_node else "",
            "teacher": teacher_node.attrs.get("title", "") if teacher_node else "",
        }
        if course_href:
            course_detail["courseUrl"] = course_href
        course_list.append(course_detail)
    
    return course_list


def decode_course_folder(html_text: str) -> List[Dict[str, str]]:
    """
    解析二级课程列表页面，提取文件夹信息
    
    Args:
        html_text: 二级课程列表页面的HTML内容
        
    Returns:
        课程文件夹信息列表
    """
    logger.trace("开始解码二级课程列表...")
    soup = BeautifulSoup(html_text, "lxml")
    raw_courses = soup.select("ul.file-list>li")
    course_folder_list = []
    
    for course in raw_courses:
        if not course.attrs.get("fileid"):
            continue
            
        rename_input = course.select_one("input.rename-input")
        course_folder_detail = {
            "id": course.attrs["fileid"],
            "rename": rename_input.attrs.get("value", "") if rename_input else "",
        }
        course_folder_list.append(course_folder_detail)
    
    return course_folder_list


def decode_job_progress(html_text: str):
    """Only accept an explicit, consistent platform aggregate; never infer it."""
    soup = BeautifulSoup(html_text, "lxml")
    for node in soup(["script", "style"]):
        node.decompose()
    values = re.findall(r"已完成任务点\s*[:：]\s*(\d+)\s*/\s*(\d+)", soup.get_text(" ", strip=True))
    if not values or len(set(values)) != 1:
        return None
    done, total = map(int, values[0])
    return {"done": done, "total": total} if 0 <= done <= total else None


def decode_course_point(html_text: str) -> Dict[str, Any]:
    """
    解析章节列表页面，提取章节点信息
    
    Args:
        html_text: 章节列表页面的HTML内容
        
    Returns:
        章节信息字典，包含是否锁定状态和章节点列表
    """
    logger.trace("开始解码章节列表...")
    soup = BeautifulSoup(html_text, "lxml")
    course_point = {
        "hasLocked": False,  # 用于判断该课程任务是否是需要解锁
        "points": [],
        "jobProgress": decode_job_progress(html_text),
    }

    for chapter_unit in soup.find_all("div", class_="chapter_unit"):
        points = _extract_points_from_chapter(chapter_unit)
        # 检查是否有锁定内容
        for point in points:
            if point.get("need_unlock", False):
                course_point["hasLocked"] = True
                
        course_point["points"].extend(points)
    
    return course_point


def _extract_points_from_chapter(chapter_unit) -> List[Dict[str, Any]]:
    """
    从章节单元中提取章节点信息
    
    Args:
        chapter_unit: BeautifulSoup对象，表示一个章节单元
        
    Returns:
        章节点信息列表
    """
    point_list = []
    raw_points = chapter_unit.find_all("li")
    
    for raw_point in raw_points:
        point = raw_point.div
        if point is None or "id" not in point.attrs:
            continue

        id_match = re.fullmatch(r"cur(\d{1,20})", point.attrs["id"])
        if id_match is None:
            logger.warning("跳过未识别的章节点 id: {}", point.attrs["id"])
            continue
        point_id = id_match.group(1)
        click_title = point.select_one("a.clicktitle")
        point_title = click_title.text.replace("\n", "").strip() if click_title is not None else ""
        
        # 提取任务数量与锁定/完成状态（锁定标记与 knowledgeJobCount 独立判断）
        job_count_input = point.select_one("input.knowledgeJobCount")
        job_count = job_count_input.get("value", 1) if job_count_input else 1
        status_tip = point.select_one("span.bntHoverTips")
        status_text = status_tip.get_text(strip=True) if status_tip else ""
        need_unlock = "解锁" in status_text
        is_finished = "已完成" in status_text
            
        point_detail = {
            "id": point_id,
            "title": point_title,
            "jobCount": job_count,
            "has_finished": is_finished,
            "need_unlock": need_unlock
        }
        point_list.append(point_detail)
        
    return point_list


_CARD_ARG = re.compile(r"\bmArg\s*=\s*(?=\{)")
_CARD_COUNT_INPUT_RE = re.compile(
    r"<input\b[^>]*(?:\bid|\bname)\s*=\s*['\"]cardcount['\"][^>]*>",
    re.IGNORECASE,
)
_CARD_COUNT_VALUE_RE = re.compile(r"\bvalue\s*=\s*['\"]?(\d{1,5})['\"]?", re.IGNORECASE)
_MULTI_TAB_MARKER_RE = re.compile(
    r"""(?:\bid\s*=\s*['"]dct[2-9]\d*['"]|changeDisplayContent\s*\(\s*[2-9]\d*)""",
    re.IGNORECASE,
)


def _parse_card_count_value(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if 0 <= value <= 10000 else None
    if isinstance(value, str):
        raw = value.strip()
        if re.fullmatch(r"\d{1,5}", raw):
            parsed = int(raw)
            return parsed if 0 <= parsed <= 10000 else None
    return None


def _parse_card_arg_json(html_text: str) -> Optional[Dict[str, Any]]:
    match = _CARD_ARG.search(html_text)
    if not match:
        return None
    try:
        cards_data, _ = json.JSONDecoder().raw_decode(html_text[match.end():].lstrip())
    except ValueError:
        return None
    return cards_data if isinstance(cards_data, dict) else None


def card_page_has_payload(html_text: str) -> bool:
    """A knowledge card page exists when it carries mArg or a locked-chapter marker."""
    return "章节未开放" in html_text or _CARD_ARG.search(html_text) is not None


def extract_card_count(html_text: str) -> Optional[int]:
    """从卡片页或章节页 HTML 中提取明确的卡片总页数；无法确定时返回 None。"""
    if not html_text:
        return None
    input_match = _CARD_COUNT_INPUT_RE.search(html_text)
    if input_match is not None:
        value_match = _CARD_COUNT_VALUE_RE.search(input_match.group(0))
        if value_match is not None:
            parsed = _parse_card_count_value(value_match.group(1))
            if parsed is not None:
                return parsed

    cards_data = _parse_card_arg_json(html_text)
    if cards_data is not None:
        defaults = cards_data.get("defaults")
        candidates = [cards_data.get("cardcount"), cards_data.get("cardCount")]
        if isinstance(defaults, dict):
            candidates.extend([defaults.get("cardcount"), defaults.get("cardCount")])
        for candidate in candidates:
            parsed = _parse_card_count_value(candidate)
            if parsed is not None:
                return parsed

    if "prev_tab" in html_text or "tabtags" in html_text:
        soup = BeautifulSoup(html_text, "lxml")
        tab_container = soup.select_one(".prev_tab, .tabtags")
        if tab_container is not None:
            tabs = tab_container.select('span[id^="dct"]') or tab_container.select("li")
            if tabs:
                return len(tabs)
    return None


def card_page_has_attachments(html_text: str) -> Optional[bool]:
    """返回卡片页 mArg.attachments 是否非空；缺少 attachments 字段时返回 None（不确定）。"""
    cards_data = _parse_card_arg_json(html_text)
    if cards_data is None or "attachments" not in cards_data:
        return None
    attachments = cards_data.get("attachments")
    if not isinstance(attachments, list):
        return None
    return len(attachments) > 0


def card_page_has_multi_tabs(html_text: str) -> bool:
    """判断卡片页是否包含明确的多标签页信号。"""
    if not html_text:
        return False
    card_count = extract_card_count(html_text)
    if card_count is not None:
        return card_count > 1
    return _MULTI_TAB_MARKER_RE.search(html_text) is not None


def decode_course_card(
    html_text: str,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """
    解析任务点列表页面，提取任务点信息
    
    Args:
        html_text: 任务点列表页面的HTML内容
        
    Returns:
        待办任务点列表和任务信息的元组；passed_jobs 保留明确已完成的任务身份
    """
    logger.trace("开始解码任务点列表...")
    job_info = {"passed_jobs": []}
    
    # 检查章节是否未开放
    if "章节未开放" in html_text:
        job_info["notOpen"] = True
        return [], job_info

    # Match the object assignment. Pages also initialize `mArg = ""` first,
    # and stripping every space would destroy text inside JSON strings.
    match = _CARD_ARG.search(html_text)
    if not match:
        return [], job_info

    cards_data, _ = json.JSONDecoder().raw_decode(html_text[match.end():].lstrip())

    if not cards_data:
        return [], job_info

    # 提取任务信息
    job_info.update(_extract_job_info(cards_data))

    # 处理所有附件任务
    cards = cards_data.get("attachments", [])
    job_info["passed_jobs"] = _extract_passed_jobs(cards)
    job_list = _process_attachment_cards(cards)

    return job_list, job_info


def _extract_passed_jobs(
    cards: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """保留明确已完成任务的身份，允许完成后缺少 job 和播放参数。"""
    passed_jobs = []
    for card in cards:
        card_type = card.get("type", "")
        property_data = card.get("property", {})
        if not isinstance(card_type, str) or not isinstance(property_data, dict):
            continue
        is_read = card_type == "read"
        if not (_normalize_bool(card.get("isPassed", False)) or (
            is_read and _normalize_bool(property_data.get("read", False))
        )):
            continue

        # 与待办解析保持一致：无 job 的阅读任务优先，其余按直播特征识别。
        if is_read and card.get("job") is None:
            job_type = "read"
        else:
            job_type = "live" if is_live_card(card) else card_type.lower()
        if job_type not in {"video", "document", "workid", "read", "live"}:
            continue

        # 使用各任务解析器已有的 ID 来源，避免重试时同一任务产生不同的键。
        identity = {"jobid": card.get("jobid", "")}
        if job_type in {"video", "live"}:
            identity["objectid"] = card.get("objectId", "")
        elif job_type == "document":
            identity["objectid"] = property_data.get("objectid", "")
        elif job_type == "read":
            identity["id"] = property_data.get("id", "")
        elif job_type == "workid" and not identity.get("jobid"):
            identity["jobid"] = property_data.get("_jobid") or property_data.get("workid") or ""
        if job_type == "live" and not identity.get("jobid"):
            for candidate in (
                property_data.get("_jobid"),
                card.get("id"),
                property_data.get("liveId"),
                property_data.get("liveid"),
            ):
                if isinstance(candidate, (str, int)) and not isinstance(candidate, bool) and str(candidate).strip():
                    identity["jobid"] = str(candidate).strip()
                    break
        identity = {
            key: value for key, value in identity.items()
            if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value).strip()
        }
        identifier = identity.get("jobid") or identity.get("objectid") or identity.get("id")
        if identifier is not None:
            passed_jobs.append({"type": job_type, **identity})
    return passed_jobs


def _extract_job_info(cards_data: Dict[str, Any]) -> Dict[str, Any]:
    """
    从卡片数据中提取任务基本信息
    
    Args:
        cards_data: 卡片数据字典
        
    Returns:
        任务基本信息字典
    """
    defaults = cards_data.get("defaults", {})
    if not defaults:
        return {}
        
    return {
        "ktoken": defaults.get("ktoken", ""),
        "mtEnc": defaults.get("mtEnc", ""),
        "reportTimeInterval": defaults.get("reportTimeInterval", 60),
        "defenc": defaults.get("defenc", ""),
        "cardid": defaults.get("cardid", ""),
        "cpi": defaults.get("cpi", ""),
        "qnenc": defaults.get("qnenc", ""),
        "knowledgeid": defaults.get("knowledgeid", "")
    }


def is_live_card(card: Dict[str, Any]) -> bool:
    """Use the same live markers for pending, passed and resource cards."""
    prop = card.get("property") or {}
    if not isinstance(prop, dict):
        return False
    types = (card.get("type"), prop.get("type"), prop.get("resourceType"))
    return (any(isinstance(value, str) and "live" in value.lower() for value in types)
            or any(prop.get(key) is not None for key in ("liveId", "streamName", "vdoid")))


def _is_video_or_audio_card(card: Dict[str, Any]) -> bool:
    """判断附件卡片是否为音视频类型（排除直播任务）。"""
    if is_live_card(card):
        return False
    card_type = str(card.get("type", "") or "").lower()
    property_data = card.get("property") or {}
    if not isinstance(property_data, dict):
        property_data = {}
    prop_type = str(property_data.get("type", "") or "").lower()
    prop_module = str(property_data.get("module", "") or "").lower()
    return (
        card_type in ("video", "audio")
        or prop_module in ("insertvideo", "insertaudio")
        or prop_type in (".mp4", ".mp3", "video", "audio")
    )


_IGNORED_CARD_TYPES = frozenset({"chaoxingclass", ""})
_IGNORED_CARD_MODULES = frozenset({"insertclasstask"})


def _process_attachment_cards(
    cards: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """
    处理所有附件任务卡片，强化直播任务识别逻辑
    
    Args:
        cards: 附件任务卡片列表
        
    Returns:
        处理后的任务列表
    """
    job_list = []
    
    for index, card in enumerate(cards):
        is_media = _is_video_or_audio_card(card)
        # 跳过已通过的任务（字符串/数字也能正确识别）
        card_passed = _normalize_bool(card.get("isPassed", False))
        card["isPassed"] = card_passed
        if card_passed:
            continue

        # 处理无job字段的特殊任务
        if card.get("job") is None:
            # 部分课程的作业(workid)卡片没有 job 字段，作业ID藏在 property._jobid / property.workid 中。
            # 若不处理，这类作业会在解析阶段被丢弃，导致章节"标记已完成但作业从未提交"。
            # 标记 _no_job=True 供调度器识别（非任务点作业在已完成章节中跳过，避免 403 风暴与误报）。
            if isinstance(card.get("type"), str) and card.get("type", "").lower() == "workid":
                if "otherInfo" in card and isinstance(card["otherInfo"], str):
                    card["otherInfo"] = card["otherInfo"].split("&")[0]
                work_job = _process_work_task(card)
                if work_job and work_job.get("jobid"):
                    work_job["_no_job"] = True
                    job_list.append(work_job)
                continue
            # 尝试识别阅读任务
            read_job = _process_read_task(card)
            if read_job:
                job_list.append(read_job)
            continue

        # 一开始就把超星api的屎山处理掉，不要用一个屎山行为掩盖另一个屎山 (指根据otherInfo中是否有courseId决定url拼接方式😂)
        # 清理otherInfo字段中的无效参数，这里优化了一下(保留了作者原来的注释TAT）
        if "otherInfo" in card and isinstance(card["otherInfo"], str):
            logger.trace("Fixing other info...")
            card["otherInfo"] = card["otherInfo"].split("&")[0]
            logger.trace(f"New info: {card['otherInfo']}")

        card_type = str(card.get("type", "") or "").lower()
        if is_live_card(card):
            live_job = _process_live_task(card)
            if live_job:
                job_list.append(live_job)
        elif card_type == "video" or is_media:
            video_job = _process_video_task(card)
            if video_job:
                job_list.append(video_job)
        elif card_type == "document":
            doc_job = _process_document_task(card)
            if doc_job:
                job_list.append(doc_job)
        elif card_type == "workid":
            work_job = _process_work_task(card)
            if work_job:
                job_list.append(work_job)
        elif card_type == "read":
            read_job = _process_read_task(card)
            if read_job:
                job_list.append(read_job)
        else:
            prop = card.get("property") if isinstance(card.get("property"), dict) else {}
            prop_module = str(prop.get("module", "") or "").strip()
            jobid = card.get("jobid", "")
            if card_type in _IGNORED_CARD_TYPES or prop_module.lower() in _IGNORED_CARD_MODULES:
                logger.debug(
                    "跳过非自动处理卡片类型: {} (module={}, jobid={})",
                    card_type or "<empty>",
                    prop_module or "<none>",
                    jobid or "<none>",
                )
            else:
                logger.warning(
                    "Unknown card type: {} (module={}, jobid={})",
                    card_type,
                    prop_module or "<none>",
                    jobid or "<none>",
                )

    return job_list


def _process_live_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理直播类型任务，提取所有必要参数"""
    try:
        property_data = card.get("property") if isinstance(card.get("property"), dict) else {}
        jobid = ""
        for candidate in (
            card.get("jobid"),
            property_data.get("_jobid"),
            card.get("id"),
            property_data.get("liveId"),
            property_data.get("liveid"),
        ):
            if isinstance(candidate, (str, int)) and not isinstance(candidate, bool) and str(candidate).strip():
                jobid = str(candidate).strip()
                break

        live_id = property_data.get("liveId")
        if live_id is None:
            live_id = property_data.get("liveid")
        stream_name = property_data.get("streamName")
        if stream_name is None:
            stream_name = property_data.get("streamname")
        vdoid = property_data.get("vdoid")
        if vdoid is None:
            vdoid = property_data.get("vdoId")
        if vdoid is None:
            vdoid = property_data.get("videoId")

        name = (
            property_data.get("title")
            or property_data.get("name")
            or card.get("title")
            or card.get("name")
            or "未知直播"
        )
        return {
            "type": "live",
            "jobid": jobid,  # 兼容不同格式的任务ID
            "name": str(name).strip() or "未知直播",
            "otherinfo": card.get("otherInfo", ""),
            "property": property_data,  # 保留完整属性用于后续处理
            "mid": card.get("mid", ""),
            "objectid": card.get("objectId", ""),
            "aid": card.get("aid", ""),
            # 补充直播特有标识
            "liveId": live_id,
            "streamName": stream_name,
            "vdoid": vdoid,
        }
    except Exception as e:
        logger.error(f"解析直播任务失败: {str(e)}, 任务数据: {str(card)[:200]}")
        return None
def _process_read_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理阅读类型任务"""
    prop = card.get("property") if isinstance(card.get("property"), dict) else {}
    read_flag = _normalize_bool(prop.get("read", False))
    if not (str(card.get("type", "") or "").lower() == "read" and not read_flag):
        return None
        
    return {
        "title": prop.get("title", ""),
        "type": "read",
        "id": prop.get("id", ""),
        "jobid": card.get("jobid", ""),
        "jtoken": card.get("jtoken", ""),
        "mid": card.get("mid", ""),
        "otherinfo": card.get("otherInfo", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", "")
    }


def _process_video_task(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """处理视频/音频类型任务"""
    prop = card.get("property") or {}
    if not isinstance(prop, dict):
        prop = {}
    mid = card.get("mid") or prop.get("mid")
    objectid = (
        card.get("objectId")
        or card.get("objectid")
        or prop.get("objectid")
        or prop.get("objectId")
        or ""
    )
    if not mid or not objectid:
        logger.warning("出现转码失败视频，已跳过...")
        return None
    jobid = card.get("jobid") or prop.get("jobid") or prop.get("_jobid") or ""
    return {
        "type": "video",
        "jobid": jobid,
        "name": prop.get("name", ""),
        "otherinfo": card.get("otherInfo", ""),
        "mid": mid,
        "objectid": objectid,
        "aid": card.get("aid", ""),
        "playTime": card.get("playTime", 0),
        "rt": prop.get("rt", ""),
        "attDuration": card.get("attDuration", ""),
        "attDurationEnc": card.get("attDurationEnc", ""),
        "videoFaceCaptureEnc": card.get("videoFaceCaptureEnc", ""),
    }


def _process_document_task(card: Dict[str, Any]) -> Dict[str, Any]:
    """处理文档类型任务"""
    return {
        "type": "document",
        "jobid": card.get("jobid", ""),
        "otherinfo": card.get("otherInfo", ""),
        "jtoken": card.get("jtoken", ""),
        "mid": card.get("mid", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", ""),
        "objectid": card.get("property", {}).get("objectid", "")
    }


def _process_work_task(card: Dict[str, Any]) -> Dict[str, Any]:
    """处理作业类型任务"""
    property_data = card.get("property") if isinstance(card.get("property"), dict) else {}
    # 作业ID通常在 card["jobid"]，但部分课程（无 job 字段的卡片）藏在 property 中：
    # _jobid = "work-<workid>"，workid 为纯ID。优先用带 work- 前缀的 _jobid。
    jobid = card.get("jobid") or property_data.get("_jobid") or property_data.get("workid") or ""
    return {
        "type": "workid",
        "jobid": jobid,
        "otherinfo": card.get("otherInfo", ""),
        "mid": card.get("mid", ""),
        "enc": card.get("enc", ""),
        "aid": card.get("aid", "")
    }


def _find_cxsecret_style(soup: BeautifulSoup):
    """查找页面中的 font-cxsecret 样式节点（兼容章节测验与 mooc2/work/dowork）。"""
    style_tag = soup.find("style", id="cxSecretStyle")
    if style_tag and style_tag.text:
        return style_tag
    for candidate in soup.find_all("style"):
        text = candidate.text or ""
        if "font-cxsecret" in text and "data:application/font-ttf" in text:
            return candidate
    return None


def _is_dowork_question(div_tag) -> bool:
    """判断单个题目容器是否为 /mooc-ans/mooc2/work/dowork 结构。"""
    if div_tag is None:
        return False
    if div_tag.find("div", class_="TiMu") is not None:
        return False
    classes = set(div_tag.get("class") or ())
    return (
        "questionLi" in classes
        or div_tag.select_one(".mark_name, .stem_answer, .readComprehensionQues, .B-info") is not None
    )


_EDITABLE_WORK_CONTROLS = (
    '[name="answerwqbid"], #answerwqbid, '
    ':is(.singleQuesId textarea, .singleQuesId input, form [name^="answer"])'
    ':not([type="hidden"]):not([disabled]):not([readonly])'
)
_SUBMITTED_WORK_BADGES = frozenset({"已提交", "已交卷", "已提交，待批阅", "已提交待批阅"})
_SUBMITTED_SCORE_RE = re.compile(r"本次成绩[:：]?\d+(?:\.\d+)?分")
_SUBMITTED_ATTEMPT_RE = re.compile(r"第\d+次作答")


def _submitted_work_status(soup: BeautifulSoup) -> Optional[str]:
    """识别已交卷的只读章节测验结果页；存在可编辑答题控件时返回 None。"""
    if soup.select_one(_EDITABLE_WORK_CONTROLS) is not None:
        return None

    compact_text = re.sub(r"\s+", "", soup.get_text())
    has_attempt = _SUBMITTED_ATTEMPT_RE.search(compact_text) is not None
    has_my_answer = "我的答案" in compact_text

    if _SUBMITTED_SCORE_RE.search(compact_text) and (has_attempt or has_my_answer):
        return "已出成绩"
    if has_my_answer and "正确答案" in compact_text:
        return "已批阅"
    if (has_attempt or has_my_answer or "章节测验" in compact_text) and any(
        re.sub(r"\s+", "", text) in _SUBMITTED_WORK_BADGES
        for text in soup.stripped_strings
    ):
        return "已提交"
    return None


def decode_questions_info(html_content: str) -> Dict[str, Any]:
    """
    解析题目信息，提取表单数据和问题列表
    
    Args:
        html_content: 题目页面HTML内容
        
    Returns:
        包含表单数据和问题列表的字典
    """
    soup = BeautifulSoup(html_content, "lxml")
    submitted_status = _submitted_work_status(soup)
    if submitted_status:
        return {"submitted_status": submitted_status, "questions": []}

    form_tag = soup.find("form", id="submitForm") or soup.find("form")
    if form_tag is None:
        return {"questions": []}
    form_data = _extract_form_data(soup, form_tag=form_tag)
    
    # Reuse the soup already built for this page instead of parsing it again.
    style_tag = _find_cxsecret_style(soup)
    font_decoder = None
    if style_tag and style_tag.text:
        font_decoder = FontDecoder()
        font_decoder.load_style(style_tag.text)
    else:
        logger.debug("未找到字体文件，可能是未加密的题目不进行解密")
    
    # 处理所有问题
    questions: List[Dict[str, Any]] = []
    top_question_ids: List[str] = []
    undecodable = None

    search_root = form_tag if form_tag is not None else soup
    question_divs = search_root.find_all("div", class_="singleQuesId")
    if not question_divs:
        question_divs = search_root.find_all("div", class_="questionLi")
    if not question_divs and search_root is not soup:
        question_divs = soup.find_all("div", class_="singleQuesId") or soup.find_all("div", class_="questionLi")

    for seq_idx, div_tag in enumerate(question_divs, 1):
        is_dowork = _is_dowork_question(div_tag)
        qid = str(div_tag.attrs.get("data") or "").strip()
        try:
            if is_dowork:
                parsed_items = _process_dowork_question(div_tag, font_decoder, seq_index=seq_idx)
            else:
                q_item = _process_question(div_tag, font_decoder)
                parsed_items = [q_item] if q_item else []
        except FontDecodeError as exc:
            # Undecoded glyphs would only mislead the question bank; keep the
            # raw text for logging and let the question take the no-answer path.
            undecodable = exc
            if is_dowork:
                parsed_items = _process_dowork_question(div_tag, None, seq_index=seq_idx)
            else:
                q_item = _process_question(div_tag)
                parsed_items = [q_item] if q_item else []
            for item in parsed_items:
                item["undecodable"] = True
        if parsed_items:
            for item in parsed_items:
                item_id = str(item.get("id") or "").strip()
                if item_id and not item.get("blankCount"):
                    raw_tk = form_data.get(f"tiankongsize{item_id}")
                    if raw_tk is not None and str(raw_tk).strip().isdigit():
                        tk_count = int(str(raw_tk).strip())
                        if tk_count > 0:
                            item["blankCount"] = tk_count
                            if item.get("type") == "unknown":
                                item["type"] = "completion"
            effective_qid = qid or str(parsed_items[0].get("parent_id") or parsed_items[0].get("id") or "").strip()
            if effective_qid and effective_qid not in top_question_ids:
                top_question_ids.append(effective_qid)
            questions.extend(parsed_items)
    if undecodable is not None:
        logger.warning("加密字体无法解码，相关题目按无答案处理: {}", undecodable)
    
    # 更新表单数据
    form_data["questions"] = questions
    if top_question_ids:
        form_data["answerwqbid"] = ",".join(top_question_ids) + ","
    else:
        form_data["answerwqbid"] = ",".join([q["id"] for q in questions]) + ","
    
    return form_data


_QUESTION_ANSWER_FIELD_RE = re.compile(r"^(?:answer(?:type|Editor|check|wqbid|\d)|answers$)", re.I)
_HOMEWORK_META_FIELDS = frozenset({
    "courseId", "courseid", "classId", "clazzid", "clazzId", "_classId",
    "cpi", "knowledgeid", "workId", "workid", "workRelationId", "workAnswerId",
    "answerId", "oldWorkId", "oldSchoolId", "jobid", "api", "fullScore",
    "isphone", "userId", "randomOptions", "enc_work", "standardEnc", "enc",
    "matchEnc", "cfid", "totalQuestionNum", "enterPageTime", "mooc2",
    "token", "pos", "workTimesEnc", "pyFlag", "saveStatus", "timeOver",
})
_DOWORK_SCRIPT_ACTION_RE = re.compile(
    r"""['"]((?:https?://[^'"]+)?/(?:mooc-ans/)?work/addStudentWorkNew(?:Web)?(?:\?[^'"+\s]*)?)['"]"""
)


def decode_homework_page(html_content: str) -> Dict[str, Any]:
    """解析独立作业页面（/mooc-ans/mooc2/work/dowork），返回表单元信息与全部题目列表。"""
    soup = BeautifulSoup(html_content, "lxml")
    form_tag = soup.find("form", id="submitForm") or soup.find("form")
    data = decode_questions_info(html_content)

    # 独立作业页面部分隐藏元信息字段可能位于 <form> 之外（例如 standardEnc / workAnswerId / enterPageTime）
    for input_tag in soup.find_all("input", attrs={"type": "hidden"}):
        raw_name = str(input_tag.attrs.get("name") or "").strip()
        raw_id = str(input_tag.attrs.get("id") or "").strip()
        field_key = raw_name or raw_id
        if not field_key or _QUESTION_ANSWER_FIELD_RE.match(field_key):
            continue
        if field_key in _HOMEWORK_META_FIELDS and field_key not in data:
            data[field_key] = str(input_tag.attrs.get("value") or "")

    top_ids: List[str] = []
    for q in data.get("questions", []):
        top_id = str(q.get("parent_id") or q.get("id") or "").strip()
        if top_id and top_id not in top_ids:
            top_ids.append(top_id)

    title_node = soup.select_one(".mark_title, .h2_subject, title")
    hw_title = title_node.get_text(" ", strip=True) if title_node else ""

    form_action = str(form_tag.get("action") or "").strip() if form_tag else ""
    if not form_action:
        for script in soup.find_all("script"):
            script_text = script.string or script.get_text() or ""
            match = _DOWORK_SCRIPT_ACTION_RE.search(script_text)
            if match:
                form_action = match.group(1)
                break

    data["form_action"] = form_action
    data["form_method"] = str(form_tag.get("method") or "post").strip().lower() if form_tag else "post"
    data["top_question_ids"] = top_ids
    data["homework_title"] = hw_title
    if top_ids:
        data["answerwqbid"] = ",".join(top_ids) + ","
    return data


def _extract_form_data(soup: BeautifulSoup, *, form_tag=None) -> Dict[str, Any]:
    """从BeautifulSoup对象中提取表单数据"""
    form_data = {}
    if form_tag is None:
        form_tag = soup.find("form", id="submitForm") or soup.find("form")
    
    if not form_tag:
        return form_data
    
    # 提取所有非单题答案字段的input（保留 answerId / workAnswerId 等元数据字段）
    for input_tag in form_tag.find_all("input"):
        name = str(input_tag.attrs.get("name") or "").strip()
        if not name or _QUESTION_ANSWER_FIELD_RE.match(name):
            continue
        form_data[name] = input_tag.attrs.get("value", "")
    
    return form_data


def _process_question(div_tag, font_decoder=None) -> Optional[Dict[str, Any]]:
    """处理单个问题；遇到非题目容器（缺少 TiMu、Zy_TItle 及作答控件）时返回 None。"""
    if div_tag is None:
        return None

    # 提取问题ID、标题、选项和题目类型
    question_id = str(div_tag.attrs.get("data") or "").strip()
    title_div = div_tag.find("div", class_="Zy_TItle")
    ul_tag = div_tag.find("ul")
    options_list = ul_tag.find_all("li") if ul_tag is not None else []
    timu_div = div_tag.find("div", class_="TiMu")

    q_type_code = ""
    type_name = str(div_tag.attrs.get("typename") or "").strip()
    if timu_div is not None:
        q_type_code = str(timu_div.attrs.get("data") or "").strip()
        if not type_name:
            type_name = str(timu_div.attrs.get("typename") or "").strip()
    else:
        type_input = (
            div_tag.find("input", attrs={"name": f"answertype{question_id}"})
            if question_id else None
        )
        if type_input is None:
            type_input = div_tag.select_one('input[name^="answertype"]')
        if type_input is not None:
            q_type_code = str(type_input.attrs.get("value") or "").strip()
            if not question_id:
                name_match = re.fullmatch(
                    r"answertype(\d+)",
                    str(type_input.attrs.get("name") or "").strip(),
                )
                if name_match:
                    question_id = name_match.group(1)
        if not q_type_code:
            q_type_code = str(
                div_tag.attrs.get("qtype") or div_tag.attrs.get("data-type") or ""
            ).strip()

        controls = div_tag.find_all(["input", "textarea", "select"])
        has_answer_control = any(
            tag.name in ("textarea", "select")
            or (
                tag.name == "input"
                and (
                    str(tag.attrs.get("type") or "").strip().lower() != "hidden"
                    or "answer" in str(tag.attrs.get("name") or "").lower()
                )
            )
            for tag in controls
        )
        if title_div is None and not has_answer_control:
            classes = " ".join(div_tag.get("class") or ())
            text_preview = re.sub(r"\s+", " ", div_tag.get_text(" ", strip=True))[:80]
            logger.debug(
                "跳过无效题目容器（缺少 TiMu、Zy_TItle 及作答控件）: id={}, class={}, text={}",
                question_id or "<none>",
                classes or "<none>",
                text_preview or "<empty>",
            )
            return None

    q_type = _get_question_type(q_type_code, type_name)
    
    # 解析题目和选项
    raw_title, image_urls = extract_image_text(title_div)
    raw_options, q_options = [], []
    for li in options_list:
        choice = _extract_choices(li, font_decoder)
        q_options.append(choice)
        text, urls = extract_image_text(li)
        if urls and font_decoder:
            text = font_decoder.decode(text)
        raw_options.append(text if urls else choice)
        image_urls.extend(urls)
    if font_decoder:
        raw_title = font_decoder.decode(raw_title)
    q_title = _extract_title(title_div, font_decoder)
    q_options.sort()
    q_options = '\n'.join(q_options)
    
    # 初始化答题字段：至少包含 answer{id} 和 answertype{id}
    answer_field: Dict[str, Any] = {
        f"answer{question_id}": "",
        f"answertype{question_id}": q_type_code,
    }

    # 兼容填空题等可能存在的多个 answer* 字段（例如 answer{id}_0、answerEditor{id}1、tiankongsize{id} 等）：
    # 收集当前题目 div 下所有相关字段名，以便后续按照原始字段名回填答案。
    blank_fields: List[str] = []
    blank_count = 0
    editor_prefix = f"answerEditor{question_id}"
    underscore_prefix = f"answer{question_id}_"
    for input_tag in div_tag.find_all(["input", "textarea"]):
        name = str(input_tag.attrs.get("name") or "").strip()
        if not name:
            continue
        if question_id and question_id not in name:
            continue
        if question_id and name == f"tiankongsize{question_id}":
            raw_val = str(input_tag.attrs.get("value") or "").strip()
            answer_field[name] = raw_val
            if raw_val.isdigit():
                blank_count = max(blank_count, int(raw_val))
            continue
        if "answer" not in name:
            continue
        if name not in answer_field:
            answer_field[name] = input_tag.get_text() if input_tag.name == "textarea" else input_tag.attrs.get("value", "")
        if question_id and name.startswith(editor_prefix) and name[len(editor_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)
        elif question_id and name.startswith(underscore_prefix) and name[len(underscore_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)

    if blank_fields:
        def _blank_sort_key(field_name: str) -> int:
            if field_name.startswith(editor_prefix):
                return int(field_name[len(editor_prefix):])
            return int(field_name[len(underscore_prefix):])
        blank_fields.sort(key=_blank_sort_key)
        blank_count = max(blank_count, len(blank_fields))

    if blank_count > 0 and q_type == "unknown":
        q_type = "completion"

    material_text = _extract_shared_material(div_tag, font_decoder)

    result: Dict[str, Any] = {
        "id": question_id,
        "title": q_title,
        "options": q_options,
        "type": q_type,
        "answerField": answer_field,
        **({"material": material_text} if material_text else {}),
        **({"_image_context": {"title": raw_title, "options": "\n".join(raw_options), "urls": image_urls}}
           if image_urls else {}),
    }
    if blank_fields:
        result["blankFields"] = blank_fields
    if blank_count > 0:
        result["blankCount"] = blank_count
    return result


def _extract_shared_material(div_tag, font_decoder=None) -> str:
    """提取共享阅读/材料题干（若当前子题归属于阅读理解或材料容器）。"""
    if not div_tag:
        return ""
    direct_attr = str(div_tag.attrs.get("data-material") or "").strip()
    if direct_attr:
        return font_decoder.decode(direct_attr) if font_decoder else direct_attr

    parent = div_tag.parent
    while parent is not None and getattr(parent, "name", None) not in (None, "form", "body", "html", "[document]"):
        classes = " ".join(parent.get("class") or ()).lower()
        is_material_container = any(
            token in classes for token in ("readcomprehension", "reading", "material", "passage", "timu", "questionli")
        )
        if is_material_container:
            # Look for a material/stem element owned by the ancestor container (not inside div_tag)
            for selector in (
                ".reading_tit",
                ".read_title",
                ".material_content",
                ".material",
                ".passage",
                ".Zy_TItle",
                ".mark_name",
            ):
                candidate = parent.select_one(selector)
                if candidate is None or candidate is div_tag or div_tag in candidate.parents:
                    continue
                if candidate in div_tag.descendants:
                    continue
                # Ensure candidate is not inside a sibling singleQuesId
                sibling_q = candidate.find_parent("div", class_="singleQuesId")
                if sibling_q is not None and sibling_q is not parent:
                    continue
                text = _extract_title(candidate, font_decoder).strip()
                if text:
                    return text
        parent = parent.parent
    return ""


def _get_question_type(type_code: str, type_name: str = "") -> str:
    """根据题型代码（及可选题型名称）返回规范化题型名称"""
    code = str(type_code or "").strip()
    name = str(type_name or "").strip()

    type_map = {
        "0": "single",      # 单选题
        "1": "multiple",    # 多选题
        "2": "completion",  # 填空题
        "3": "judgement",   # 判断题
        "4": "shortanswer", # 简答题
        "11": "matching",   # 连线题
    }
    if code == "4" and "翻译" in name:
        return "translation"

    if code in type_map:
        return type_map[code]

    # 独立作业扩展题型（如 5/6/10 论述/计算/翻译 或仅通过 typename 标识的题型）
    if name:
        if "连线" in name:
            return "matching"
        if "多选" in name:
            return "multiple"
        if "单选" in name:
            return "single"
        if "判断" in name:
            return "judgement"
        if "填空" in name or "分录" in name:
            return "completion"
        if "翻译" in name:
            return "translation"
        if any(token in name for token in ("简答", "论述", "计算", "问答", "名词解释", "材料分析", "案例分析", "写作", "作文", "主观")):
            return "shortanswer"

    if code in ("5", "6"):
        return "shortanswer"
    if code == "10":
        return "translation"

    logger.info(f"未知题型代码 -> {code} ({name})")
    return "unknown"


_TITLE_END_CLASSES = frozenset({"clear", "stem_answer", "readComprehensionQues", "B-info", "B-answerCon"})
_DISPLAY_NUM_RE = re.compile(r"^\s*[（(]?\s*(\d+)\s*[)）.．、]?\s*")
_LEADING_NUM_RE = re.compile(r"^\s*(?:\d+\s*[.．、]|[（(]\s*\d+\s*[)）])\s*")


def _extract_display_number(node, fallback: int) -> str:
    if node is not None:
        text = node.get_text(" ", strip=True)
        match = _DISPLAY_NUM_RE.match(text)
        if match:
            return match.group(1)
    return str(fallback)


def _strip_meta_and_extract_stem(root_node, title_node, meta_selector: str, font_decoder=None) -> Tuple[str, str, List[str]]:
    """提取 dowork 题干（包含标题后至答题区前的富文本兄弟节点），返回 (title, raw_title, image_urls)。"""
    if title_node is None:
        return "", "", []

    wrapper = BeautifulSoup("<div></div>", "lxml").div
    sibling = title_node
    while sibling is not None:
        if getattr(sibling, "name", None):
            sib_classes = set(sibling.get("class") or ())
            if sibling is not title_node and (
                sibling.name in ("input", "form")
                or bool(sib_classes & _TITLE_END_CLASSES)
            ):
                break
            cloned = BeautifulSoup(str(sibling), "lxml").find(sibling.name)
            if cloned is not None:
                for junk in cloned.select("script, style, input"):
                    junk.decompose()
                if sibling is title_node and meta_selector:
                    for meta in cloned.select(meta_selector):
                        meta.decompose()
                wrapper.append(cloned)
        sibling = sibling.next_sibling

    raw_title, image_urls = extract_image_text(wrapper)
    if font_decoder:
        raw_title = font_decoder.decode(raw_title)
    clean_title = _extract_title(wrapper, font_decoder)
    clean_title = _LEADING_NUM_RE.sub("", clean_title).strip()
    raw_title = _LEADING_NUM_RE.sub("", raw_title).strip()
    return clean_title, raw_title, image_urls


def _extract_dowork_choices(
    container,
    option_selector: str,
    q_type: str,
    font_decoder=None,
) -> Tuple[List[str], List[str], List[str]]:
    """提取 dowork 单选/多选/判断题选项，返回 (q_options, raw_options, image_urls)。"""
    q_options: List[str] = []
    raw_options: List[str] = []
    image_urls: List[str] = []

    nodes = container.select(option_selector)
    for idx, opt_node in enumerate(nodes):
        label_el = opt_node.select_one("span[data]")
        raw_label = str(label_el.get("data") or "").strip() if label_el else ""
        if q_type == "judgement":
            label = chr(ord("A") + idx)
        else:
            label = raw_label.upper() if raw_label else chr(ord("A") + idx)

        text_el = opt_node.select_one(".answer_p") or opt_node
        choice_text = _extract_title(text_el, font_decoder).strip()
        img_text, urls, has_latex = extract_image_text_with_meta(text_el)
        if urls and font_decoder:
            img_text = font_decoder.decode(img_text)
        if urls:
            image_urls.extend(urls)
        display = f"{label}. {choice_text}" if choice_text else label
        raw_display = f"{label}. {img_text.strip()}" if (urls and img_text.strip()) else display
        q_options.append(display)
        raw_options.append(raw_display)

    return q_options, raw_options, image_urls


def _extract_dowork_matching(div_tag, font_decoder=None) -> Tuple[List[str], List[str], List[str], Dict[str, Any]]:
    """提取连线题第1组/第2组条目及内部 data 映射（参考 uxuescript/matching.js）。"""
    group_selectors = (
        ".stem_answer .line_wid_half.fl .lineCt",
        ".stem_answer .line_wid_half.fr .lineCt",
    )
    groups: List[List[Dict[str, str]]] = [[], []]
    options: List[str] = []
    raw_options: List[str] = []
    image_urls: List[str] = []

    for g_idx, selector in enumerate(group_selectors):
        for item_idx, item in enumerate(div_tag.select(selector), 1):
            label_el = item.select_one("span[data]")
            if label_el is None:
                continue
            label = label_el.get_text(" ", strip=True).rstrip(".．、:：") or str(item_idx)
            internal_val = str(label_el.get("data") or label).strip()
            text_el = item.select_one(".wid350") or item
            item_text = _extract_title(text_el, font_decoder).strip()
            img_text, urls, _ = extract_image_text_with_meta(text_el)
            if urls and font_decoder:
                img_text = font_decoder.decode(img_text)
            if urls:
                image_urls.extend(urls)
            groups[g_idx].append({"label": label, "value": internal_val, "text": item_text})
            line = f"第{g_idx + 1}组 {label} {item_text}".strip()
            raw_line = f"第{g_idx + 1}组 {label} {img_text.strip()}".strip() if urls else line
            options.append(line)
            raw_options.append(raw_line)

    template = None
    qid = str(div_tag.attrs.get("data") or "").strip()
    ans_input = div_tag.find("input", attrs={"name": f"answer{qid}"}) if qid else None
    if ans_input is not None and ans_input.get("value"):
        try:
            parsed = json.loads(ans_input.get("value", ""))
            if isinstance(parsed, list):
                template = parsed
        except (ValueError, TypeError):
            template = None

    meta = {"group1": groups[0], "group2": groups[1], "template": template}
    return options, raw_options, image_urls, meta


def _collect_dowork_answer_fields(div_tag, question_id: str, q_type_code: str) -> Tuple[Dict[str, Any], List[str]]:
    """收集 dowork 题目下所有提交相关字段（含 answer{id}、answerEditor{id}N、answer{id}_N、tiankongsize{id}）。"""
    answer_field: Dict[str, Any] = {
        f"answer{question_id}": "",
        f"answertype{question_id}": q_type_code,
    }
    blank_fields: List[str] = []
    editor_prefix = f"answerEditor{question_id}"
    underscore_prefix = f"answer{question_id}_"

    for tag in div_tag.find_all(["input", "textarea"]):
        name = str(tag.attrs.get("name") or "").strip()
        if not name:
            continue
        if question_id and question_id not in name:
            continue
        if name.startswith(f"tiankongsize{question_id}"):
            answer_field[name] = str(tag.attrs.get("value") or "")
            continue
        if "answer" not in name:
            continue
        initial_val = tag.get_text() if tag.name == "textarea" else str(tag.attrs.get("value") or "")
        answer_field[name] = initial_val
        if name.startswith(editor_prefix) and name[len(editor_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)
        elif name.startswith(underscore_prefix) and name[len(underscore_prefix):].isdigit():
            if name not in blank_fields:
                blank_fields.append(name)

    if blank_fields:
        def _blank_sort_key(field_name: str) -> int:
            if field_name.startswith(editor_prefix):
                return int(field_name[len(editor_prefix):])
            return int(field_name[len(underscore_prefix):])
        blank_fields.sort(key=_blank_sort_key)

    return answer_field, blank_fields


def _process_dowork_reading(
    div_tag,
    parent_qid: str,
    parent_num: str,
    parent_type_code: str,
    passage_text: str,
    passage_raw: str,
    passage_images: List[str],
    font_decoder=None,
) -> List[Dict[str, Any]]:
    """解析阅读理解/材料共享子题（.readComprehensionQues > .reading_answer）。"""
    reading_box = div_tag.select_one(".readComprehensionQues")
    sub_nodes = reading_box.select(":scope > .reading_answer") if reading_box else []
    if not sub_nodes and reading_box:
        sub_nodes = reading_box.select(".reading_answer")

    if not sub_nodes:
        return [{
            "id": parent_qid,
            "display_num": parent_num,
            "title": passage_text or f"第 {parent_num} 题（阅读理解）",
            "options": "",
            "type": "unknown",
            "answerField": {f"answer{parent_qid}": "", f"answertype{parent_qid}": parent_type_code},
            "unsupported": True,
            "unsupported_reason": "未解析到阅读理解子题结构",
        }]

    # 保留原始 answer{parent_qid} 值以支持部分求解回填
    parent_input = div_tag.find("input", attrs={"name": f"answer{parent_qid}"})
    parent_existing_raw = str(parent_input.get("value") or "") if parent_input is not None else ""

    results: List[Dict[str, Any]] = []
    for sub_idx, sub in enumerate(sub_nodes, 1):
        sub_qtid = str(sub.get("data") or f"{parent_qid}_{sub_idx}").strip()
        item_id = str(sub.get("itemid") or sub.get("itemId") or "").strip()
        sub_qtype_code = str(sub.get("qtype") or "").strip()
        type_el = sub.select_one(".read_type")
        sub_type_name = type_el.get_text(" ", strip=True) if type_el else ""
        sub_qtype = _get_question_type(sub_qtype_code, sub_type_name)

        tit_el = sub.select_one(".reader_answer_tit")
        sub_num = _extract_display_number(tit_el, sub_idx)
        display_num = f"{parent_num}.{sub_num}"
        sub_title, sub_raw_title, sub_images = _strip_meta_and_extract_stem(
            sub, tit_el, ".read_type", font_decoder,
        )

        option_selector = ".stem_answer > .hoverDiv" if sub.select(".stem_answer > .hoverDiv") else ".stem_answer .answerBg"
        q_options, raw_options, opt_images = _extract_dowork_choices(sub, option_selector, sub_qtype, font_decoder)
        all_images = [*passage_images, *sub_images, *opt_images]

        blank_fields: List[str] = []
        if sub_qtype == "completion":
            blank_num_el = sub.select_one(f"#blankNum{sub_qtid}") or sub.select_one("input[id^='blankNum']")
            blank_count = 0
            if blank_num_el and str(blank_num_el.get("value") or "").isdigit():
                blank_count = int(blank_num_el.get("value"))
            else:
                blank_count = len(sub.select("textarea[id^='answerEditor'], input[type='text']"))
            blank_fields = [f"answerEditor{sub_qtid}{i}" for i in range(1, blank_count + 1)]

        unsupported = False
        unsupported_reason = ""
        if not item_id:
            unsupported = True
            unsupported_reason = "阅读理解子题缺少 itemId"
        elif sub_qtype not in ("single", "multiple", "judgement", "completion", "shortanswer", "translation"):
            unsupported = True
            unsupported_reason = f"暂不支持的阅读理解子题类型（{sub_type_name or sub_qtype_code or '未知'}）"
        elif sub_qtype in ("single", "multiple") and not q_options:
            unsupported = True
            unsupported_reason = "阅读理解选择题缺少选项"
        elif sub_qtype == "completion" and not blank_fields:
            unsupported = True
            unsupported_reason = "阅读理解填空题缺少空位"

        sub_answer_field: Dict[str, Any] = {
            f"answer{sub_qtid}": "",
            f"answertype{sub_qtid}": sub_qtype_code,
        }
        for bf in blank_fields:
            sub_answer_field[bf] = ""

        entry: Dict[str, Any] = {
            "id": sub_qtid,
            "parent_id": parent_qid,
            "parent_type_code": parent_type_code,
            "parent_existing_answer": parent_existing_raw,
            "item_id": item_id,
            "sub_qtype_code": sub_qtype_code,
            "is_reading_sub": True,
            "display_num": display_num,
            "title": sub_title,
            "options": "\n".join(q_options),
            "type": sub_qtype,
            "material": passage_text,
            "answerField": sub_answer_field,
        }
        if blank_fields:
            entry["blankFields"] = blank_fields
            entry["blankCount"] = len(blank_fields)
        if unsupported:
            entry["unsupported"] = True
            entry["unsupported_reason"] = unsupported_reason
        if all_images:
            combined_raw_title = f"{passage_raw}\n{sub_raw_title}".strip() if passage_raw else sub_raw_title
            entry["_image_context"] = {
                "title": combined_raw_title,
                "options": "\n".join(raw_options),
                "urls": all_images,
            }
        results.append(entry)
    return results


def _process_dowork_shared_options(
    div_tag,
    parent_qid: str,
    parent_num: str,
    parent_type_code: str,
    stem_text: str,
    stem_images: List[str],
    font_decoder=None,
) -> List[Dict[str, Any]]:
    """解析共用备选答案题组（.B-info，参考 uxuescript/folio.js parseShared）。"""
    shared_opts: List[str] = []
    for opt in div_tag.select(".stem_answer.padleft20 > .padbtom10"):
        label_el = opt.select_one(":scope > span")
        text_el = opt.select_one(".p_wid805")
        if label_el is None or text_el is None:
            continue
        label = label_el.get_text(" ", strip=True).rstrip(".")
        text = _extract_title(text_el, font_decoder).strip()
        shared_opts.append(f"{label}. {text}")

    material_lines = [stem_text] if stem_text else []
    if shared_opts:
        material_lines.append("共用备选答案：")
        material_lines.extend(shared_opts)
    material_text = "\n".join(material_lines)

    sub_items = div_tag.select(".B-answer-ct")
    if not sub_items:
        return [{
            "id": parent_qid,
            "display_num": parent_num,
            "title": stem_text or f"第 {parent_num} 题（共用选项题）",
            "options": "\n".join(shared_opts),
            "type": "unknown",
            "answerField": {f"answer{parent_qid}": "", f"answertype{parent_qid}": parent_type_code},
            "unsupported": True,
            "unsupported_reason": "未解析到共用选项子题",
        }]

    results: List[Dict[str, Any]] = []
    for idx, item in enumerate(sub_items, 1):
        tit = item.select_one(".B-tit")
        sub_num = _extract_display_number(tit, idx)
        display_num = f"{parent_num}.{sub_num}"
        sub_title = _LEADING_NUM_RE.sub("", _extract_title(tit, font_decoder)).strip() if tit else ""
        choice_labels = [
            str(span.get("choice_name") or "").strip().upper()
            for span in item.select(".B-answerCon > span[choice_name]")
            if str(span.get("choice_name") or "").strip()
        ]
        # 仅当子题存在可直接回填的命名表单字段时才允许自动回填，否则显式标记 unsupported
        named_input = item.find("input", attrs={"name": True})
        if named_input is not None:
            field_name = str(named_input.get("name"))
            entry: Dict[str, Any] = {
                "id": f"{parent_qid}.{sub_num}",
                "parent_id": parent_qid,
                "display_num": display_num,
                "title": sub_title,
                "options": "\n".join(shared_opts) if shared_opts else "\n".join(f"{c}. {c}" for c in choice_labels),
                "type": "single",
                "material": material_text,
                "answerField": {field_name: str(named_input.get("value") or "")},
                "primaryAnswerKey": field_name,
            }
            if stem_images:
                entry["_image_context"] = {"title": f"{material_text}\n{sub_title}", "options": entry["options"], "urls": list(stem_images)}
            results.append(entry)
        else:
            results.append({
                "id": f"{parent_qid}.{sub_num}",
                "parent_id": parent_qid,
                "display_num": display_num,
                "title": sub_title,
                "options": "\n".join(shared_opts),
                "type": "single",
                "material": material_text,
                "answerField": {},
                "unsupported": True,
                "unsupported_reason": "共用选项题缺少可安全回填的表单字段，需人工补答",
            })
    return results


def _process_dowork_question(div_tag, font_decoder=None, *, seq_index: int = 1) -> List[Dict[str, Any]]:
    """解析 /mooc-ans/mooc2/work/dowork 中的单个题目容器，返回题目列表（复合题会展开为子题）。"""
    question_id = str(div_tag.attrs.get("data") or "").strip()
    if not question_id:
        id_attr = str(div_tag.attrs.get("id") or "")
        match = re.search(r"(\d+)$", id_attr)
        question_id = match.group(1) if match else str(seq_index)

    type_input = (
        div_tag.find("input", attrs={"name": f"answertype{question_id}"})
        or div_tag.find("input", attrs={"name": f"type{question_id}"})
    )
    q_type_code = str(type_input.get("value") or "").strip() if type_input is not None else ""
    type_name = str(div_tag.attrs.get("typename") or "").strip()
    if not type_name:
        meta_el = div_tag.select_one(".mark_name .colorShallow, h3 .colorShallow")
        if meta_el is not None:
            type_name = meta_el.get_text(" ", strip=True)

    title_el = div_tag.select_one(".mark_name") or div_tag.find("h3")
    display_num = _extract_display_number(title_el, seq_index)
    q_title, raw_title, stem_images = _strip_meta_and_extract_stem(
        div_tag, title_el, ".colorShallow", font_decoder,
    )

    # 1. 阅读理解 / 共享材料子题
    if div_tag.select_one(".readComprehensionQues") is not None:
        return _process_dowork_reading(
            div_tag,
            question_id,
            display_num,
            q_type_code or "15",
            q_title,
            raw_title,
            stem_images,
            font_decoder=font_decoder,
        )

    # 2. 共用备选答案（.B-info）
    if div_tag.select_one(".B-info") is not None:
        return _process_dowork_shared_options(
            div_tag,
            question_id,
            display_num,
            q_type_code,
            q_title,
            stem_images,
            font_decoder=font_decoder,
        )

    q_type = _get_question_type(q_type_code, type_name)
    answer_field, blank_fields = _collect_dowork_answer_fields(div_tag, question_id, q_type_code)

    q_options: List[str] = []
    raw_options: List[str] = []
    opt_images: List[str] = []
    matching_meta: Optional[Dict[str, Any]] = None

    if q_type == "matching":
        q_options, raw_options, opt_images, matching_meta = _extract_dowork_matching(div_tag, font_decoder)
    elif q_type in ("single", "multiple", "judgement"):
        option_selector = ".stem_answer .answerBg"
        if not div_tag.select(option_selector):
            option_selector = ".stem_answer > .hoverDiv"
        q_options, raw_options, opt_images = _extract_dowork_choices(div_tag, option_selector, q_type, font_decoder)

    all_images = [*stem_images, *opt_images]

    # 检测未支持或结构不完整的题型
    unsupported = False
    unsupported_reason = ""
    if q_type == "unknown":
        unsupported = True
        unsupported_reason = f"暂不支持的题型（{type_name or q_type_code or '未知'}）"
    elif q_type in ("single", "multiple") and not q_options:
        unsupported = True
        unsupported_reason = "选择题未解析到有效选项"
    elif q_type == "matching" and (not matching_meta or not matching_meta.get("group1") or not matching_meta.get("group2")):
        unsupported = True
        unsupported_reason = "连线题未解析到完整的两组选项"
    elif q_type == "completion":
        has_single_answer_input = any(
            k == f"answer{question_id}" for k in answer_field
        ) and (div_tag.find(["input", "textarea"], attrs={"name": f"answer{question_id}"}) is not None)
        if not blank_fields and not has_single_answer_input:
            unsupported = True
            unsupported_reason = "填空题未解析到可填写空位"

    # 针对简答/翻译等开放题，确定主回答表单字段名
    primary_key = f"answer{question_id}"
    if q_type in ("shortanswer", "translation"):
        named_textarea = div_tag.find("textarea", attrs={"name": True})
        if named_textarea is not None:
            ta_name = str(named_textarea.get("name") or "").strip()
            if ta_name:
                primary_key = ta_name
                answer_field.setdefault(ta_name, named_textarea.get_text() or "")
        elif div_tag.select_one(".uploadBox, input[type='file']") is not None:
            unsupported = True
            unsupported_reason = f"暂不支持的题型（{type_name or '附件上传题'}）"

    result: Dict[str, Any] = {
        "id": question_id,
        "display_num": display_num,
        "title": q_title,
        "options": "\n".join(q_options),
        "type": q_type,
        "answerField": answer_field,
        "primaryAnswerKey": primary_key,
    }
    if blank_fields:
        result["blankFields"] = blank_fields
        result["blankCount"] = len(blank_fields)
    if matching_meta is not None:
        result["matchingMeta"] = matching_meta
    if unsupported:
        result["unsupported"] = True
        result["unsupported_reason"] = unsupported_reason
    if all_images:
        result["_image_context"] = {
            "title": raw_title,
            "options": "\n".join(raw_options),
            "urls": all_images,
        }
    return [result]


_BLANK_GAP_RE = re.compile(r"\s{2,}")
_BLANK_MIXED_RE = re.compile(r"[;；,，\n|]+|\s{2,}")
_BLANK_EDGE_CHARS = ";；,，| \t\r\n\u3000"


def split_blanks(answer: Any, n: int) -> List[str]:
    """按分隔符强度层级拆分多空填空题答案，避免误切数字千分位、C#/F# 或英文短语。

    分隔符优先级（强 -> 弱）：``\\n`` > ``;；`` > ``|`` > ``\\s{2,}`` > ``,，`` > ``#`` > ``、``
    （仅当所有词均含中文时才允许按单空格拆分，避免 ``"New York"`` 被拆坏）。
    """
    if isinstance(answer, list):
        items = [str(item).strip() for item in answer if item is not None and str(item).strip()]
        if n <= 1:
            return [items[0] if items else ""]
        out = items[:n]
        if len(out) < n:
            out.extend([""] * (n - len(out)))
        return out

    text = str(answer or "").strip()
    if n <= 1:
        return [text]

    if text.startswith("[") and text.endswith("]"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list) and all(isinstance(v, (str, int, float)) for v in parsed):
                items = [str(v).strip() for v in parsed if str(v).strip()]
                if items:
                    out = items[:n]
                    if len(out) < n:
                        out.extend([""] * (n - len(out)))
                    return out
        except (ValueError, TypeError):
            pass

    def _clean_parts(raw_parts: List[str]) -> List[str]:
        cleaned_list: List[str] = []
        for item in raw_parts:
            cleaned = item.strip(_BLANK_EDGE_CHARS)
            if cleaned:
                cleaned_list.append(cleaned)
        return cleaned_list

    def _by_chars(seps: str) -> List[str]:
        pattern = "[" + re.escape(seps) + "]"
        return _clean_parts(re.split(pattern, text))

    strong_candidates = [
        _by_chars("\n"),
        _by_chars(";；"),
        _by_chars("|"),
        _clean_parts(_BLANK_GAP_RE.split(text)),
    ]
    strong = next((parts for parts in strong_candidates if len(parts) > 1), None)
    weak = strong is None

    commas = _by_chars(",，")
    mixed = _clean_parts(_BLANK_MIXED_RE.split(text))

    # "C#, F#" / "C#，F#": 此时 "#" 是词本身的一部分，不能当作分隔符
    raw_hash = [p for p in text.split("#") if p.strip()]
    hash_is_word = (
        text.startswith("#")
        or text.endswith("#")
        or any(p[0] in ("，", ",", "、", " ") for p in raw_hash)
    )
    hash_parts = _clean_parts(raw_hash) if (weak and not hash_is_word) else []

    stops = _by_chars("、") if (weak and len(mixed) < n) else []

    raw_words = _by_chars(" \u3000\t")
    words = (
        raw_words
        if len(mixed) < 2 and raw_words and all(any("\u4e00" <= ch <= "\u9fff" for ch in w) for w in raw_words)
        else []
    )

    more = [strong or [], commas]
    exact = [more[0], more[1], mixed, hash_parts, stops, words]
    first_candidate = next((p for p in more if len(p) > 1), None)
    first_over = first_candidate if (first_candidate is not None and len(first_candidate) > n) else None

    found: Optional[List[str]] = None
    if first_over is not None and not weak:
        found = first_over
    if found is None:
        for idx, parts in enumerate(exact):
            if len(parts) == n and (weak or idx != 1):
                found = parts
                break
    if found is None and first_over is not None:
        found = first_over
    if found is None:
        found = next((p for p in (mixed, hash_parts, stops, words) if len(p) > 1), None)
    if found is None:
        found = [text]

    result = list(found[:n])
    if len(result) < n:
        result.extend([""] * (n - len(result)))
    return result


def build_completion_answer_fields(
    question: Dict[str, Any],
    answer: str,
    *,
    blank_count: Optional[int] = None,
) -> Dict[str, str]:
    """构造填空题的 ``answerEditor<qid><1..n>`` 与 ``tiankongsize<qid>`` 表单字段。"""
    qid = str(question.get("id") or "").strip()
    if not qid:
        return {}
    count = blank_count
    if count is None:
        raw_count = question.get("blankCount")
        if isinstance(raw_count, int) and raw_count > 0:
            count = raw_count
        else:
            blank_fields = question.get("blankFields")
            if isinstance(blank_fields, list) and blank_fields:
                count = len(blank_fields)
            else:
                answer_field = question.get("answerField") or {}
                editor_prefix = f"answerEditor{qid}"
                underscore_prefix = f"answer{qid}_"
                detected = [
                    k for k in answer_field
                    if isinstance(k, str)
                    and (
                        (k.startswith(editor_prefix) and k[len(editor_prefix):].isdigit())
                        or (k.startswith(underscore_prefix) and k[len(underscore_prefix):].isdigit())
                    )
                ]
                count = len(detected) if detected else 1
    n = max(1, int(count))
    parts = split_blanks(answer, n) if str(answer or "").strip() else [""] * n
    fields: Dict[str, str] = {}
    for idx, part in enumerate(parts, 1):
        fields[f"answerEditor{qid}{idx}"] = part
    fields[f"tiankongsize{qid}"] = str(n)
    return fields


def _extract_title(element, font_decoder=None) -> str:
    """提取标题内容，支持解码加密字体与内联 LaTeX 公式"""
    if not element:
        return ""
        
    # 收集元素中的所有文本、内联 LaTeX 公式和图片
    content = []

    def _walk(node):
        for item in getattr(node, "children", ()):
            if isinstance(item, (Comment, ProcessingInstruction, Declaration, Doctype)):
                continue
            if isinstance(item, NavigableString):
                content.append(item.string or "")
                continue
            latex = extract_latex_formula(item)
            if latex:
                content.append(f"[公式: {latex}]")
                continue
            if item.name == "img":
                img_url = item.get("src", "")
                # 如果启用了本地 OCR，则尝试将图片转换为接近 LaTeX 的文本表达
                ocr_text = _ocr_image_to_text(img_url)
                if ocr_text:
                    content.append(f"[公式: {ocr_text}]")
                else:
                    content.append(f'<img src="{img_url}">')
            else:
                _walk(item)

    top_latex = extract_latex_formula(element)
    if top_latex:
        content.append(f"[公式: {top_latex}]")
    else:
        _walk(element)

    raw_content = "".join(content)
    cleaned_content = raw_content.replace("\r", "").replace("\t", "").replace("\n", "")
    
    # 如果有字体解码器，进行解码
    if font_decoder:
        return font_decoder.decode(cleaned_content)
    
    return cleaned_content

def _extract_choices(element, font_decoder=None) -> str:
    """提取选项内容，支持解码加密字体与内联 LaTeX 公式"""
    if not element:
        return ""
        
    # 提取aria-label属性值作为选项，解决#474
    choice = element.get("aria-label") or element.get_text()
    image_text, image_urls, has_latex = extract_image_text_with_meta(element)
    if image_urls or has_latex:
        choice = image_text
    if not choice:
        return ""

    cleaned_content = re.sub(r"[\r\t\n]", "", choice)

    if font_decoder:
        cleaned_content = font_decoder.decode(cleaned_content)

    cleaned_content = cleaned_content.strip()
    if cleaned_content.endswith("选择"):
        cleaned_content = cleaned_content[:-2].rstrip()

    return cleaned_content
