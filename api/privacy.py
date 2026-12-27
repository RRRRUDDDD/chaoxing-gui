"""Shared redaction for logs, notifications and public task errors."""

from collections.abc import Mapping
import re
import threading
from urllib.parse import urlsplit

_SECRETS_LIMIT = 512
# 有界集合（dict 模拟保序 set）：超限淘汰最旧的注册值。注册源是无界增长的
# 动态配置（订阅、cookie 等），不封顶会让每条日志的全量替换开销持续上升。
_secrets: dict = {}
_lock = threading.RLock()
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


def register_secret(value):
    if isinstance(value, (str, int)) and len(str(value)) >= 4:
        with _lock:
            _secrets[str(value)] = None
            while len(_secrets) > _SECRETS_LIMIT:
                del _secrets[next(iter(_secrets))]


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
                register_header_secret(value)
                if key_lower == 'tokens' and isinstance(value, str):
                    for token in re.split(r'[,;\s]+', value):
                        register_secret(token)
            elif key_lower in {'url', 'subscription'}:
                register_secret(value)
            register_config(value)
    elif isinstance(config, (list, tuple)):
        for item in config:
            register_config(item)


def redact(value):
    text = str(value)
    with _lock:
        secrets = sorted(_secrets, key=len, reverse=True)
    for secret in secrets:
        text = text.replace(secret, '[redacted]')
    text = re.sub(r'<RequestsCookieJar\[.*?\]>', '[redacted cookies]', text, flags=re.S)
    text = re.sub(r'''(?i)\bBearer\s+[^\s,;"']+''', 'Bearer [redacted]', text)
    text = re.sub(
        r'''(?is)(["']?(?<![A-Za-z0-9_-])(?:(?:[a-z0-9]+-)*cookies?|set-cookie)["']?\s*[:=]\s*).*''',
        lambda m: m[1] + '[redacted cookies]',
        text,
    )
    text = re.sub(
        rf'''(?is)(["']?(?<![A-Za-z0-9_-]){_FIELDS}["']?\s*[:=]\s*)(?!\[redacted(?: [^\]]+)?\])[{{[].*''',
        lambda m: m[1] + '[redacted container]',
        text,
    )

    def hide_url(match):
        try:
            host = urlsplit(match[0]).hostname or 'service'
            return 'https://' + host + '/[redacted]'
        except ValueError:
            return '[redacted URL]'

    text = _URL.sub(hide_url, text)
    text = _ASSIGNMENT.sub(lambda m: m[1] + '[redacted]', text)
    return re.sub(r'(?<!\d)1[3-9]\d{9}(?!\d)', '[redacted account]', text)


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
