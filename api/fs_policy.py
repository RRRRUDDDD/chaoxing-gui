"""Filesystem checks shared by download paths."""

import os
import stat
import sys
from pathlib import Path

_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
# macOS maps /var, /tmp, and /etc to /private/* via built-in root symlinks.
_MACOS_SYSTEM_ROOT_SYMLINKS = {
    "/var": "private/var",
    "/tmp": "private/tmp",
    "/etc": "private/etc",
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
            if _is_macos_system_root_symlink(candidate):
                continue
            raise ValueError("下载目录不能包含符号链接、目录联接或重解析点")
        if getattr(info, "st_file_attributes", 0) & _REPARSE_POINT:
            raise ValueError("下载目录不能包含符号链接、目录联接或重解析点")
    return path
