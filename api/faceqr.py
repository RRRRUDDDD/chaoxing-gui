# -*- coding: utf-8 -*-
"""超星视频人脸识别扫码验证协议层。

负责从课程页与学习页解析人脸验证所需的隐藏字段与生成凭据，
请求生成验证二维码 PNG，并轮询扫码验证状态。
"""
import base64
import re
from urllib.parse import quote

import requests

from api.privacy import redact, register_secret
from api.session import HTTP_TIMEOUT

MOOC1 = "https://mooc1.chaoxing.com"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

_HIDDEN_IDS = (
    "videoJobId",
    "chapterVideoObjectId",
    "collectionTime",
    "videoRandomCollectTime",
    "mid",
    "chapterIdid",
    "fcclazzIdQr",
    "fccourseIdQr",
    "fccpiQr",
    "faceBlockEnterVideoQr",
)


def parse_tree_enc(tree_html: str) -> str | None:
    match = re.search(r'var\s+enc\s*=\s*["\']([0-9a-fA-F]{32})["\']', tree_html)
    return match.group(1) if match else None


def parse_hidden(html: str, field_id: str) -> str:
    escaped_id = re.escape(field_id)
    for pattern in (
        rf'\bid=["\']{escaped_id}["\'][^>]*\bvalue=["\']([^"\']*)["\']',
        rf'\bvalue=["\']([^"\']*)["\'][^>]*\bid=["\']{escaped_id}["\']',
    ):
        match = re.search(pattern, html)
        if match:
            return match.group(1)
    return ""


def has_face_demand(study_html: str) -> bool:
    return parse_hidden(study_html, "videoCaptureGetQrStatuse") == "1"


def parse_study_tokens(study_html: str) -> dict | None:
    match = re.search(r"/qr/produce\?uuid=([\w-]+)&enc=([\w-]+)", study_html)
    if not match:
        return None
    produce_uuid = match.group(1)
    produce_enc = match.group(2)
    register_secret(produce_uuid)
    register_secret(produce_enc)
    tokens = {"produceUuid": produce_uuid, "produceEnc": produce_enc}
    tokens.update({field: parse_hidden(study_html, field) for field in _HIDDEN_IDS})
    return tokens


def fill_tokens_from_job(tokens: dict, job: dict, chapter_id: str) -> dict:
    result = dict(tokens)
    result["videoJobId"] = str(job.get("jobid", ""))
    result["chapterVideoObjectId"] = str(job.get("objectid", ""))
    result["collectionTime"] = result.get("collectionTime") or "0"
    result["videoRandomCollectTime"] = result.get("videoRandomCollectTime") or "0"
    result["mid"] = str(job.get("mid") or result.get("mid", ""))
    result["chapterIdid"] = str(chapter_id)
    return result


