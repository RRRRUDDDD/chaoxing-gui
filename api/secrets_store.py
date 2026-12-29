# -*- coding: utf-8 -*-
"""Opt-in local credential and cookie encryption (``enc:v1:``).

Design goals:
- Default OFF (opt-in): plaintext configs and cookies continue working unchanged.
- ``enc:v1:<base64>`` format with transparent plaintext passthrough on decrypt.
- Windows: DPAPI (``CryptProtectData`` / ``CryptUnprotectData``) scoped to the
  current user with fixed application entropy and ``CRYPTPROTECT_UI_FORBIDDEN``.
- macOS / Linux: system ``keyring`` (Keychain / Secret Service) when available,
  falling back to a dedicated 32-byte random master key file (``0600``) in
  ``data_dir()`` using authenticated encryption (AES-256-GCM via
  ``cryptography`` or Encrypt-then-MAC HMAC-SHA256 + CTR fallback).
- Zero imports from ``api.privacy``, ``api.logger``, ``api.cookies``, or
  ``api.config`` so the ``api`` import graph remains strictly acyclic.
"""

from __future__ import annotations

import base64
import binascii
import configparser
import copy
import ctypes
from ctypes import wintypes
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
import threading
from collections.abc import Mapping
from typing import Any

from api.paths import data_dir


ENC_PREFIX = "enc:v1:"
ENC_TOKEN_RE = re.compile(r"enc:v1:[A-Za-z0-9+/=_-]+")
DPAPI_ENTROPY = b"chaoxing-gui.secrets.v1"
CRYPTPROTECT_UI_FORBIDDEN = 0x1

KEYRING_SERVICE = "chaoxing-gui"
KEYRING_ACCOUNT = "secrets-master-key-v1"
KEYFILE_NAME = ".secrets.key"

_GCM_MAGIC = b"GCM1"
_STD_MAGIC = b"STD1"
_MASTER_KEY_LEN = 32

_TRUE_STRINGS = frozenset({"1", "true", "yes", "y", "on"})
_FALSE_STRINGS = frozenset({"0", "false", "no", "n", "off"})

_keyfile_lock = threading.RLock()


class SecretDecryptionError(ValueError):
    """Raised when an ``enc:v1:`` ciphertext is corrupted, tampered, or undecryptable."""


class SecretEncryptionError(RuntimeError):
    """Raised when local secret encryption fails or no backend is available."""


# ---------------------------------------------------------------------------
# Sensitive field classification
# ---------------------------------------------------------------------------

_EXACT_SENSITIVE_KEYS = frozenset({
    "password",
    "passwd",
    "pwd",
    "token",
    "tokens",
    "secret",
    "api_key",
    "apikey",
    "key",
    "authorization",
    "go_authorization",
    "siliconflow_key",
    "proxy",
    "http_proxy",
    "https_proxy",
    "proxy_password",
    "proxy_url",
    "push_url",
    "webhook_url",
    "subscription",
    "localservertoken",
})

_SENSITIVE_KEY_SUFFIXES = (
    "_password",
    "_passwd",
    "_pwd",
    "_token",
    "_tokens",
    "_secret",
    "_api_key",
    "_apikey",
    "_key",
    "_authorization",
    "_auth",
    "apikey",
)

_NON_SENSITIVE_KEYS = frozenset({
    "encrypt_secrets",
    "max_tokens",
    "maxtokens",
    "prompt_tokens",
    "completion_tokens",
    "total_tokens",
    "token_budget",
    "key_field",
    "keyfield",
    "fromkey",
    "shortcut_key",
})

_SECTION_EXTRA_SENSITIVE_KEYS: dict[str, frozenset[str]] = {
    "tiku": frozenset({"config", "url"}),
    "tiku_config": frozenset({"config", "url"}),
    "notification": frozenset({"url"}),
    "notification_config": frozenset({"url"}),
}

_SENSITIVE_HEADER_RE = re.compile(r"(?i)(?:key|token|secret|auth(?!or\b)|cookie|signature)")


def is_sensitive_config_key(key: str, *, section: str | None = None) -> bool:
    """Return True if ``key`` (within optional ``section``) holds a sensitive credential."""
    if not isinstance(key, str):
        return False
    norm_key = key.strip().lower()
    if not norm_key or norm_key in _NON_SENSITIVE_KEYS:
        return False
    norm_section = (section or "").strip().lower()
    if norm_section == "security":
        return False
    if norm_key in _EXACT_SENSITIVE_KEYS:
        return True
    if norm_section in _SECTION_EXTRA_SENSITIVE_KEYS and norm_key in _SECTION_EXTRA_SENSITIVE_KEYS[norm_section]:
        return True
    return any(norm_key.endswith(suffix) for suffix in _SENSITIVE_KEY_SUFFIXES)


def _is_sensitive_header_name(name: str) -> bool:
    text = str(name or "").strip()
    return bool(text and _SENSITIVE_HEADER_RE.search(text))


# ---------------------------------------------------------------------------
# Windows DPAPI backend
# ---------------------------------------------------------------------------

class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_char)),
    ]


