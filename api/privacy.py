"""Shared redaction for logs, notifications and public task errors."""

from collections import OrderedDict
from collections.abc import Mapping
import re
import threading
from urllib.parse import urlsplit

_SECRETS_LIMIT = 512
_ACCOUNT_SECRETS_LIMIT = 64
# 分池真 LRU（OrderedDict）：长期账号凭据与短期动态令牌隔离，
# 防止高频动态 token/cookie 淘汰登录账号和密码；重复注册 via move_to_end 刷新热度。
_DEFAULT_SECRETS: OrderedDict[str, None] = OrderedDict()
_DEFAULT_ACCOUNT_SECRETS: OrderedDict[str, None] = OrderedDict()
_secrets: OrderedDict[str, None] = _DEFAULT_SECRETS
_account_secrets: OrderedDict[str, None] = _DEFAULT_ACCOUNT_SECRETS
_secrets_version = 0
_sorted_secrets_cache: tuple[str, ...] = ()
_sorted_secrets_sig: tuple | None = None
_lock = threading.RLock()
_ACCOUNT_CREDENTIAL_KEYS = frozenset({'username', 'account', 'password', 'passwd', 'pwd'})
_HYPHENATED_SECRET_SEGMENT = (
    r'(?:[a-z0-9]*authorization|[a-z0-9]*auth(?!or\b)[a-z0-9]*|'
    r'(?:api|access|auth|secret|client|private|signing|app|master|subscription|sub|gateway|proxy)?key|'
    r'[a-z0-9]*token|[a-z0-9]*secret[a-z0-9]*|[a-z0-9]*cookies?|[a-z0-9]*signature[0-9]*)'
)
_HYPHENATED_SECRET_HEADER = (
    rf'(?:(?:[a-z0-9]+-)+{_HYPHENATED_SECRET_SEGMENT}(?:-[a-z0-9]+)*'
    rf'|{_HYPHENATED_SECRET_SEGMENT}(?:-[a-z0-9]+)+)'
)
_SENSITIVE_HEADER = re.compile(r'(?i)(?:key|token|secret|auth(?!or\b)|cookie|signature)')
_AUTH_SCHEME_VALUE = re.compile(r'(?i)^(?:Bearer|Basic|Token|Digest|ApiKey)\s+(\S+)$')
_COOKIE_ATTR_NAMES = frozenset({'path', 'domain', 'expires', 'max-age', 'samesite', 'priority'})
_FIELDS = (
    rf'(?:{_HYPHENATED_SECRET_HEADER}|'
    r'password|passwd|pwd|cookies?|set-cookie|authorization|auth|api[_-]?key|key|tokens?|[a-z_]*token|'
    r'secret|signature|uuid|newuuid|produceuuid|enc|aienc|newenc|produceenc|qrccontentenc|'
    r'stream[_-]?name|username|account|_?uid|fid|cpi|clazzid|classid|courseid|tg_chat_id|chat_id)'
)
_SENSITIVE = re.compile(_FIELDS, re.I)
_ASSIGNMENT = re.compile(
    rf'''(?i)(["']?(?<![A-Za-z0-9_-]){_FIELDS}["']?\s*[:=]\s*)'''
    r'''(?!\[redacted(?: [^\]]+)?\])'''
    r'''(?:"[^"]*"|'[^']*'|(?i:(?:Bearer|Basic|Token|Digest|ApiKey)\s+(?:\[redacted\]|[^\s,;&}\]]+))|[^\s,;&}\]]+)'''
)
_URL_TAIL_EXCLUDED = r'''\)\]\},;:.!?）】，。；：！？'''
_URL = re.compile(
    rf'''(?:https?://[^\s<>"']*[^\s<>"'{_URL_TAIL_EXCLUDED}]|(?<![A-Za-z0-9:/])//[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{{2,}}(?::\d{{1,5}})?/(?:[^\s<>"']*[^\s<>"'{_URL_TAIL_EXCLUDED}])?)''',
    re.I,
)
_COOKIE_JAR_RE = re.compile(r'<RequestsCookieJar\[.*?\]>', re.S)
_BEARER_RE = re.compile(r'''(?i)\bBearer\s+[^\s,;"']+''')
_COOKIE_ASSIGN_RE = re.compile(
    r'''(?is)(["']?(?<![A-Za-z0-9_-])(?:(?:[a-z0-9]+-)*cookies?|set-cookie)["']?\s*[:=]\s*).*'''
)
_CONTAINER_ASSIGN_RE = re.compile(
    rf'''(?is)(["']?(?<![A-Za-z0-9_-]){_FIELDS}["']?\s*[:=]\s*)(?!\[redacted(?: [^\]]+)?\])[{{[].*'''
)
_PHONE_RE = re.compile(r'(?<!\d)1[3-9]\d{9}(?!\d)')
_TOKEN_SPLIT_RE = re.compile(r'[,;\s]+')


def _pool_put_lru(pool, key: str, limit: int) -> None:
    """Insert or refresh key at MRU end, evicting LRU entries beyond limit."""
    if isinstance(pool, OrderedDict):
        if key in pool:
            pool.move_to_end(key)
        else:
            pool[key] = None
        while len(pool) > limit:
            pool.popitem(last=False)
    elif isinstance(pool, dict):
        if key in pool:
            del pool[key]
        pool[key] = None
        while len(pool) > limit:
            del pool[next(iter(pool))]


def _use_account_pool() -> bool:
    # Legacy tests that patch only api.privacy._secrets (without touching _account_secrets)
    # expect complete isolation from prior global registrations.
    return not (_secrets is not _DEFAULT_SECRETS and _account_secrets is _DEFAULT_ACCOUNT_SECRETS)


