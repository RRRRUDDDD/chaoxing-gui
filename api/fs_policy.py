"""Filesystem checks shared by download paths."""

import os
import re
import stat
import sys
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Optional

# Keep room for the ~160-char resource names the downloader generates under
# the classic MAX_PATH limit.
DOWNLOAD_DIR_MAX_LENGTH = 200
WINDOWS_RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL", *(f"{prefix}{number}" for prefix in ("COM", "LPT") for number in range(1, 10))}
)

_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
# macOS maps /var, /tmp, and /etc to /private/* via built-in root symlinks.
_MACOS_SYSTEM_ROOT_SYMLINKS = {
    "/var": "private/var",
    "/tmp": "private/tmp",
    "/etc": "private/etc",
}
# Android maps app data and primary external storage roots via built-in symlinks.
# Support multi-user / work-profile / dual-app user IDs (e.g. /data/user/10, /storage/emulated/10).
_ANDROID_SYSTEM_ROOT_SYMLINKS = {
    "/data/data": ("/data/user/0", "user/0"),
    "/sdcard": ("/storage/emulated/0", "/storage/self/primary", "/mnt/user/0/primary"),
    "/storage/self/primary": ("/storage/emulated/0", "/mnt/user/0/primary", "/mnt/user/0/emulated/0"),
}
_ANDROID_SYSTEM_ROOT_SYMLINK_PATTERNS = {
    "/data/data": re.compile(r"^(?:/data/)?user/\d+$"),
    "/sdcard": re.compile(r"^(?:/storage/emulated/\d+|/storage/self/primary|/mnt/user/\d+/primary)$"),
    "/storage/self/primary": re.compile(
        r"^(?:/storage/emulated/\d+|/mnt/user/\d+/primary|/mnt/user/\d+/emulated/\d+)$"
    ),
}


def _is_macos_system_root_symlink(candidate: Path) -> bool:
    if sys.platform != "darwin":
        return False
    expected = _MACOS_SYSTEM_ROOT_SYMLINKS.get(str(candidate))
    if expected is None:
        return False
    try:
        return os.readlink(candidate) == expected
    except OSError:
        return False


def _is_android_system_root_symlink(candidate: Path) -> bool:
    if os.environ.get("CHAOXING_ANDROID") != "1":
        return False
    key = str(candidate)
    expected = _ANDROID_SYSTEM_ROOT_SYMLINKS.get(key)
    posix_key = candidate.as_posix()
    pattern = _ANDROID_SYSTEM_ROOT_SYMLINK_PATTERNS.get(posix_key)
    if expected is None and pattern is None:
        return False
    try:
        target = os.readlink(candidate)
    except OSError:
        return False
    if expected is not None:
        if isinstance(expected, str) and target == expected:
            return True
        if not isinstance(expected, str) and target in expected:
            return True
    if pattern is not None and pattern.fullmatch(target):
        return True
    return False


def reject_links(path) -> Path:
    """Refuse a path whose existing parts include a symlink, junction or other
    reparse point; missing parts are fine. Returns the absolute path.
    """
    path = Path(path).absolute()
    for candidate in (path, *path.parents):
        try:
            info = candidate.lstat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        if stat.S_ISLNK(info.st_mode):
            if _is_macos_system_root_symlink(candidate) or _is_android_system_root_symlink(candidate):
                continue
            raise ValueError("下载目录不能包含符号链接、目录联接或重解析点")
        if getattr(info, "st_file_attributes", 0) & _REPARSE_POINT:
            raise ValueError("下载目录不能包含符号链接、目录联接或重解析点")
    return path


def parse_download_dir(value, *, platform: Optional[str] = None) -> Optional[str]:
    """Return a trimmed custom download directory, or None for the default."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("下载目录必须是有效路径")
    text = value.strip()
    if not text:
        return None
    if len(text) > DOWNLOAD_DIR_MAX_LENGTH:
        raise ValueError("下载目录路径过长，请选择更浅的目录")
    if any(ord(char) < 32 or char in '<>"|?*' for char in text):
        raise ValueError("下载目录包含无效字符")
    active_platform = sys.platform if platform is None else platform
    if active_platform == "win32":
        pure = PureWindowsPath(text)
        if not re.fullmatch(r"[A-Za-z]:", pure.drive) or not pure.is_absolute() or len(pure.parts) < 2:
            raise ValueError("下载目录必须是形如 D:\\Download 的本地盘符绝对路径")
        if any(segment in {".", ".."} for segment in re.split(r"[\\/]", text)[1:]):
            raise ValueError("下载目录包含无效的路径片段")
        for part in pure.parts[1:]:
            stem = part.split(".", 1)[0].rstrip(" ").upper()
            if (
                part in {".", ".."}
                or ":" in part
                or stem in WINDOWS_RESERVED_NAMES
                or part != part.rstrip(" .")
            ):
                raise ValueError("下载目录包含无效的路径片段")
        return text
    pure = PurePosixPath(text)
    if not pure.is_absolute() or len(pure.parts) < 2:
        if os.environ.get("CHAOXING_ANDROID") == "1":
            raise ValueError("下载目录必须是形如 /storage/emulated/0/Download 的绝对路径")
        raise ValueError("下载目录必须是形如 /home/user/Downloads 的绝对路径")
    if any(segment in {".", ".."} for segment in text.split("/")):
        raise ValueError("下载目录包含无效的路径片段")
    return text