_dpapi_dlls_lock = threading.Lock()
_dpapi_dlls: tuple[Any, Any] | None = None


def _get_dpapi_dlls() -> tuple[Any, Any]:
    global _dpapi_dlls
    if sys.platform != "win32":
        raise SecretEncryptionError("Windows DPAPI 仅在 Windows 平台可用")
    with _dpapi_dlls_lock:
        if _dpapi_dlls is not None:
            return _dpapi_dlls
        try:
            crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            crypt32.CryptProtectData.argtypes = [
                ctypes.POINTER(_DATA_BLOB),
                wintypes.LPCWSTR,
                ctypes.POINTER(_DATA_BLOB),
                ctypes.c_void_p,
                ctypes.c_void_p,
                wintypes.DWORD,
                ctypes.POINTER(_DATA_BLOB),
            ]
            crypt32.CryptProtectData.restype = wintypes.BOOL

            crypt32.CryptUnprotectData.argtypes = [
                ctypes.POINTER(_DATA_BLOB),
                ctypes.POINTER(wintypes.LPWSTR),
                ctypes.POINTER(_DATA_BLOB),
                ctypes.c_void_p,
                ctypes.c_void_p,
                wintypes.DWORD,
                ctypes.POINTER(_DATA_BLOB),
            ]
            crypt32.CryptUnprotectData.restype = wintypes.BOOL

            kernel32.LocalFree.argtypes = [wintypes.HLOCAL]
            kernel32.LocalFree.restype = wintypes.HLOCAL
        except (OSError, AttributeError) as exc:
            raise SecretEncryptionError(f"初始化 Windows DPAPI 失败: {exc}") from exc
        _dpapi_dlls = (crypt32, kernel32)
        return _dpapi_dlls


def _dpapi_available() -> bool:
    if sys.platform != "win32":
        return False
    try:
        _get_dpapi_dlls()
        return True
    except SecretEncryptionError:
        return False


def _make_blob(data: bytes) -> tuple[_DATA_BLOB, Any]:
    # CryptProtectData rejects pbData=NULL with ERROR_INVALID_PARAMETER (87) even when cbData=0.
    buf = ctypes.create_string_buffer(data, max(len(data), 1))
    ptr = ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))
    return _DATA_BLOB(len(data), ptr), buf


def _dpapi_encrypt(plaintext: bytes, *, entropy: bytes = DPAPI_ENTROPY) -> bytes:
    crypt32, kernel32 = _get_dpapi_dlls()
    in_blob, _in_buf = _make_blob(plaintext)
    entropy_blob, _entropy_buf = _make_blob(entropy) if entropy else (None, None)
    out_blob = _DATA_BLOB()
    ok = crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        None,
        ctypes.byref(entropy_blob) if entropy_blob is not None else None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        err = ctypes.get_last_error()
        raise SecretEncryptionError(f"Windows DPAPI 加密失败（错误码 {err}）")
    try:
        if out_blob.cbData == 0 or not out_blob.pbData:
            return b""
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(out_blob.pbData)


def _dpapi_decrypt(ciphertext: bytes, *, entropy: bytes = DPAPI_ENTROPY) -> bytes:
    if not ciphertext:
        raise SecretDecryptionError("DPAPI 密文为空")
    try:
        crypt32, kernel32 = _get_dpapi_dlls()
    except SecretEncryptionError as exc:
        raise SecretDecryptionError(str(exc)) from exc
    in_blob, _in_buf = _make_blob(ciphertext)
    entropy_blob, _entropy_buf = _make_blob(entropy) if entropy else (None, None)
    out_blob = _DATA_BLOB()
    ok = crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        ctypes.byref(entropy_blob) if entropy_blob is not None else None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        err = ctypes.get_last_error()
        raise SecretDecryptionError(
            f"Windows DPAPI 解密失败（错误码 {err}）：密文已损坏、被篡改或不属于当前用户"
        )
    try:
        if out_blob.cbData == 0 or not out_blob.pbData:
            return b""
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(out_blob.pbData)


# ---------------------------------------------------------------------------
# Authenticated master-key cipher (AES-256-GCM preferred, HMAC-SHA256 fallback)
# ---------------------------------------------------------------------------

def _get_aesgcm_cls():
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        return AESGCM
    except ImportError:
        return None


def _xor_keystream(data: bytes, enc_key: bytes, nonce: bytes) -> bytes:
    if not data:
        return b""
    out = bytearray(len(data))
    offset = 0
    counter = 0
    while offset < len(data):
        block = hmac.new(
            enc_key,
            nonce + counter.to_bytes(4, "big"),
            hashlib.sha256,
        ).digest()
        chunk_len = min(len(block), len(data) - offset)
        for i in range(chunk_len):
            out[offset + i] = data[offset + i] ^ block[i]
        offset += chunk_len
        counter += 1
    return bytes(out)


