# -*- coding: utf-8 -*-
"""Chaoxing QR code login session manager.

Chaoxing binds each QR code (`uuid` / `enc`) to the HTTP session cookies issued
by `passport2.chaoxing.com/login` ("服务端会话归属校验"). Keeping the
`requests.Session`, `uuid`, and `enc` purely server-side behind an opaque
`qr_token` preserves session affinity while ensuring `enc` never reaches the
renderer.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
import secrets
import threading
import time
from typing import Callable, Optional

from bs4 import BeautifulSoup
import requests
from requests.adapters import HTTPAdapter
from requests.exceptions import RequestException
from urllib3.util.retry import Retry

from api.account_profile import fetch_account_display_name, sanitize_display_name
from api.config import GlobalConst as gc
from api.cookies import invalidate_cookie_verify_cache, save_cookies
from api.logger import logger
from api.privacy import register_secret
from api.session import HTTP_TIMEOUT


LOGIN_PAGE_URL = "https://passport2.chaoxing.com/login?fid=&newversion=true&refer=https%3A%2F%2Fi.chaoxing.com"
CREATE_QR_URL = "https://passport2.chaoxing.com/createqr"
AUTH_STATUS_URL = "https://passport2.chaoxing.com/getauthstatus/v2"
COURSE_LIST_URL = "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata"
_LOGIN_PAGE_MARKERS = ("passport2.chaoxing.com", "fanyalogin")

QR_SESSION_TTL_SECONDS = 180
MAX_QR_SESSIONS = 32
_ALLOWED_IMAGE_MIMES = frozenset({"image/jpeg", "image/png", "image/gif", "image/webp"})


class QrLoginError(RuntimeError):
    """Raised when the upstream QR login flow cannot be initialized or polled."""


@dataclass
class _QrSessionEntry:
    token: str
    session: requests.Session
    uuid: str
    enc: str
    double_factor: str
    forbid_other: str
    created_at: float
    expires_at: float
    qr_image_bytes: bytes = b""
    qr_image_mime: str = "image/png"
    nickname: str = ""
    uid: str = ""
    lock: threading.Lock = field(default_factory=threading.Lock)
    closed: bool = False

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.session.close()
        except Exception as exc:
            logger.debug("关闭扫码登录会话失败: {}", exc)


def _new_qr_http_session() -> requests.Session:
    session = requests.Session()
    retries = Retry(
        total=1,
        connect=1,
        read=0,
        status=1,
        status_forcelist=(502, 503, 504),
        allowed_methods=frozenset({"GET", "HEAD"}),
        backoff_factor=0.2,
        respect_retry_after_header=False,
    )
    for scheme in ("https://", "http://"):
        session.mount(scheme, HTTPAdapter(max_retries=retries))
    session.headers.clear()
    session.headers.update(gc.HEADERS)
    return session


def _extract_input_value(soup: BeautifulSoup, element_id: str, default: str = "") -> str:
    node = soup.find("input", id=element_id)
    if node is None:
        return default
    value = node.get("value")
    return value.strip() if isinstance(value, str) else default


def _extract_cookie_uid(session: requests.Session) -> Optional[str]:
    for name in ("_uid", "UID"):
        values = {
            cookie.value
            for cookie in session.cookies
            if cookie.name == name and cookie.value
        }
        if len(values) == 1:
            return next(iter(values))
        if len(values) > 1:
            return None
    return None


def _detect_image_mime(content: bytes, content_type: str) -> Optional[str]:
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if content.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp"
    mime = (content_type or "").split(";", 1)[0].strip().lower()
    if mime in _ALLOWED_IMAGE_MIMES:
        return mime
    if mime == "image/jpg":
        return "image/jpeg"
    return None


def _validate_authenticated_session(session: requests.Session) -> bool:
    """Confirm the issued cookies can access Chaoxing's course endpoint."""
    try:
        resp = session.post(
            COURSE_LIST_URL,
            data={"courseType": 1, "courseFolderId": 0, "query": "", "superstarClass": 0},
            timeout=8,
        )
    except RequestException as exc:
        logger.debug("扫码登录后校验会话请求失败: {}", exc)
        return False

    if resp.status_code != 200:
        return False
    if "passport2.chaoxing.com" in resp.url or any(marker in resp.text for marker in _LOGIN_PAGE_MARKERS):
        return False
    return True


def qr_account_username(uid: str) -> str:
    return f"UID:{uid}"


