# -*- coding: utf-8 -*-
import json
import os
import tempfile
import threading
import time
from hashlib import sha256
from http.cookiejar import Cookie
from pathlib import Path

import requests
from loguru import logger

from api.config import GlobalConst as gc
from api.paths import data_dir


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


def save_cookies(session: requests.Session, account=None):
    with cookie_lock:
        path = _cookie_path(account)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=path.parent,
                                             prefix=path.name + '.', suffix='.tmp',
                                             delete=False) as stream:
                temporary = stream.name
                if account:
                    json.dump({'version': 1, 'cookies': [_serialize_cookie(cookie)
                                                        for cookie in session.cookies]},
                              stream, ensure_ascii=False)
                else:
                    stream.write(';'.join(f'{key}={value}' for key, value in session.cookies.items()))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            if temporary and os.path.exists(temporary):
                os.unlink(temporary)
        invalidate_cookie_verify_cache(account)


def use_cookies(account=None):
    with cookie_lock:
        path = _cookie_path(account)
        if not path.exists():
            return {}

        cookies = {}
        try:
            with path.open('r', encoding='utf-8') as f:
                if account:
                    data = json.load(f)
                    if isinstance(data, dict) and data.get('version') == 1 and isinstance(data.get('cookies'), list):
                        jar = requests.cookies.RequestsCookieJar()
                        for entry in data['cookies']:
                            cookie = Cookie(**entry)
                            if not cookie.domain:
                                cookie.domain = '.chaoxing.com'
                                cookie.domain_specified = True
                                cookie.domain_initial_dot = True
                            jar.set_cookie(cookie)
                        return jar
                    if isinstance(data, dict) and all(isinstance(k, str) and isinstance(v, str)
                                                      for k, v in data.items()):
                        return data
                    return {}
                buffer = f.read().strip()
                if not buffer:
                    return {}
                for item in buffer.split(";"):
                    item = item.strip()
                    if not item:
                        continue
                    parts = item.split("=", 1)
                    if len(parts) == 2:
                        cookies[parts[0]] = parts[1]
        except Exception as exc:
            logger.warning("读取 cookie 文件 {} 失败, 已按无 cookie 处理: {}", path, exc)
            return {}

        return cookies