def produce_face_qr(session, tokens: dict) -> dict:
    produce_uuid = tokens["produceUuid"]
    produce_enc = tokens["produceEnc"]
    register_secret(produce_uuid)
    register_secret(produce_enc)

    try:
        response = session.get(
            f"{MOOC1}/mooc-ans/qr/produce",
            params={
                "uuid": produce_uuid,
                "enc": produce_enc,
                "clazzid": tokens["fcclazzIdQr"],
                "videojobid": tokens["videoJobId"],
                "chaptervideoobjectid": tokens["chapterVideoObjectId"],
                "videoCollectTime": tokens.get("collectionTime") or "0",
            },
            timeout=HTTP_TIMEOUT,
            allow_redirects=False,
        )
    except requests.RequestException as exc:
        raise RuntimeError(redact(f"二维码生成请求失败: {exc}")) from exc

    status_code = getattr(response, "status_code", 200)
    if isinstance(status_code, int) and status_code != 200:
        raise RuntimeError(redact(f"二维码生成请求失败: HTTP {status_code}"))

    try:
        data = response.json()
    except ValueError as exc:
        raise RuntimeError("二维码生成响应不是有效 JSON") from exc

    if not isinstance(data, dict) or not data.get("url"):
        raise RuntimeError("二维码生成响应缺少 URL")
    if not data.get("qrcContentEnc") or not data.get("newUuid") or not data.get("newEnc"):
        raise RuntimeError("二维码生成响应缺少状态凭据")

    register_secret(data["qrcContentEnc"])
    register_secret(data["newUuid"])
    register_secret(data["newEnc"])

    qr_url = (
        f"{MOOC1}/mooc-ans/phone/course/qrc?content={quote(data['url'], safe='%:/?')}"
        f"&enc={quote(data['qrcContentEnc'], safe='')}"
    )
    try:
        image_response = session.get(
            qr_url,
            timeout=HTTP_TIMEOUT,
            allow_redirects=False,
        )
        image_response.raise_for_status()
    except requests.RequestException as exc:
        raise RuntimeError(redact(f"二维码图片请求失败: {exc}")) from exc

    image_status = getattr(image_response, "status_code", 200)
    if isinstance(image_status, int) and image_status != 200:
        raise RuntimeError(redact(f"二维码图片请求失败: HTTP {image_status}"))

    image = image_response.content
    if not isinstance(image, (bytes, bytearray)) or not bytes(image).startswith(PNG_MAGIC):
        raise RuntimeError("二维码图片响应不是有效 PNG")

    return {
        "qr_base64": base64.b64encode(bytes(image)).decode("ascii"),
        "qr_content_url": str(data.get("url") or ""),
        "status_tokens": {
            "uuid": data.get("newUuid", ""),
            "enc": data.get("newEnc", ""),
            "clazzid": tokens["fcclazzIdQr"],
            "courseid": tokens["fccourseIdQr"],
            "cpi": tokens["fccpiQr"],
            "mid": tokens["mid"],
            "chapterId": tokens["chapterIdid"],
            "videoObjectId": tokens["chapterVideoObjectId"],
            "collectionTime": tokens.get("collectionTime") or "0",
            "videoRandomCollectTime": tokens.get("videoRandomCollectTime") or "0",
        },
    }


def poll_face_status(session, status_tokens: dict) -> dict:
    register_secret(status_tokens.get("uuid", ""))
    register_secret(status_tokens.get("enc", ""))
    try:
        response = session.get(
            f"{MOOC1}/mooc-ans/qr/getqrstatus",
            params={
                "uuid": status_tokens.get("uuid", ""),
                "enc": status_tokens.get("enc", ""),
                "clazzid": status_tokens.get("clazzid", ""),
                "courseid": status_tokens.get("courseid", ""),
                "cpi": status_tokens.get("cpi", ""),
                "collectionTime": status_tokens.get("collectionTime", ""),
                "mid": status_tokens.get("mid", ""),
                "videoObjectId": status_tokens.get("videoObjectId", ""),
                "videoRandomCollectTime": status_tokens.get("videoRandomCollectTime", ""),
                "chapterId": status_tokens.get("chapterId", ""),
            },
            timeout=HTTP_TIMEOUT,
            allow_redirects=False,
        )
    except requests.RequestException as exc:
        return {
            "done": False,
            "failed": True,
            "status": None,
            "code": None,
            "error": redact(str(exc)),
        }

    if response.status_code == 202:
        return {"done": True, "failed": False, "status": 202, "code": None}
    if response.status_code != 200:
        return {"done": False, "failed": True, "status": response.status_code, "code": None}
    try:
        data = response.json()
    except ValueError:
        return {"done": False, "failed": True, "status": response.status_code, "code": None}

    status = data.get("status") if isinstance(data, dict) else None
    code = data.get("code") if isinstance(data, dict) else None
    if status == 0:
        return {"done": False, "failed": False, "status": status, "code": code}
    if status == 1:
        return {"done": True, "failed": False, "status": status, "code": code}
    return {"done": False, "failed": True, "status": status, "code": code}
