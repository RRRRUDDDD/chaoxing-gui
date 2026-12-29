# -*- coding: utf-8 -*-
import enum
import json
import os
import tempfile
import threading
import time
from dataclasses import dataclass
from hashlib import sha256
from http.cookiejar import Cookie
from pathlib import Path
from typing import Callable

import requests
from loguru import logger

from api.config import GlobalConst as gc
from api.paths import data_dir
from api.privacy import redact
from api.secrets_store import (
    SecretDecryptionError,
    count_cookie_encryption_states as count_cookie_encryption_states,
    decrypt_secret,
    encrypt_secret,
    is_encrypted,
    is_encryption_enabled,
)


DEFAULT_COOKIE_VERIFY_URL = "https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata"
SSL_LOGIN_HINT = (
    "无法建立到超星的加密连接（SSL/TLS 错误）。常见原因是代理、VPN、抓包工具，"
    "或杀毒软件的“HTTPS 扫描 / 网页防护”拦截了连接，请关闭后再试；也请检查系统日期和时间是否正确。"
)
_TRANSIENT_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})
_TLS_ERROR_MARKERS = ("tls", "ssl", "certificate", "handshake", "unknownissuer", "cert_")


class CookieValidationStatus(str, enum.Enum):
    """Distinct outcomes when verifying persisted cookies against Chaoxing."""

    VALID = "valid"
    EXPIRED = "expired"
    NETWORK_ERROR = "network_error"
    TLS_ERROR = "tls_error"
    HTTP_ERROR = "http_error"


@dataclass(frozen=True)
class CookieValidationResult:
    """Structured result distinguishing expired cookies from transient network/TLS failures."""

    status: CookieValidationStatus
    error: str = ""
    status_code: int | None = None
    response_text: str = ""

    @property
    def ok(self) -> bool:
        return self.status == CookieValidationStatus.VALID

    @property
    def expired(self) -> bool:
        return self.status == CookieValidationStatus.EXPIRED

    @property
    def transient(self) -> bool:
        return self.status in {
            CookieValidationStatus.NETWORK_ERROR,
            CookieValidationStatus.TLS_ERROR,
            CookieValidationStatus.HTTP_ERROR,
        }


def is_tls_error(exc: BaseException | None) -> bool:
    """Return True when an exception indicates an encrypted TLS/SSL handshake failure."""
    if exc is None:
        return False
    if isinstance(exc, requests.exceptions.SSLError):
        return True
    cur: BaseException | None = exc
    seen: set[int] = set()
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, requests.exceptions.SSLError):
            return True
        name = type(cur).__name__.lower()
        if "ssl" in name or "tls" in name:
            return True
        text = str(cur).lower()
        if any(marker in text for marker in _TLS_ERROR_MARKERS):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def classify_request_error(exc: BaseException) -> tuple[CookieValidationStatus, str]:
    """Classify a request exception so offline/TLS issues are never misreported as expired cookies."""
    if is_tls_error(exc):
        return CookieValidationStatus.TLS_ERROR, SSL_LOGIN_HINT
    if isinstance(
        exc,
        (
            requests.exceptions.Timeout,
            requests.exceptions.ConnectionError,
            requests.exceptions.ChunkedEncodingError,
            OSError,
        ),
    ):
        return (
            CookieValidationStatus.NETWORK_ERROR,
            f"网络连接异常，无法校验登录状态，请检查网络后重试（{redact(exc)}）",
        )
    return (
        CookieValidationStatus.HTTP_ERROR,
        f"请求超星接口异常，请稍后重试（{redact(exc)}）",
    )


def _default_is_login_page(resp) -> bool:
    url = str(getattr(resp, "url", "") or "").lower()
    if "passport2.chaoxing.com" in url and ("login" in url or "fanyalogin" in url):
        return True
    text = str(getattr(resp, "text", "") or "").lower()
    return (
        "passport2.chaoxing.com/fanyalogin" in text
        or "passport2.chaoxing.com/login" in text
        or 'action="fanyalogin"' in text
        or "action='fanyalogin'" in text
    )


