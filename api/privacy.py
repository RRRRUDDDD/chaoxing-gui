"""Shared redaction for logs, notifications and public task errors."""

from collections import OrderedDict
from collections.abc import Mapping
import json
import os
from pathlib import Path
import platform
import re
import sys
import threading
from typing import Any
from urllib.parse import urlsplit

from api.secrets_store import (
    ENC_TOKEN_RE as _ENC_SECRET_RE,
    SecretDecryptionError,
    decrypt_secret,
    is_encrypted,
)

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
_PLACEHOLDER_SECRETS = frozenset({
    'xxx',
    'xxxx',
    'xxxxxx',
    'none',
    'null',
    'true',
    'false',
    'undefined',
    'placeholder',
    'your_api_key',
    'your-api-key',
})
_EXTRA_CONFIG_SECRET_KEYS = frozenset({
    'url',
    'subscription',
    'push_url',
    'webhook_url',
    'proxy',
    'http_proxy',
    'https_proxy',
    'siliconflow_key',
    'go_authorization',
})
DIAGNOSTIC_LOG_LINES = 40
_LOG_PROBLEM_LEVELS = frozenset({'WARNING', 'ERROR', 'CRITICAL'})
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


def _try_decrypt_secret(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    text = value.strip()
    if not is_encrypted(text):
        return value
    try:
        return decrypt_secret(text)
    except SecretDecryptionError:
        return value


def _store_secret_text(text: str, *, persistent: bool) -> None:
    global _secrets_version
    if len(text) < 4 or text.lower() in _PLACEHOLDER_SECRETS:
        return
    with _lock:
        if persistent and _use_account_pool():
            _pool_put_lru(_account_secrets, text, _ACCOUNT_SECRETS_LIMIT)
        else:
            _pool_put_lru(_secrets, text, _SECRETS_LIMIT)
        _secrets_version += 1
        _rebuild_sorted_cache_locked()


def register_secret(value, *, persistent: bool = False):
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return
    text = str(value).strip()
    if not text:
        return
    if is_encrypted(text):
        _store_secret_text(text, persistent=persistent)
        decrypted = _try_decrypt_secret(text)
        if isinstance(decrypted, str):
            decrypted_text = decrypted.strip()
            if decrypted_text and decrypted_text != text:
                _store_secret_text(decrypted_text, persistent=persistent)
        return
    _store_secret_text(text, persistent=persistent)


def clear_secrets() -> None:
    """Clear all dynamically registered secrets (primarily for test isolation)."""
    global _secrets_version, _sorted_secrets_cache, _sorted_secrets_sig
    with _lock:
        _secrets.clear()
        _account_secrets.clear()
        _secrets_version += 1
        _sorted_secrets_cache = ()
        _sorted_secrets_sig = None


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
    if is_encrypted(raw):
        decrypted = _try_decrypt_secret(raw)
        if not isinstance(decrypted, str) or decrypted.strip() == raw:
            return
        raw = decrypted.strip()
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
            effective_value = _try_decrypt_secret(value)
            if is_encrypted(value):
                register_secret(value, persistent=key_lower in _ACCOUNT_CREDENTIAL_KEYS)
            if _SENSITIVE.fullmatch(key_str) or key_lower.endswith(('_api_key', '_apikey', '_secret', '_authorization')):
                if key_lower in _ACCOUNT_CREDENTIAL_KEYS:
                    register_account_secret(effective_value)
                else:
                    register_header_secret(effective_value)
                if key_lower == 'tokens' and isinstance(effective_value, str):
                    for token in _TOKEN_SPLIT_RE.split(effective_value):
                        register_secret(token)
            elif key_lower in _EXTRA_CONFIG_SECRET_KEYS:
                if isinstance(effective_value, str) and ',' in effective_value and key_lower in {'siliconflow_key', 'go_authorization'}:
                    for part in effective_value.split(','):
                        register_secret(part)
                else:
                    register_secret(effective_value)
                    if isinstance(effective_value, str) and '://' in effective_value:
                        try:
                            parsed_url = urlsplit(effective_value.strip())
                        except ValueError:
                            parsed_url = None
                        if parsed_url is not None:
                            if parsed_url.password:
                                register_secret(parsed_url.password)
                            if parsed_url.username:
                                register_secret(parsed_url.username)
            elif key_lower in {'backup_providers', 'config'} and isinstance(effective_value, str):
                trimmed = effective_value.strip()
                if trimmed.startswith(('{', '[')):
                    try:
                        parsed = json.loads(trimmed)
                    except ValueError:
                        parsed = None
                    if parsed is not None:
                        register_config(parsed)
                elif key_lower == 'config' and '://' in trimmed:
                    register_secret(trimmed)
            register_config(effective_value)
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
    text = _ENC_SECRET_RE.sub('[redacted]', text)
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


def diagnostic_title(description: str = '') -> str:
    """Derive a concise GitHub issue title (<= 40 chars) from user description."""
    for line in str(description or '').splitlines():
        cleaned = redact(line.strip())
        if cleaned:
            if len(cleaned) > 40:
                return cleaned[:40] + '…'
            return cleaned
    return '问题反馈'


def read_app_version() -> str:
    """Read application version from CHAOXING_APP_VERSION env or pyproject.toml when available."""
    env_ver = str(os.environ.get('CHAOXING_APP_VERSION') or '').strip()
    if env_ver:
        return env_ver
    pyproject = Path(__file__).resolve().parents[1] / 'pyproject.toml'
    try:
        text = pyproject.read_text(encoding='utf-8')
    except OSError:
        return 'unknown'
    match = re.search(r'(?m)^version\s*=\s*["\']([^"\']+)["\']', text)
    return match.group(1).strip() if match else 'unknown'


_DIAGNOSTIC_LOG_TAIL_BYTES = 256 * 1024
_ANDROID_BOOT_LOG_TAIL_BYTES = 8 * 1024


def _read_tail_text(path: Path, max_bytes: int = _DIAGNOSTIC_LOG_TAIL_BYTES) -> str:
    """Read at most the trailing `max_bytes` of a file without loading multi-MB logs into RAM."""
    with path.open('rb') as fp:
        fp.seek(0, os.SEEK_END)
        size = fp.tell()
        start = max(0, size - max_bytes)
        fp.seek(start)
        raw_bytes = fp.read(size - start)
    text = raw_bytes.decode('utf-8', errors='replace')
    if start > 0:
        newline_idx = text.find('\n')
        if newline_idx >= 0:
            text = text[newline_idx + 1:]
    return text


def _collect_android_boot_log_tail(
    log_dir: str | os.PathLike[str] | None,
    *,
    max_lines: int = 30,
) -> list[str] | None:
    if not log_dir or max_lines <= 0:
        return None
    boot_log = Path(log_dir) / 'android_server.log'
    if not boot_log.is_file():
        return None
    try:
        raw = _read_tail_text(boot_log, _ANDROID_BOOT_LOG_TAIL_BYTES)
    except OSError:
        return None
    lines = [redact(line.strip()) for line in raw.splitlines() if line.strip()]
    return lines[-max_lines:] if len(lines) > max_lines else lines


def _log_files(log_dir: Path) -> list[Path]:
    if not log_dir.exists() or not log_dir.is_dir():
        return []
    files: list[Path] = []
    try:
        for entry in log_dir.iterdir():
            if entry.is_file() and entry.name.startswith('chaoxing') and entry.name.endswith('.log'):
                files.append(entry)
    except OSError:
        return []
    return files


def collect_recent_log_problems(
    log_dir: str | os.PathLike[str] | None,
    *,
    max_lines: int = DIAGNOSTIC_LOG_LINES,
) -> list[str] | None:
    """Return the last `max_lines` WARNING/ERROR/CRITICAL lines from the newest run log, re-redacted.

    Returns `None` when no log file exists yet.
    """
    if not log_dir or max_lines <= 0:
        return None
    files = _log_files(Path(log_dir))
    if not files:
        return None
    newest = max(files, key=lambda p: p.stat().st_mtime if p.exists() else 0.0)
    try:
        raw = _read_tail_text(newest, _DIAGNOSTIC_LOG_TAIL_BYTES)
    except OSError:
        return None

    problems: list[str] = []
    for line in raw.splitlines():
        parts = line.split(' | ', 2)
        if len(parts) != 3:
            continue
        when, level, rest = parts[0].strip(), parts[1].strip().upper(), parts[2]
        if level not in _LOG_PROBLEM_LEVELS:
            continue
        time_part = when.split(' ')[1] if ' ' in when else when
        time_part = time_part.split('.')[0]
        message = rest.split(' - ', 1)[1] if ' - ' in rest else rest
        problems.append(f'{time_part} {level} {redact(message.strip())}')
    if len(problems) > max_lines:
        problems = problems[-max_lines:]
    return problems


def summarize_safe_config(config: Mapping[str, Any] | None) -> dict[str, Any]:
    """Extract a strictly whitelisted, non-sensitive operational config summary."""
    if not isinstance(config, Mapping):
        return {}
    settings = config.get('settings') if isinstance(config.get('settings'), Mapping) else config
    common = settings.get('common') if isinstance(settings.get('common'), Mapping) else settings
    tiku = settings.get('tiku_config') if isinstance(settings.get('tiku_config'), Mapping) else (
        settings.get('tiku') if isinstance(settings.get('tiku'), Mapping) else {}
    )
    notify = settings.get('notification_config') if isinstance(settings.get('notification_config'), Mapping) else (
        settings.get('notification') if isinstance(settings.get('notification'), Mapping) else {}
    )

    summary: dict[str, Any] = {}
    for key in ('speed', 'jobs', 'notopen_action', 'retry_interval', 'parallel_media', 'use_cookies'):
        if key in common and common[key] is not None:
            summary[key] = common[key]
    tiku_safe: dict[str, Any] = {}
    for key in ('provider', 'submit', 'submit_mode', 'cover_rate', 'delay', 'priority'):
        if key in tiku and tiku[key] is not None and tiku[key] != '':
            tiku_safe[key] = tiku[key]
    if tiku_safe:
        summary['tiku'] = tiku_safe
    notify_provider = notify.get('provider')
    if notify_provider:
        summary['notification_provider'] = str(notify_provider)
    return summary


def build_diagnostic_report(
    *,
    data_dir: str | os.PathLike[str] | None = None,
    config: Mapping[str, Any] | None = None,
    description: str = '',
    version: str | None = None,
    include_logs: bool = True,
    max_log_lines: int = DIAGNOSTIC_LOG_LINES,
) -> dict[str, Any]:
    """Generate a sanitized, GitHub-issue-ready diagnostic report."""
    app_version = version or read_app_version()
    is_android = os.environ.get('CHAOXING_ANDROID') == '1'
    os_info = f'{platform.system()} {platform.release()} ({platform.machine() or sys.platform})'.strip()
    if is_android:
        os_info = f'Android ({os_info})'
    python_version = platform.python_version()
    safe_cfg = summarize_safe_config(config)
    problems = collect_recent_log_problems(data_dir, max_lines=max_log_lines) if include_logs else None
    android_boot_tail = (
        _collect_android_boot_log_tail(data_dir)
        if include_logs and (is_android or (data_dir and (Path(data_dir) / 'android_server.log').is_file()))
        else None
    )
    clean_desc = redact(str(description or '').strip())

    lines: list[str] = [
        '### 问题描述',
        '',
        clean_desc or '（请描述遇到的问题、触发步骤以及预期行为）',
        '',
        '### 运行环境',
        '',
        f'- 应用版本：{app_version}',
        f'- 操作系统：{os_info}',
        f'- Python 版本：{python_version}',
        '',
        '### 非敏感配置摘要',
        '',
    ]
    if safe_cfg:
        for key, value in safe_cfg.items():
            if isinstance(value, Mapping):
                rendered = ', '.join(f'{k}={v}' for k, v in value.items())
                lines.append(f'- {key}: {rendered}')
            else:
                lines.append(f'- {key}: {value}')
    else:
        lines.append('- （使用默认配置）')

    if include_logs:
        lines.extend(['', f'### 最近 {max_log_lines} 条警告与错误日志', ''])
        if problems is None:
            lines.append('（尚未生成运行日志）')
        elif not problems:
            lines.append('（最近一次运行没有警告或错误）')
        else:
            lines.append('```text')
            lines.extend(problems)
            lines.append('```')

    if include_logs and android_boot_tail:
        lines.extend(['', '### Android 引擎启动日志（尾部）', '', '```text'])
        lines.extend(android_boot_tail)
        lines.append('```')

    lines.extend(['', '（已自动脱敏：不包含账号、密码、Cookie、API Key、代理或推送地址。）'])
    markdown = redact('\n'.join(lines))
    return {
        'title': diagnostic_title(description),
        'markdown': markdown,
        'environment': {
            'version': app_version,
            'os': os_info,
            'python': python_version,
            'is_android': is_android,
        },
        'config_summary': safe_cfg,
        'recent_problems': problems if problems is not None else [],
        'has_log_file': (problems is not None) or bool(android_boot_tail),
    }