def _encrypt_with_master_key(
    plaintext: bytes,
    master_key: bytes,
    *,
    aad: bytes = DPAPI_ENTROPY,
    force_stdlib: bool = False,
) -> bytes:
    if len(master_key) != _MASTER_KEY_LEN:
        raise SecretEncryptionError("主密钥长度必须为 32 字节")
    aesgcm_cls = None if force_stdlib else _get_aesgcm_cls()
    if aesgcm_cls is not None:
        nonce = secrets.token_bytes(12)
        ct = aesgcm_cls(master_key).encrypt(nonce, plaintext, aad)
        return _GCM_MAGIC + nonce + ct
    nonce = secrets.token_bytes(16)
    enc_key = hmac.new(master_key, b"chaoxing-enc:" + nonce, hashlib.sha256).digest()
    mac_key = hmac.new(master_key, b"chaoxing-mac:" + nonce, hashlib.sha256).digest()
    ct = _xor_keystream(plaintext, enc_key, nonce)
    tag = hmac.new(mac_key, _STD_MAGIC + nonce + aad + ct, hashlib.sha256).digest()
    return _STD_MAGIC + nonce + tag + ct


def _decrypt_with_master_key(
    blob: bytes,
    master_key: bytes,
    *,
    aad: bytes = DPAPI_ENTROPY,
) -> bytes:
    if len(master_key) != _MASTER_KEY_LEN:
        raise SecretDecryptionError("主密钥长度无效")
    if blob.startswith(_GCM_MAGIC):
        if len(blob) < 4 + 12 + 16:
            raise SecretDecryptionError("AES-GCM 密文长度不足或已被截断")
        aesgcm_cls = _get_aesgcm_cls()
        if aesgcm_cls is None:
            raise SecretDecryptionError("缺少 cryptography 库，无法解密 AES-GCM 密文")
        nonce = blob[4:16]
        ct = blob[16:]
        try:
            return aesgcm_cls(master_key).decrypt(nonce, ct, aad)
        except Exception as exc:
            raise SecretDecryptionError("密文认证校验失败：密文已被篡改或主密钥不匹配") from exc
    if blob.startswith(_STD_MAGIC):
        if len(blob) < 4 + 16 + 32:
            raise SecretDecryptionError("密文长度不足或已被截断")
        nonce = blob[4:20]
        tag = blob[20:52]
        ct = blob[52:]
        mac_key = hmac.new(master_key, b"chaoxing-mac:" + nonce, hashlib.sha256).digest()
        expected = hmac.new(mac_key, _STD_MAGIC + nonce + aad + ct, hashlib.sha256).digest()
        if not hmac.compare_digest(tag, expected):
            raise SecretDecryptionError("密文 HMAC 校验失败：密文已被篡改或主密钥不匹配")
        enc_key = hmac.new(master_key, b"chaoxing-enc:" + nonce, hashlib.sha256).digest()
        return _xor_keystream(ct, enc_key, nonce)
    raise SecretDecryptionError("未知的密文头或密文格式已损坏")


# ---------------------------------------------------------------------------
# Keyring & 0600 keyfile master key providers
# ---------------------------------------------------------------------------

def _load_keyring_module():
    try:
        import keyring
    except ImportError:
        return None
    try:
        kr = keyring.get_keyring()
    except Exception:
        return None
    name = type(kr).__name__.lower()
    module_name = getattr(type(kr), "__module__", "").lower()
    if "fail" in name or "null" in name or "fail" in module_name or "null" in module_name:
        return None
    return keyring


def _keyring_available() -> bool:
    kr = _load_keyring_module()
    if kr is None:
        return False
    try:
        kr.get_password(KEYRING_SERVICE, KEYRING_ACCOUNT)
        return True
    except Exception:
        return False


def _get_keyring_master_key(*, create: bool) -> bytes:
    kr = _load_keyring_module()
    if kr is None:
        if create:
            raise SecretEncryptionError("系统密钥链不可用")
        raise SecretDecryptionError("系统密钥链不可用，无法读取主密钥")
    try:
        stored = kr.get_password(KEYRING_SERVICE, KEYRING_ACCOUNT)
    except Exception as exc:
        if create:
            raise SecretEncryptionError(f"读取系统密钥链失败: {exc}") from exc
        raise SecretDecryptionError(f"读取系统密钥链失败: {exc}") from exc
    if stored:
        try:
            key = base64.b64decode(stored.strip().encode("ascii"), validate=True)
        except (binascii.Error, ValueError, UnicodeEncodeError) as exc:
            raise SecretDecryptionError("系统密钥链中的主密钥格式已损坏") from exc
        if len(key) != _MASTER_KEY_LEN:
            raise SecretDecryptionError("系统密钥链中的主密钥长度无效")
        return key
    if not create:
        raise SecretDecryptionError("系统密钥链中未找到加密主密钥")
    key = secrets.token_bytes(_MASTER_KEY_LEN)
    encoded = base64.b64encode(key).decode("ascii")
    try:
        kr.set_password(KEYRING_SERVICE, KEYRING_ACCOUNT, encoded)
    except Exception as exc:
        raise SecretEncryptionError(f"写入系统密钥链失败: {exc}") from exc
    return key


def keyfile_path(data_dir_path: str | os.PathLike[str] | None = None) -> Path:
    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    return base / KEYFILE_NAME


