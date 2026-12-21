# -*- coding: utf-8 -*-
import json
import time
from urllib.parse import urlencode

from api.logger import logger, truncated

from api.config import GlobalConst as gc


def _is_live_finish_success(text: str) -> bool:
    """判断直播时长提交接口响应是否成功（兼容旧纯文本与新 JSON 格式）。"""
    cleaned = str(text or "").strip()
    if cleaned == "@success":
        return True
    try:
        payload = json.loads(cleaned)
    except (ValueError, TypeError):
        return False
    if not isinstance(payload, dict):
        return False
    if str(payload.get("legacy") or "").strip() == "@success":
        return True
    result = payload.get("result")
    data = payload.get("data")
    if result in (1, "1", True) and (not isinstance(data, dict) or data.get("accepted") is not False):
        return True
    return False


class Live:
    def __init__(self, attachment: dict, defaults: dict, course_id: str, session):
        self.attachment = attachment
        self.defaults = defaults  # 包含用户ID、课程ID等信息
        self.course_id = course_id  # 课程ID
        self.session = session
        self.name = self.attachment.get("property", {}).get("title", "未知直播")  # 直播名称
        self.headers = gc.HEADERS.copy()
        self.headers.update({
            "Referer": "https://mooc1.chaoxing.com/ananas/modules/live/index.html?v=2022-1214-1139"
        })

    def do_finish(self):
        """提交直播观看时长（核心方法）"""
        # 从直播信息中提取关键参数
        stream_name = self.attachment.get("property", {}).get("streamName")
        vdoid = self.attachment.get("property", {}).get("vdoid")
        user_id = self.defaults.get("userid")
        
        if not all([stream_name, vdoid, user_id]):
            logger.error("缺少直播必要参数，无法提交时长")
            return False
        
        # 构造时长记录请求URL（超星直播时长记录接口）；附件参数需转义后拼接
        query = urlencode({
            "streamName": stream_name, "vdoid": vdoid, "userId": user_id,
            "isStart": 0, "t": int(time.time() * 1000), "courseId": self.course_id,
        })
        url = f"https://zhibo.chaoxing.com/saveTimePc?{query}"
        
        # 发送请求记录时长
        session = self.session
        try:
            response = session.get(url, headers=self.headers, timeout=10)
            response.raise_for_status()
            if _is_live_finish_success(response.text):
                logger.debug("直播时长提交响应: {}", truncated(response.text, limit=500))
                return True
            logger.debug("直播时长提交未成功，响应摘要: {}", truncated(response.text, limit=500))
            return False
        except Exception as e:
            logger.error(f"提交直播时长失败: {str(e)}")
            return False

    def get_status(self) -> dict|None:
        """获取直播状态（总时长等信息）"""
        live_id = self.attachment.get("property", {}).get("liveId")
        user_id = self.defaults.get("userid")
        clazz_id = self.defaults.get("clazzId")
        knowledge_id = self.defaults.get("knowledgeid")
        
        if not all([live_id, user_id, clazz_id, knowledge_id]):
            logger.error("缺少直播状态查询必要参数")
            return None
        
        # 构造直播状态请求URL
        query = urlencode({
            "liveid": live_id, "userid": user_id, "clazzid": clazz_id,
            "knowledgeid": knowledge_id, "courseid": self.course_id,
            "jobid": self.attachment.get("property", {}).get("_jobid", ""), "ut": "s",
        })
        status_url = f"https://mooc1.chaoxing.com/ananas/live/liveinfo?{query}"
        
        # 发送请求并解析状态（包含总时长）
        session = self.session
        try:
            response = session.get(status_url, headers=self.headers, timeout=10)
            response.raise_for_status()
            return json.loads(response.text)  # 返回包含总时长的状态字典
        except Exception as e:
            logger.error(f"获取直播状态失败: {str(e)}")
            return None