def validate_cookie_session(
    session: requests.Session,
    *,
    timeout: float = 8.0,
    url: str = DEFAULT_COOKIE_VERIFY_URL,
    is_login_page: Callable[[requests.Response], bool] | None = None,
) -> CookieValidationResult:
    """Validate session cookies while separating network/TLS errors from truly expired cookies."""
    cookies = getattr(session, "cookies", None)
    has_uid = False
    if cookies is not None:
        if isinstance(cookies, dict):
            has_uid = bool(cookies.get("_uid") or cookies.get("UID"))
        else:
            has_uid = any(
                getattr(cookie, "name", None) in {"_uid", "UID"} and getattr(cookie, "value", None)
                for cookie in cookies
            )
    if not has_uid:
        return CookieValidationResult(
            status=CookieValidationStatus.EXPIRED,
            error="cookies 已失效，请更新 cookies 或提供账号密码",
        )

    try:
        resp = session.post(
            url,
            data={"courseType": 1, "courseFolderId": 0, "query": "", "superstarClass": 0},
            timeout=timeout,
        )
    except requests.exceptions.RequestException as exc:
        status, message = classify_request_error(exc)
        logger.debug("Cookie validation transient failure ({}): {}", status.value, redact(exc))
        return CookieValidationResult(status=status, error=message)

    status_code = getattr(resp, "status_code", None)
    if status_code in _TRANSIENT_HTTP_STATUSES:
        return CookieValidationResult(
            status=CookieValidationStatus.HTTP_ERROR,
            status_code=status_code,
            error=f"超星服务暂时不可用（HTTP {status_code}），请稍后重试",
        )
    if status_code in (401, 403):
        return CookieValidationResult(
            status=CookieValidationStatus.EXPIRED,
            status_code=status_code,
            error="cookies 已失效，请更新 cookies 或提供账号密码",
        )
    if status_code != 200:
        return CookieValidationResult(
            status=CookieValidationStatus.HTTP_ERROR,
            status_code=status_code,
            error=f"超星登录态校验返回异常状态码（HTTP {status_code}），请稍后重试",
        )

    login_detector = is_login_page or _default_is_login_page
    if login_detector(resp):
        return CookieValidationResult(
            status=CookieValidationStatus.EXPIRED,
            status_code=status_code,
            error="cookies 已失效，请更新 cookies 或提供账号密码",
        )

    return CookieValidationResult(
        status=CookieValidationStatus.VALID,
        status_code=status_code,
        response_text=str(getattr(resp, "text", "") or ""),
    )


cookie_lock = threading.RLock()

COOKIE_VERIFY_CACHE_TTL_S = 60.0
_COOKIE_VERIFY_CACHE_MAX_ENTRIES = 128
_cookie_verify_lock = threading.RLock()
# (cookie_path_str, account_key, cookie_digest) -> verified_monotonic_ts
_cookie_verify_cache: dict[tuple[str, str, str], float] = {}


def _account_key(account=None) -> str:
    return str(account).strip() if account else ''


def cookie_jar_digest(cookies) -> str:
    """计算 Cookie 集合的稳定摘要，不存储或暴露明文 Cookie。"""
    if not cookies:
        return ''
    items: list[tuple[str, str, str, str]] = []
    if isinstance(cookies, dict):
        for name, value in cookies.items():
            items.append(('.chaoxing.com', '/', str(name), str(value)))
    else:
        for cookie in cookies:
            items.append((
                str(getattr(cookie, 'domain', '') or '.chaoxing.com'),
                str(getattr(cookie, 'path', '') or '/'),
                str(getattr(cookie, 'name', '')),
                str(getattr(cookie, 'value', '')),
            ))
    if not items:
        return ''
    items.sort()
    payload = json.dumps(items, ensure_ascii=False, separators=(',', ':'))
    return sha256(payload.encode('utf-8')).hexdigest()


def is_cookie_verified(
    account,
    cookies,
    *,
    ttl: float = COOKIE_VERIFY_CACHE_TTL_S,
    now: float | None = None,
) -> bool:
    digest = cookie_jar_digest(cookies)
    if not digest or ttl <= 0:
        return False
    acct = _account_key(account)
    key = (str(_cookie_path(account)), acct, digest)
    ts_now = time.monotonic() if now is None else now
    with _cookie_verify_lock:
        verified_at = _cookie_verify_cache.get(key)
        if verified_at is None:
            return False
        if ts_now - verified_at < ttl:
            return True
        _cookie_verify_cache.pop(key, None)
        return False


def record_cookie_verified(account, cookies, *, now: float | None = None) -> None:
    digest = cookie_jar_digest(cookies)
    if not digest:
        return
    acct = _account_key(account)
    path_str = str(_cookie_path(account))
    ts_now = time.monotonic() if now is None else now
    with _cookie_verify_lock:
        stale_keys = [k for k in _cookie_verify_cache if k[0] == path_str and k[1] == acct]
        for k in stale_keys:
            _cookie_verify_cache.pop(k, None)
        _cookie_verify_cache[(path_str, acct, digest)] = ts_now
        while len(_cookie_verify_cache) > _COOKIE_VERIFY_CACHE_MAX_ENTRIES:
            _cookie_verify_cache.pop(next(iter(_cookie_verify_cache)), None)


def invalidate_cookie_verify_cache(account=None) -> None:
    """清除 Cookie 验活短缓存；account 为 None 时清空全部。"""
    with _cookie_verify_lock:
        if account is None:
            _cookie_verify_cache.clear()
            return
        acct = _account_key(account)
        stale_keys = [k for k in _cookie_verify_cache if k[1] == acct]
        for k in stale_keys:
            _cookie_verify_cache.pop(k, None)