def _get_keyfile_master_key(
    *,
    create: bool,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> bytes:
    target = keyfile_path(data_dir_path)
    with _keyfile_lock:
        if target.exists():
            try:
                raw_text = target.read_text(encoding="ascii").strip()
                key = base64.b64decode(raw_text.encode("ascii"), validate=True)
            except (OSError, binascii.Error, ValueError, UnicodeDecodeError, UnicodeEncodeError) as exc:
                raise SecretDecryptionError("主密钥文件已损坏或无法读取") from exc
            if len(key) != _MASTER_KEY_LEN:
                raise SecretDecryptionError("主密钥文件长度无效")
            return key
        if not create:
            raise SecretDecryptionError("未找到本机主密钥文件，无法解密")
        target.parent.mkdir(parents=True, exist_ok=True)
        key = secrets.token_bytes(_MASTER_KEY_LEN)
        encoded = (base64.b64encode(key).decode("ascii") + "\n").encode("ascii")
        tmp_name = f".{KEYFILE_NAME}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
        tmp_path = target.parent / tmp_name
        fd = -1
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
            if hasattr(os, "O_BINARY"):
                flags |= os.O_BINARY
            fd = os.open(str(tmp_path), flags, 0o600)
            os.write(fd, encoded)
            os.fsync(fd)
            os.close(fd)
            fd = -1
            if os.name != "nt":
                os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, target)
            if os.name != "nt":
                os.chmod(target, 0o600)
        except OSError as exc:
            raise SecretEncryptionError(f"创建主密钥文件失败: {exc}") from exc
        finally:
            if fd != -1:
                try:
                    os.close(fd)
                except OSError:
                    pass
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
        return key


# ---------------------------------------------------------------------------
# Backend selection & public encrypt/decrypt API
# ---------------------------------------------------------------------------

def _active_cipher_name() -> str:
    return "aes-256-gcm" if _get_aesgcm_cls() is not None else "hmac-sha256-ctr"


def _select_backend_name() -> str:
    if sys.platform == "win32":
        if _dpapi_available():
            return "dpapi"
        return "keyfile"
    if _keyring_available():
        return "keyring"
    return "keyfile"