class QrLoginManager:
    """Thread-safe bounded store for active QR login sessions."""

    def __init__(
        self,
        *,
        ttl_seconds: float = QR_SESSION_TTL_SECONDS,
        max_sessions: int = MAX_QR_SESSIONS,
        clock: Callable[[], float] = time.monotonic,
        session_factory: Callable[[], requests.Session] = _new_qr_http_session,
        save_cookies_fn: Callable[[requests.Session, Optional[str]], None] = save_cookies,
        validate_session_fn: Callable[[requests.Session], bool] = _validate_authenticated_session,
        fetch_display_name_fn: Callable[[requests.Session], str] = fetch_account_display_name,
    ):
        self._ttl_seconds = float(ttl_seconds)
        self._max_sessions = max(1, int(max_sessions))
        self._clock = clock
        self._session_factory = session_factory
        self._save_cookies = save_cookies_fn
        self._validate_session = validate_session_fn
        self._fetch_display_name = fetch_display_name_fn
        self._lock = threading.Lock()
        self._sessions: dict[str, _QrSessionEntry] = {}

    def _evict_expired_locked(self, now: float) -> list[_QrSessionEntry]:
        expired_tokens = [
            token for token, entry in self._sessions.items()
            if entry.expires_at <= now or entry.closed
        ]
        evicted = [self._sessions.pop(token) for token in expired_tokens]
        while len(self._sessions) >= self._max_sessions:
            oldest_token = next(iter(self._sessions))
            evicted.append(self._sessions.pop(oldest_token))
        return evicted

    def _close_entries(self, entries: list[_QrSessionEntry]) -> None:
        for entry in entries:
            with entry.lock:
                entry.close()

    def _remove_entry(self, token: str) -> Optional[_QrSessionEntry]:
        with self._lock:
            return self._sessions.pop(token, None)

    def create_session(self) -> dict:
        session = self._session_factory()
        try:
            page_resp = session.get(LOGIN_PAGE_URL, timeout=HTTP_TIMEOUT)
            page_resp.raise_for_status()
            soup = BeautifulSoup(page_resp.text, "html.parser")
            uuid = _extract_input_value(soup, "uuid")
            enc = _extract_input_value(soup, "enc")
            double_factor = _extract_input_value(soup, "doubleFactorLogin", "0") or "0"
            forbid_other = _extract_input_value(soup, "forbidotherlogin", "0") or "0"
            if not uuid or not enc:
                raise QrLoginError("未能从超星登录页获取二维码参数，请稍后重试")

            register_secret(enc)

            qr_resp = session.get(
                CREATE_QR_URL,
                params={"uuid": uuid, "fid": "-1"},
                headers={"Referer": LOGIN_PAGE_URL},
                timeout=HTTP_TIMEOUT,
            )
            qr_resp.raise_for_status()
            mime = _detect_image_mime(qr_resp.content, qr_resp.headers.get("Content-Type", ""))
            if not mime or not qr_resp.content:
                raise QrLoginError("获取登录二维码图片失败，请稍后重试")

            encoded = base64.b64encode(qr_resp.content).decode("ascii")
            qr_image = f"data:{mime};base64,{encoded}"
        except QrLoginError:
            session.close()
            raise
        except RequestException as exc:
            session.close()
            logger.warning("获取超星登录二维码网络异常: {}", exc)
            raise QrLoginError("连接超星登录服务失败，请检查网络后重试") from exc
        except Exception as exc:
            session.close()
            logger.warning("生成超星登录二维码失败: {}", exc)
            raise QrLoginError("获取登录二维码失败，请稍后重试") from exc

        now = self._clock()
        token = secrets.token_urlsafe(24)
        register_secret(token)
        entry = _QrSessionEntry(
            token=token,
            session=session,
            uuid=uuid,
            enc=enc,
            double_factor=double_factor,
            forbid_other=forbid_other,
            created_at=now,
            expires_at=now + self._ttl_seconds,
            qr_image_bytes=bytes(qr_resp.content),
            qr_image_mime=mime,
        )
        with self._lock:
            evicted = self._evict_expired_locked(now)
            self._sessions[token] = entry
        self._close_entries(evicted)

        return {
            "qr_token": token,
            "qr_image": qr_image,
            "expires_in": int(self._ttl_seconds),
        }

    def get_qr_image(self, token: str) -> Optional[tuple[bytes, str]]:
        """Return cached raw QR image bytes and MIME type for an active non-expired session."""
        if not isinstance(token, str) or not token.strip() or len(token) > 128:
            return None
        cleaned = token.strip()
        now = self._clock()
        with self._lock:
            entry = self._sessions.get(cleaned)
            if entry is None or entry.closed or entry.expires_at <= now or not entry.qr_image_bytes:
                return None
            return entry.qr_image_bytes, entry.qr_image_mime or "image/png"

    def poll_session(self, token: str) -> dict:
        if not isinstance(token, str) or not token.strip() or len(token) > 128:
            raise ValueError("qr_token 参数无效")
        token = token.strip()

        now = self._clock()
        with self._lock:
            expired_tokens = [
                key for key, item in self._sessions.items()
                if item.expires_at <= now or item.closed
            ]
            evicted = [self._sessions.pop(key) for key in expired_tokens]
            entry = self._sessions.get(token)
        self._close_entries(evicted)

        if entry is None:
            return {"state": "expired", "msg": "二维码已失效，请点击刷新"}

        with entry.lock:
            if entry.closed or entry.expires_at <= self._clock():
                self._remove_entry(token)
                entry.close()
                return {"state": "expired", "msg": "二维码已失效，请点击刷新"}

            try:
                resp = entry.session.post(
                    AUTH_STATUS_URL,
                    data={
                        "enc": entry.enc,
                        "uuid": entry.uuid,
                        "doubleFactorLogin": entry.double_factor,
                        "forbidotherlogin": entry.forbid_other,
                    },
                    headers={
                        "Referer": LOGIN_PAGE_URL,
                        "X-Requested-With": "XMLHttpRequest",
                    },
                    timeout=HTTP_TIMEOUT,
                )
                resp.raise_for_status()
                result = resp.json()
                if not isinstance(result, dict):
                    raise ValueError("unexpected response payload")
            except RequestException as exc:
                logger.debug("轮询超星扫码状态网络异常: {}", exc)
                raise QrLoginError("检查扫码状态超时，正在重试") from exc
            except ValueError as exc:
                logger.warning("超星扫码状态返回格式异常: {}", exc)
                raise QrLoginError("扫码状态返回异常，请稍后重试") from exc

            if result.get("status") is True:
                return self._finalize_confirmed_locked(entry, result)

            status_type = str(result.get("type") or "").strip()
            message = str(result.get("mes") or "").strip()

            if status_type == "3":
                return {"state": "waiting", "msg": "请使用学习通 APP 扫描二维码"}

            if status_type == "4":
                nickname = str(result.get("nickname") or "").strip()
                uid = str(result.get("uid") or "").strip()
                if nickname:
                    entry.nickname = nickname
                if uid:
                    entry.uid = uid
                    register_secret(uid)
                return {
                    "state": "scanned",
                    "msg": "已扫描，请在手机端确认登录",
                    "nickname": entry.nickname,
                    "uid": entry.uid,
                }

            if status_type == "2" or "失效" in message or "过期" in message:
                self._remove_entry(token)
                entry.close()
                return {"state": "expired", "msg": message or "二维码已失效，请点击刷新"}

            if status_type == "6" or "取消" in message:
                self._remove_entry(token)
                entry.close()
                return {"state": "cancelled", "msg": message or "已在手机端取消登录，请重新扫码"}

            if status_type == "7":
                self._remove_entry(token)
                entry.close()
                return {"state": "error", "msg": message or "扫码登录失败，请重新获取二维码"}

            # Unknown non-terminal status: keep session alive unless server explicitly rejected it.
            return {"state": "waiting", "msg": message or "请使用学习通 APP 扫描二维码"}

    def _finalize_confirmed_locked(self, entry: _QrSessionEntry, result: dict) -> dict:
        self._remove_entry(entry.token)
        try:
            if result.get("containTwoFactorLogin"):
                return {
                    "state": "error",
                    "msg": "该账号已开启双因素验证，暂不支持扫码直接登录，请改用账号密码或先在学习通网页完成验证",
                }

            for value in entry.session.cookies.values():
                register_secret(value)

            uid = _extract_cookie_uid(entry.session)
            if not uid:
                return {
                    "state": "error",
                    "msg": "扫码登录成功但未获取到有效会话，请刷新二维码重试",
                }

            if not self._validate_session(entry.session):
                return {
                    "state": "error",
                    "msg": "扫码登录会话校验未通过，请刷新二维码重试",
                }

            username = qr_account_username(uid)
            display_name = sanitize_display_name(entry.nickname)
            if not display_name:
                try:
                    display_name = sanitize_display_name(self._fetch_display_name(entry.session))
                except Exception as exc:
                    logger.debug("扫码登录后获取用户名失败: {}", exc)
                    display_name = ""
            register_secret(uid)
            register_secret(username)
            self._save_cookies(entry.session, username)
            invalidate_cookie_verify_cache(username)
            logger.info("扫码登录成功...")
            return {
                "state": "confirmed",
                "msg": "登录成功",
                "username": username,
                "uid": uid,
                "nickname": display_name,
                "display_name": display_name,
            }
        finally:
            entry.close()

    def cancel_session(self, token: str) -> bool:
        if not isinstance(token, str) or not token.strip() or len(token) > 128:
            raise ValueError("qr_token 参数无效")
        entry = self._remove_entry(token.strip())
        if entry is None:
            return False
        with entry.lock:
            entry.close()
        return True

    def close_all(self) -> None:
        with self._lock:
            entries = list(self._sessions.values())
            self._sessions.clear()
        self._close_entries(entries)