def _serialize_cookie(cookie):
    fields = ('version', 'name', 'value', 'port', 'port_specified', 'domain',
              'domain_specified', 'domain_initial_dot', 'path', 'path_specified',
              'secure', 'expires', 'discard', 'comment', 'comment_url', 'rfc2109')
    result = {field: getattr(cookie, field) for field in fields}
    result['rest'] = dict(cookie._rest)
    return result


def _cookie_path(account=None):
    legacy = Path(data_dir()) / gc.COOKIES_PATH
    if account:
        account_key = sha256(str(account).strip().encode('utf-8')).hexdigest()
        return legacy.parent / '.cookies' / f'{account_key}.json'
    return legacy


def _cookies_base_dir() -> Path:
    return (Path(data_dir()) / gc.COOKIES_PATH).parent


def save_cookies(session: requests.Session, account=None, *, encrypt: bool | None = None):
    with cookie_lock:
        path = _cookie_path(account)
        base_dir = _cookies_base_dir()
        should_encrypt = (
            is_encryption_enabled(data_dir_path=base_dir)
            if encrypt is None
            else bool(encrypt)
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=path.parent,
                                             prefix=path.name + '.', suffix='.tmp',
                                             delete=False) as stream:
                temporary = stream.name
                if account:
                    payload = {
                        'version': 1,
                        'cookies': [_serialize_cookie(cookie) for cookie in session.cookies],
                    }
                    if should_encrypt:
                        inner = json.dumps(payload, ensure_ascii=False)
                        envelope = {
                            'version': 1,
                            'encrypted': True,
                            'payload': encrypt_secret(inner, data_dir_path=base_dir),
                        }
                        json.dump(envelope, stream, ensure_ascii=False)
                    else:
                        json.dump(payload, stream, ensure_ascii=False)
                else:
                    raw = ';'.join(f'{key}={value}' for key, value in session.cookies.items())
                    if should_encrypt and raw:
                        stream.write(encrypt_secret(raw, data_dir_path=base_dir))
                    else:
                        stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)
        invalidate_cookie_verify_cache(account)


def _decode_cookie_payload(data, *, base_dir: Path):
    if isinstance(data, dict) and data.get('encrypted') is True and isinstance(data.get('payload'), str):
        decrypted_json = decrypt_secret(data['payload'], data_dir_path=base_dir)
        data = json.loads(decrypted_json)

    if isinstance(data, dict) and data.get('version') == 1 and isinstance(data.get('cookies'), list):
        jar = requests.cookies.RequestsCookieJar()
        for entry in data['cookies']:
            entry_copy = dict(entry)
            if isinstance(entry_copy.get('value'), str) and is_encrypted(entry_copy['value']):
                entry_copy['value'] = decrypt_secret(entry_copy['value'], data_dir_path=base_dir)
            cookie = Cookie(**entry_copy)
            if not cookie.domain:
                cookie.domain = '.chaoxing.com'
                cookie.domain_specified = True
                cookie.domain_initial_dot = True
            jar.set_cookie(cookie)
        return jar
    if isinstance(data, dict) and all(isinstance(k, str) and isinstance(v, str)
                                      for k, v in data.items()):
        return {
            k: decrypt_secret(v, data_dir_path=base_dir) if is_encrypted(v) else v
            for k, v in data.items()
        }
    return {}


def use_cookies(account=None):
    with cookie_lock:
        path = _cookie_path(account)
        if not path.exists():
            return {}

        base_dir = _cookies_base_dir()
        cookies = {}
        try:
            with path.open('r', encoding='utf-8') as f:
                buffer = f.read().strip()
            if not buffer:
                return {}
            if account:
                if is_encrypted(buffer):
                    buffer = decrypt_secret(buffer, data_dir_path=base_dir)
                data = json.loads(buffer)
                return _decode_cookie_payload(data, base_dir=base_dir)
            if is_encrypted(buffer):
                buffer = decrypt_secret(buffer, data_dir_path=base_dir)
            for item in buffer.split(";"):
                item = item.strip()
                if not item:
                    continue
                parts = item.split("=", 1)
                if len(parts) == 2:
                    val = parts[1]
                    if is_encrypted(val):
                        val = decrypt_secret(val, data_dir_path=base_dir)
                    cookies[parts[0]] = val
        except SecretDecryptionError as exc:
            logger.warning("解密 cookie 文件 {} 失败, 已按无 cookie 处理: {}", path, redact(exc))
            return {}
        except Exception as exc:
            logger.warning("读取 cookie 文件 {} 失败, 已按无 cookie 处理: {}", path, redact(exc))
            return {}

        return cookies