def get_encryption_backend_info(
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return metadata describing the active local encryption backend."""
    _ = data_dir_path
    backend = _select_backend_name()
    if backend == "dpapi":
        return {
            "backend": "dpapi",
            "available": True,
            "cipher": "dpapi",
            "description": "Windows DPAPI",
        }
    if backend == "keyring":
        return {
            "backend": "keyring",
            "available": True,
            "cipher": _active_cipher_name(),
            "description": "系统密钥链",
        }
    return {
        "backend": "keyfile",
        "available": True,
        "cipher": _active_cipher_name(),
        "description": "本机主密钥文件 (0600)",
    }


def is_encrypted(value: Any) -> bool:
    """Return True when ``value`` carries the ``enc:v1:`` ciphertext prefix."""
    return isinstance(value, str) and value.startswith(ENC_PREFIX)


def encrypt_secret(
    value: str,
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
    entropy: bytes = DPAPI_ENTROPY,
    force_stdlib: bool = False,
) -> str:
    """Encrypt plaintext string into an ``enc:v1:<base64>`` token."""
    if not isinstance(value, str):
        raise TypeError("encrypt_secret 仅接受字符串参数")
    chosen = backend or _select_backend_name()
    plaintext = value.encode("utf-8")
    if chosen == "dpapi":
        blob = _dpapi_encrypt(plaintext, entropy=entropy)
    elif chosen == "keyring":
        master_key = _get_keyring_master_key(create=True)
        blob = _encrypt_with_master_key(plaintext, master_key, aad=entropy, force_stdlib=force_stdlib)
    elif chosen == "keyfile":
        master_key = _get_keyfile_master_key(create=True, data_dir_path=data_dir_path)
        blob = _encrypt_with_master_key(plaintext, master_key, aad=entropy, force_stdlib=force_stdlib)
    else:
        raise SecretEncryptionError(f"不支持的加密后端: {chosen}")
    return ENC_PREFIX + base64.b64encode(blob).decode("ascii")


def decrypt_secret(
    value: Any,
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
    entropy: bytes = DPAPI_ENTROPY,
) -> Any:
    """Decrypt an ``enc:v1:<base64>`` token; non-encrypted values pass through unchanged."""
    if not isinstance(value, str) or not value.startswith(ENC_PREFIX):
        return value
    payload_b64 = value[len(ENC_PREFIX):]
    if not payload_b64:
        raise SecretDecryptionError("密文内容为空")
    try:
        blob = base64.b64decode(payload_b64.encode("ascii"), validate=True)
    except (binascii.Error, ValueError, UnicodeEncodeError) as exc:
        raise SecretDecryptionError("密文 Base64 编码无效或已损坏") from exc
    if not blob:
        raise SecretDecryptionError("密文负载为空")

    if backend is not None:
        plaintext = _decrypt_blob_with_backend(
            blob, backend, data_dir_path=data_dir_path, entropy=entropy
        )
    elif blob.startswith((_GCM_MAGIC, _STD_MAGIC)):
        plaintext = _decrypt_master_key_blob_auto(
            blob, data_dir_path=data_dir_path, entropy=entropy
        )
    elif sys.platform == "win32" and _dpapi_available():
        plaintext = _dpapi_decrypt(blob, entropy=entropy)
    else:
        raise SecretDecryptionError("当前平台无法解密该密文格式（可能由其他系统或已损坏数据生成）")

    try:
        return plaintext.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise SecretDecryptionError("解密结果不是有效的 UTF-8 文本") from exc


def _decrypt_blob_with_backend(
    blob: bytes,
    backend: str,
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
    entropy: bytes = DPAPI_ENTROPY,
) -> bytes:
    if backend == "dpapi":
        return _dpapi_decrypt(blob, entropy=entropy)
    if backend == "keyring":
        master_key = _get_keyring_master_key(create=False)
        return _decrypt_with_master_key(blob, master_key, aad=entropy)
    if backend == "keyfile":
        master_key = _get_keyfile_master_key(create=False, data_dir_path=data_dir_path)
        return _decrypt_with_master_key(blob, master_key, aad=entropy)
    raise SecretDecryptionError(f"不支持的解密后端: {backend}")


def _decrypt_master_key_blob_auto(
    blob: bytes,
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
    entropy: bytes = DPAPI_ENTROPY,
) -> bytes:
    last_error: SecretDecryptionError | None = None
    candidates: list[str] = []
    if sys.platform != "win32" and _keyring_available():
        candidates.append("keyring")
    if keyfile_path(data_dir_path).exists():
        candidates.append("keyfile")
    elif not candidates:
        candidates.append("keyfile")
    for candidate in candidates:
        try:
            return _decrypt_blob_with_backend(
                blob, candidate, data_dir_path=data_dir_path, entropy=entropy
            )
        except SecretDecryptionError as exc:
            last_error = exc
    raise last_error or SecretDecryptionError("无法解密密文：未找到匹配的主密钥")


def maybe_encrypt_secret(
    value: Any,
    enabled: bool,
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> Any:
    """Encrypt ``value`` when ``enabled`` is True (idempotently), or return plaintext when False."""
    if not isinstance(value, str) or not value:
        return value
    if enabled:
        if is_encrypted(value):
            return value
        return encrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
    if is_encrypted(value):
        return decrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
    return value


# ---------------------------------------------------------------------------
# Opt-in flag inspection (default OFF)
# ---------------------------------------------------------------------------

def _parse_bool_opt(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        lower = value.strip().lower()
        if lower in _TRUE_STRINGS:
            return True
        if lower in _FALSE_STRINGS:
            return False
    return None


def _read_flag_from_ini_parser(parser: configparser.ConfigParser) -> bool | None:
    for section in ("security", "common"):
        if parser.has_option(section, "encrypt_secrets"):
            parsed = _parse_bool_opt(parser.get(section, "encrypt_secrets"))
            if parsed is not None:
                return parsed
    return None


def _read_flag_from_mapping(mapping: Mapping[str, Any]) -> bool | None:
    security = mapping.get("security")
    if isinstance(security, Mapping) and "encrypt_secrets" in security:
        parsed = _parse_bool_opt(security.get("encrypt_secrets"))
        if parsed is not None:
            return parsed
    settings = mapping.get("settings")
    if isinstance(settings, Mapping):
        nested_sec = settings.get("security")
        if isinstance(nested_sec, Mapping) and "encrypt_secrets" in nested_sec:
            parsed = _parse_bool_opt(nested_sec.get("encrypt_secrets"))
            if parsed is not None:
                return parsed
        if "encrypt_secrets" in settings:
            parsed = _parse_bool_opt(settings.get("encrypt_secrets"))
            if parsed is not None:
                return parsed
    common = mapping.get("common")
    if isinstance(common, Mapping) and "encrypt_secrets" in common:
        parsed = _parse_bool_opt(common.get("encrypt_secrets"))
        if parsed is not None:
            return parsed
    if "encrypt_secrets" in mapping:
        parsed = _parse_bool_opt(mapping.get("encrypt_secrets"))
        if parsed is not None:
            return parsed
    return None


def _read_flag_from_ini_file(path: Path) -> bool | None:
    if not path.is_file():
        return None
    parser = configparser.ConfigParser(interpolation=None)
    try:
        if not parser.read(path, encoding="utf-8"):
            return None
    except (OSError, configparser.Error, UnicodeError):
        return None
    return _read_flag_from_ini_parser(parser)


def _read_flag_from_json_file(path: Path) -> bool | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeError):
        return None
    if not isinstance(data, Mapping):
        return None
    return _read_flag_from_mapping(data)


def is_encryption_enabled(
    config_or_path: Any = None,
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> bool:
    """Return whether opt-in local credential encryption is enabled (default: False)."""
    if isinstance(config_or_path, bool):
        return config_or_path
    if isinstance(config_or_path, configparser.ConfigParser):
        return bool(_read_flag_from_ini_parser(config_or_path))
    if isinstance(config_or_path, Mapping):
        return bool(_read_flag_from_mapping(config_or_path))
    if isinstance(config_or_path, (str, os.PathLike)):
        path = Path(config_or_path)
        if path.suffix.lower() == ".json":
            return bool(_read_flag_from_json_file(path))
        return bool(_read_flag_from_ini_file(path))

    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    ini_flag = _read_flag_from_ini_file(base / "config.ini")
    if ini_flag is not None:
        return ini_flag
    json_flag = _read_flag_from_json_file(base / "web_config.json")
    if json_flag is not None:
        return json_flag
    return False


def is_encryption_enabled_in_dir(
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
    web_config_path: str | os.PathLike[str] | None = None,
    config_ini_path: str | os.PathLike[str] | None = None,
) -> bool:
    """Check encryption state across explicit config.ini / web_config.json paths."""
    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    ini_path = Path(config_ini_path) if config_ini_path is not None else (base / "config.ini")
    web_path = Path(web_config_path) if web_config_path is not None else (base / "web_config.json")
    ini_flag = _read_flag_from_ini_file(ini_path)
    if ini_flag is not None:
        return ini_flag
    web_flag = _read_flag_from_json_file(web_path)
    if web_flag is not None:
        return web_flag
    return False


# ---------------------------------------------------------------------------
# Recursive config transformation helpers
# ---------------------------------------------------------------------------

def _transform_mapping_recursive(
    node: Any,
    *,
    mode: str,  # "decrypt" | "encrypt" | "restore"
    section: str | None = None,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
    counter: list[int] | None = None,
) -> Any:
    if isinstance(node, dict):
        result: dict[str, Any] = {}
        is_custom_headers = (section or "").strip().lower() in ("customheaders", "custom_headers", "headers")
        for key, value in node.items():
            key_str = str(key)
            if isinstance(value, str):
                sensitive = (
                    _is_sensitive_header_name(key_str)
                    if is_custom_headers
                    else is_sensitive_config_key(key_str, section=section)
                )
                if mode == "decrypt":
                    if is_encrypted(value):
                        result[key] = decrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                    else:
                        result[key] = value
                elif mode == "encrypt":
                    if sensitive and value and not is_encrypted(value):
                        result[key] = encrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                        if counter is not None:
                            counter[0] += 1
                    else:
                        result[key] = value
                elif mode == "restore":
                    if is_encrypted(value):
                        result[key] = decrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                        if counter is not None:
                            counter[0] += 1
                    else:
                        result[key] = value
                else:
                    result[key] = value
            elif isinstance(value, (dict, list)):
                result[key] = _transform_mapping_recursive(
                    value,
                    mode=mode,
                    section=key_str,
                    backend=backend,
                    data_dir_path=data_dir_path,
                    counter=counter,
                )
            else:
                result[key] = value
        return result
    if isinstance(node, list):
        return [
            _transform_mapping_recursive(
                item,
                mode=mode,
                section=section,
                backend=backend,
                data_dir_path=data_dir_path,
                counter=counter,
            )
            for item in node
        ]
    return node


def decrypt_config_dict(
    data: Mapping[str, Any],
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return a deep copy of ``data`` with all ``enc:v1:`` values decrypted."""
    return _transform_mapping_recursive(
        dict(data),
        mode="decrypt",
        backend=backend,
        data_dir_path=data_dir_path,
    )


def prepare_config_dict_for_disk(
    data: Mapping[str, Any],
    *,
    enabled: bool,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return a deep copy of ``data`` ready to persist (encrypted iff ``enabled``)."""
    mode = "encrypt" if enabled else "restore"
    return _transform_mapping_recursive(
        copy.deepcopy(dict(data)),
        mode=mode,
        backend=backend,
        data_dir_path=data_dir_path,
    )


def decrypt_ini_parser(
    parser: configparser.ConfigParser,
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> configparser.ConfigParser:
    """Return a copy of ``parser`` with all ``enc:v1:`` values transparently decrypted."""
    out = configparser.ConfigParser(interpolation=None)
    for section in parser.sections():
        out.add_section(section)
        for key, value in parser.items(section, raw=True):
            out.set(
                section,
                key,
                decrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                if is_encrypted(value)
                else value,
            )
    return out


def prepare_ini_parser_for_disk(
    parser: configparser.ConfigParser,
    *,
    enabled: bool,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> tuple[configparser.ConfigParser, int]:
    """Clone ``parser``, encrypting sensitive keys if ``enabled`` or decrypting them if False."""
    out = configparser.ConfigParser(interpolation=None)
    changed = 0
    for section in parser.sections():
        out.add_section(section)
        for key, value in parser.items(section, raw=True):
            if enabled:
                if is_sensitive_config_key(key, section=section) and value and not is_encrypted(value):
                    new_value = encrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                    changed += 1
                else:
                    new_value = value
            else:
                if is_encrypted(value):
                    new_value = decrypt_secret(value, backend=backend, data_dir_path=data_dir_path)
                    changed += 1
                else:
                    new_value = value
            out.set(section, key, new_value)
    return out, changed


# ---------------------------------------------------------------------------
# Atomic file write & migration / restoration
# ---------------------------------------------------------------------------

def atomic_write_text(path: Path, content: str, *, encoding: str = "utf-8") -> None:
    """Atomically write ``content`` to ``path`` via same-directory temp file + fsync + replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            "w",
            encoding=encoding,
            dir=str(path.parent),
            prefix=path.name + ".",
            suffix=".tmp",
            delete=False,
        ) as stream:
            tmp_path = stream.name
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _render_ini(parser: configparser.ConfigParser) -> str:
    buf = io.StringIO()
    parser.write(buf)
    return buf.getvalue()


def _is_cookie_payload_encrypted(raw_text: str) -> bool:
    stripped = raw_text.strip()
    if not stripped:
        return False
    if is_encrypted(stripped):
        return True
    try:
        data = json.loads(stripped)
    except ValueError:
        return False
    if not isinstance(data, dict):
        return False
    if data.get("encrypted") is True and is_encrypted(data.get("payload")):
        return True
    if data.get("version") == 1 and isinstance(data.get("cookies"), list):
        values = [entry.get("value") for entry in data["cookies"] if isinstance(entry, dict) and entry.get("value")]
        return bool(values) and all(is_encrypted(v) for v in values)
    if data and all(isinstance(k, str) and isinstance(v, str) for k, v in data.items()):
        values = [v for v in data.values() if v]
        return bool(values) and all(is_encrypted(v) for v in values)
    return False


def _prepare_cookie_file_migration(
    path: Path,
    *,
    enabled: bool,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> tuple[str | None, bool]:
    """Return ``(new_text_or_None, changed)`` for one ``.cookies/*.json`` file."""
    raw_text = path.read_text(encoding="utf-8")
    stripped = raw_text.strip()
    if not stripped:
        return None, False

    if enabled:
        if _is_cookie_payload_encrypted(raw_text):
            return None, False
        # Validate JSON and normalize any partially encrypted entries before wrapping
        data = json.loads(stripped)
        if isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("cookies"), list):
            normalized_cookies = []
            for entry in data["cookies"]:
                if isinstance(entry, dict) and is_encrypted(entry.get("value")):
                    updated = dict(entry)
                    updated["value"] = decrypt_secret(
                        entry["value"], backend=backend, data_dir_path=data_dir_path
                    )
                    normalized_cookies.append(updated)
                else:
                    normalized_cookies.append(entry)
            data = {"version": 1, "cookies": normalized_cookies}
        elif isinstance(data, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in data.items()):
            data = {
                k: decrypt_secret(v, backend=backend, data_dir_path=data_dir_path) if is_encrypted(v) else v
                for k, v in data.items()
            }
        inner = json.dumps(data, ensure_ascii=False)
        envelope = {
            "version": 1,
            "encrypted": True,
            "payload": encrypt_secret(inner, backend=backend, data_dir_path=data_dir_path),
        }
        return json.dumps(envelope, ensure_ascii=False), True

    # enabled == False -> restore plaintext
    if is_encrypted(stripped):
        decrypted = decrypt_secret(stripped, backend=backend, data_dir_path=data_dir_path)
        return decrypted, True

    data = json.loads(stripped)
    if isinstance(data, dict) and data.get("encrypted") is True and is_encrypted(data.get("payload")):
        decrypted_json = decrypt_secret(data["payload"], backend=backend, data_dir_path=data_dir_path)
        # Validate decrypted JSON is well-formed before restoring
        parsed = json.loads(decrypted_json)
        return json.dumps(parsed, ensure_ascii=False), True

    if isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("cookies"), list):
        changed = False
        new_cookies = []
        for entry in data["cookies"]:
            if isinstance(entry, dict) and is_encrypted(entry.get("value")):
                updated = dict(entry)
                updated["value"] = decrypt_secret(entry["value"], backend=backend, data_dir_path=data_dir_path)
                new_cookies.append(updated)
                changed = True
            else:
                new_cookies.append(entry)
        if not changed:
            return None, False
        return json.dumps({"version": 1, "cookies": new_cookies}, ensure_ascii=False), True

    if isinstance(data, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in data.items()):
        changed = False
        restored: dict[str, str] = {}
        for k, v in data.items():
            if is_encrypted(v):
                restored[k] = decrypt_secret(v, backend=backend, data_dir_path=data_dir_path)
                changed = True
            else:
                restored[k] = v
        if not changed:
            return None, False
        return json.dumps(restored, ensure_ascii=False), True

    return None, False