def _rebuild_sorted_cache_locked() -> tuple[str, ...]:
    global _sorted_secrets_cache, _sorted_secrets_sig
    include_account = _use_account_pool()
    if include_account and _account_secrets:
        combined = set(_secrets)
        combined.update(_account_secrets)
        items = tuple(sorted(combined, key=len, reverse=True))
    else:
        items = tuple(sorted(_secrets, key=len, reverse=True))
    _sorted_secrets_cache = items
    _sorted_secrets_sig = (
        id(_secrets),
        len(_secrets),
        id(_account_secrets),
        len(_account_secrets),
        include_account,
        _secrets_version,
    )
    return items


def _get_sorted_secrets() -> tuple[str, ...]:
    with _lock:
        include_account = _use_account_pool()
        sig = (
            id(_secrets),
            len(_secrets),
            id(_account_secrets),
            len(_account_secrets),
            include_account,
            _secrets_version,
        )
        if sig == _sorted_secrets_sig:
            return _sorted_secrets_cache
        return _rebuild_sorted_cache_locked()


def register_secret(value, *, persistent: bool = False):
    global _secrets_version
    if isinstance(value, (str, int)) and len(str(value)) >= 4:
        text = str(value)
        with _lock:
            if persistent and _use_account_pool():
                _pool_put_lru(_account_secrets, text, _ACCOUNT_SECRETS_LIMIT)
            else:
                _pool_put_lru(_secrets, text, _SECRETS_LIMIT)
            _secrets_version += 1
            _rebuild_sorted_cache_locked()


def register_account_secret(value):
    """Register a long-lived account credential (username/password) in the dedicated LRU pool."""
    register_secret(value, persistent=True)


def is_sensitive_header(name) -> bool:
    """Return True when an HTTP header name indicates credentials, tokens, cookies, or signatures."""
    text = str(name or "").strip()
    if not text:
        return False
    return bool(_SENSITIVE_HEADER.search(text))


_HEADER_KV_KEY = re.compile(r'^[A-Za-z0-9_.-]+$')


def register_header_secret(value) -> None:
    """Register a sensitive header value plus embedded scheme or key=value credentials."""
    if not isinstance(value, (str, int)):
        return
    raw = str(value).strip()
    if not raw:
        return
    register_secret(raw)
    match = _AUTH_SCHEME_VALUE.match(raw)
    if match:
        register_secret(match.group(1))
    if '=' in raw and not raw.lower().startswith(('http://', 'https://')):
        for segment in raw.split(';'):
            part = segment.strip()
            if '=' not in part:
                continue
            k, v = part.split('=', 1)
            key_name = k.strip()
            if not _HEADER_KV_KEY.fullmatch(key_name) or key_name.lower() in _COOKIE_ATTR_NAMES:
                continue
            v = v.strip().strip('"\'')
            if v:
                register_secret(v)


def register_config(config):
    if isinstance(config, Mapping):
        for key, value in config.items():
            key_str = str(key)
            key_lower = key_str.lower()
            if _SENSITIVE.fullmatch(key_str):
                if key_lower in _ACCOUNT_CREDENTIAL_KEYS:
                    register_account_secret(value)
                else:
                    register_header_secret(value)
                if key_lower == 'tokens' and isinstance(value, str):
                    for token in _TOKEN_SPLIT_RE.split(value):
                        register_secret(token)
            elif key_lower in {'url', 'subscription'}:
                register_secret(value)
            register_config(value)
    elif isinstance(config, (list, tuple)):
        for item in config:
            register_config(item)


def _hide_url(match):
    try:
        host = urlsplit(match[0]).hostname or 'service'
        return 'https://' + host + '/[redacted]'
    except ValueError:
        return '[redacted URL]'


def redact(value):
    text = str(value)
    for secret in _get_sorted_secrets():
        text = text.replace(secret, '[redacted]')
    text = _COOKIE_JAR_RE.sub('[redacted cookies]', text)
    text = _BEARER_RE.sub('Bearer [redacted]', text)
    text = _COOKIE_ASSIGN_RE.sub(lambda m: m[1] + '[redacted cookies]', text)
    text = _CONTAINER_ASSIGN_RE.sub(lambda m: m[1] + '[redacted container]', text)
    text = _URL.sub(_hide_url, text)
    text = _ASSIGNMENT.sub(lambda m: m[1] + '[redacted]', text)
    return _PHONE_RE.sub('[redacted account]', text)


def safe_extra(value):
    if isinstance(value, dict):
        return {key: item if key == 'task_id' else
                '[redacted]' if _SENSITIVE.fullmatch(str(key)) else safe_extra(item)
                for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [safe_extra(item) for item in value]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return redact(value)


def sanitize_errors(value):
    """Clean public error fields only; never alter account identities or resume secrets."""
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str) and (key == 'error' or key.endswith('_error')) and isinstance(item, str):
                value[key] = redact(item)
            else:
                sanitize_errors(item)
    elif isinstance(value, list):
        for item in value:
            sanitize_errors(item)


def patch_record(record):
    record['message'] = redact(record['message'])
    record['extra'] = safe_extra(record['extra'])
    exc = record.get('exception')
    if exc:
        # Keep frame locations, never locals, source lines or an unsanitized chain.
        frames = []
        tb = exc.traceback
        while tb is not None:
            code = tb.tb_frame.f_code
            frames.append(f'{code.co_filename}:{tb.tb_lineno} in {code.co_name}')
            tb = tb.tb_next
        detail = f'{exc.type.__name__}: {exc.value}'
        record['message'] += '\n' + redact('\n'.join(frames[-20:] + [detail]))
        record['exception'] = None
