# -*- coding: utf-8 -*-
import configparser
import io
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from api.paths import data_dir
from api.secrets_store import (
    atomic_write_text,
    decrypt_config_dict,
    decrypt_ini_parser,
    is_encryption_enabled,
    prepare_config_dict_for_disk,
    prepare_ini_parser_for_disk,
)


class GlobalConst:
    AESKey = "u2oh6Vu^HWe4_AES"
    COOKIES_PATH = "cookies.txt"

    HEADERS = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36",
        "sec-ch-ua": '"Chromium";v="118", "Google Chrome";v="118", "Not=A?Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"'
    }
    VIDEO_HEADERS = {
        "Referer": "https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=2025-0725-1842",
    }
    AUDIO_HEADERS = {
        "Referer": "https://mooc1.chaoxing.com/ananas/modules/audio/index_new.html?v=2025-0725-1842",
    }

    THRESHOLD = 1
    # 默认串行播放视频/音频/直播，避免超星多端并发上报导致进度回退（upstream #588/#641）
    PARALLEL_MEDIA = False
    # 本地凭据与 Cookie 加密默认关闭（Opt-in），保持既有明文配置工作流兼容
    ENCRYPT_SECRETS = False


def resolve_ini_config_path(
    config_path: str | os.PathLike[str] | None = None,
    *,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> Path:
    """Resolve ``config.ini`` path from explicit arg or ``data_dir()``."""
    if config_path is not None:
        return Path(config_path)
    base = Path(data_dir_path) if data_dir_path is not None else Path(data_dir())
    return base / "config.ini"


def read_ini_config(
    config_path: str | os.PathLike[str] | None = None,
    *,
    decrypt: bool = True,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> configparser.ConfigParser:
    """Load ``config.ini`` and transparently decrypt any ``enc:v1:`` values.

    Transparent decryption works regardless of whether ``encrypt_secrets`` is
    currently enabled or disabled, ensuring mixed plaintext/ciphertext configs
    remain readable.
    """
    path = resolve_ini_config_path(config_path, data_dir_path=data_dir_path)
    parser = configparser.ConfigParser(interpolation=None)
    if path.is_file():
        parser.read(path, encoding="utf-8")
    if not decrypt:
        return parser
    effective_dir = data_dir_path if data_dir_path is not None else path.parent
    return decrypt_ini_parser(parser, backend=backend, data_dir_path=effective_dir)


def save_ini_config(
    config: configparser.ConfigParser,
    config_path: str | os.PathLike[str] | None = None,
    *,
    encrypt: bool | None = None,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> Path:
    """Atomically write ``config.ini``, encrypting sensitive keys iff enabled."""
    path = resolve_ini_config_path(config_path, data_dir_path=data_dir_path)
    effective_dir = data_dir_path if data_dir_path is not None else path.parent
    should_encrypt = is_encryption_enabled(config) if encrypt is None else bool(encrypt)
    prepared, _ = prepare_ini_parser_for_disk(
        config,
        enabled=should_encrypt,
        backend=backend,
        data_dir_path=effective_dir,
    )
    buf = io.StringIO()
    prepared.write(buf)
    atomic_write_text(path, buf.getvalue())
    return path


def decrypt_config_mapping(
    data: Mapping[str, Any],
    *,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return a deep copy of a JSON/dict config with all ``enc:v1:`` values decrypted."""
    return decrypt_config_dict(data, backend=backend, data_dir_path=data_dir_path)


def prepare_config_mapping_for_disk(
    data: Mapping[str, Any],
    *,
    enabled: bool,
    backend: str | None = None,
    data_dir_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return a deep copy of a JSON/dict config with sensitive fields encrypted iff ``enabled``."""
    return prepare_config_dict_for_disk(
        data,
        enabled=enabled,
        backend=backend,
        data_dir_path=data_dir_path,
    )