def _prepare_legacy_cookies_txt_migration(
    path: Path,
    *,
    enabled: bool,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> tuple[str | None, bool]:
    raw_text = path.read_text(encoding="utf-8")
    stripped = raw_text.strip()
    if not stripped:
        return None, False
    if enabled:
        if is_encrypted(stripped):
            return None, False
        return encrypt_secret(stripped, backend=backend, data_dir_path=data_dir_path), True
    if is_encrypted(stripped):
        return decrypt_secret(stripped, backend=backend, data_dir_path=data_dir_path), True
    return None, False


def count_cookie_encryption_states(
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
    cookies_dir: str | os.PathLike[str] | None = None,
) -> tuple[int, int]:
    """Return ``(encrypted_cookies, plaintext_cookies)`` across ``.cookies/*.json``."""
    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    cdir = Path(cookies_dir) if cookies_dir is not None else (base / ".cookies")
    encrypted_count = 0
    plaintext_count = 0
    if cdir.is_dir():
        for item in sorted(cdir.glob("*.json")):
            if not item.is_file():
                continue
            try:
                raw_text = item.read_text(encoding="utf-8")
            except OSError:
                continue
            if not raw_text.strip():
                continue
            if _is_cookie_payload_encrypted(raw_text):
                encrypted_count += 1
            else:
                plaintext_count += 1
    return encrypted_count, plaintext_count


def migrate_local_secrets(
    *,
    enabled: bool,
    data_dir_path: str | os.PathLike[str] | None = None,
    web_config_path: str | os.PathLike[str] | None = None,
    config_ini_path: str | os.PathLike[str] | None = None,
    cookies_dir: str | os.PathLike[str] | None = None,
    legacy_cookies_path: str | os.PathLike[str] | None = None,
    backend: str | None = None,
) -> dict[str, int]:
    """Atomically migrate config files and ``.cookies/*.json`` to encrypted or plaintext.

    Uses a two-phase commit: all encryptions/decryptions are computed and
    validated in memory first before any file on disk is touched. If any write
    fails mid-commit, previously written files are rolled back to their
    pre-migration contents.
    """
    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    ini_path = Path(config_ini_path) if config_ini_path is not None else (base / "config.ini")
    web_path = Path(web_config_path) if web_config_path is not None else (base / "web_config.json")
    cdir = Path(cookies_dir) if cookies_dir is not None else (base / ".cookies")
    legacy_ck = Path(legacy_cookies_path) if legacy_cookies_path is not None else (base / "cookies.txt")

    staged_writes: list[tuple[Path, str]] = []
    config_fields_changed = 0
    cookie_files_changed = 0

    # Phase 1a: config.ini (if present)
    if ini_path.is_file():
        parser = configparser.ConfigParser(interpolation=None)
        parser.read(ini_path, encoding="utf-8")
        transformed_ini, ini_changed = prepare_ini_parser_for_disk(
            parser,
            enabled=enabled,
            backend=backend,
            data_dir_path=base,
        )
        config_fields_changed += ini_changed
        if not transformed_ini.has_section("security"):
            transformed_ini.add_section("security")
        transformed_ini.set("security", "encrypt_secrets", "true" if enabled else "false")
        if transformed_ini.has_option("common", "encrypt_secrets"):
            transformed_ini.set("common", "encrypt_secrets", "true" if enabled else "false")
        staged_writes.append((ini_path, _render_ini(transformed_ini)))

    # Phase 1b: web_config.json (update if present, or create to persist toggle when config.ini absent)
    if web_path.is_file() or not ini_path.is_file():
        web_data: dict[str, Any] = {}
        if web_path.is_file():
            loaded = json.loads(web_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                web_data = loaded
        counter = [0]
        transformed_web = _transform_mapping_recursive(
            copy.deepcopy(web_data),
            mode="encrypt" if enabled else "restore",
            backend=backend,
            data_dir_path=base,
            counter=counter,
        )
        config_fields_changed += counter[0]
        sec_block = transformed_web.get("security")
        sec_dict = dict(sec_block) if isinstance(sec_block, dict) else {}
        sec_dict["encrypt_secrets"] = bool(enabled)
        transformed_web["security"] = sec_dict
        staged_writes.append((web_path, json.dumps(transformed_web, ensure_ascii=False, indent=2)))

    # Phase 1c: .cookies/*.json
    if cdir.is_dir():
        for ck_file in sorted(cdir.glob("*.json")):
            if not ck_file.is_file():
                continue
            new_text, changed = _prepare_cookie_file_migration(
                ck_file,
                enabled=enabled,
                backend=backend,
                data_dir_path=base,
            )
            if changed and new_text is not None:
                staged_writes.append((ck_file, new_text))
                cookie_files_changed += 1

    # Phase 1d: legacy cookies.txt (if present)
    if legacy_ck.is_file():
        new_text, changed = _prepare_legacy_cookies_txt_migration(
            legacy_ck,
            enabled=enabled,
            backend=backend,
            data_dir_path=base,
        )
        if changed and new_text is not None:
            staged_writes.append((legacy_ck, new_text))
            cookie_files_changed += 1

    # Phase 2: atomic commit with rollback on failure
    backups: list[tuple[Path, bytes | None]] = []
    try:
        for target, new_content in staged_writes:
            original = target.read_bytes() if target.exists() else None
            backups.append((target, original))
            atomic_write_text(target, new_content)
    except Exception:
        for target, original in reversed(backups):
            try:
                if original is None:
                    if target.exists():
                        target.unlink()
                else:
                    atomic_write_text(target, original.decode("utf-8"))
            except OSError:
                pass
        raise

    if enabled:
        return {
            "migrated_config_fields": config_fields_changed,
            "migrated_cookie_files": cookie_files_changed,
            "restored_config_fields": 0,
            "restored_cookie_files": 0,
        }
    return {
        "migrated_config_fields": 0,
        "migrated_cookie_files": 0,
        "restored_config_fields": config_fields_changed,
        "restored_cookie_files": cookie_files_changed,
    }
