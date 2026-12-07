# -*- coding: utf-8 -*-
"""Helpers for resolving a Chaoxing account's display name (real name / nickname)."""

from __future__ import annotations

import re
from typing import Iterable, Optional

from bs4 import BeautifulSoup
import requests
from requests.exceptions import RequestException

from api.logger import logger

ACCOUNT_MANAGE_URL = "https://passport2.chaoxing.com/mooc/accountManage"
PORTAL_BASE_URL = "https://i.chaoxing.com/base"
PROFILE_TIMEOUT = 5

_LOGIN_PAGE_MARKERS = ("passport2.chaoxing.com/login", "fanyalogin")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_PLACEHOLDER_NAMES = frozenset({
    "登录",
    "请登录",
    "未登录",
    "超星学习通",
    "账号管理",
    "个人信息",
})

_ACCOUNT_MANAGE_SELECTORS = (
    "#messageName",
    ".messageName",
    'input[name="realname"]',
    "#realname",
    "#userName",
    ".user-name",
    ".userName",
)

_PORTAL_BASE_SELECTORS = (
    "p.personalName",
    ".personalName",
    "#messageName",
    ".messageName",
    "#userName",
    ".user-name",
    ".userName",
)


def _response_html(resp) -> str:
    content = getattr(resp, "content", None)
    encoding = getattr(resp, "encoding", None)
    if isinstance(content, (bytes, bytearray)) and content and (
        not encoding or str(encoding).lower() in ("iso-8859-1", "latin-1", "latin1")
    ):
        return bytes(content).decode("utf-8", errors="replace")
    text = getattr(resp, "text", "")
    return text if isinstance(text, str) else ""


def sanitize_display_name(raw: Optional[str]) -> str:
    """Normalize and validate an extracted Chaoxing display name."""
    if not isinstance(raw, str):
        return ""
    if _CONTROL_CHAR_RE.search(raw):
        return ""
    cleaned = " ".join(raw.split()).strip()
    if not cleaned or len(cleaned) > 64 or cleaned in _PLACEHOLDER_NAMES:
        return ""
    return cleaned


def _extract_name_from_html(html: str, selectors: Iterable[str]) -> str:
    if not html or any(marker in html for marker in _LOGIN_PAGE_MARKERS):
        return ""
    soup = BeautifulSoup(html, "html.parser")
    for selector in selectors:
        node = soup.select_one(selector)
        if node is None:
            continue
        if node.name == "input":
            candidate = sanitize_display_name(node.get("value"))
        else:
            candidate = sanitize_display_name(node.get_text(" ", strip=True))
            if not candidate:
                candidate = sanitize_display_name(node.get("title"))
        if candidate:
            return candidate
    return ""


def fetch_account_display_name(session: requests.Session, *, timeout: float = PROFILE_TIMEOUT) -> str:
    """Best-effort lookup of the logged-in Chaoxing user's display name.

    Tries the lightweight passport2 account management page first, then falls
    back to the personal portal base page. Never raises on network or parse
    failures so login is never blocked by profile lookup errors.
    """
    if session is None:
        return ""
    endpoints = (
        (ACCOUNT_MANAGE_URL, _ACCOUNT_MANAGE_SELECTORS, {"Referer": "https://i.chaoxing.com/"}),
        (PORTAL_BASE_URL, _PORTAL_BASE_SELECTORS, {"Referer": "https://i.chaoxing.com/"}),
    )
    for url, selectors, headers in endpoints:
        try:
            resp = session.get(url, headers=headers, timeout=timeout)
        except RequestException as exc:
            logger.debug("请求超星用户信息页 {} 失败: {}", url, exc)
            continue
        except Exception as exc:
            logger.debug("获取超星用户信息页 {} 异常: {}", url, exc)
            continue

        if getattr(resp, "status_code", 0) != 200:
            continue
        resp_url = str(getattr(resp, "url", "") or "")
        if "passport2.chaoxing.com/login" in resp_url:
            continue

        try:
            name = _extract_name_from_html(_response_html(resp), selectors)
        except Exception as exc:
            logger.debug("解析超星用户信息页 {} 失败: {}", url, exc)
            continue
        if name:
            return name
    return ""
