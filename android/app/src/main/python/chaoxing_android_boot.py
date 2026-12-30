"""Chaquopy Android 启动引导模块。

由 Kotlin ``ServerService`` 在后台线程调用：
1. 重定向 Python stdout/stderr 至 ``files/android_server.log``（同时保留原流输出到 Logcat）。
2. 自动解析 Chaquopy 解包后的 ``web/dist`` 静态目录及 ``certifi`` 根证书路径。
3. 在导入 ``app`` 之前设置运行环境变量并启动 ``api.android_runtime.start_android_server``。
"""

from __future__ import annotations

import json
import os
import sys
import threading
import traceback

_log_lock = threading.Lock()
_log_installed = False


class _TeeStream:
    """将 Python 输出同步写入原始流（Logcat）和持久化日志文件。"""

    def __init__(self, primary, log_path: str):
        self._primary = primary
        self._log_path = log_path
        self.encoding = "utf-8"

    def write(self, data: str) -> int:
        if not data:
            return 0
        if self._primary is not None:
            try:
                self._primary.write(data)
            except OSError:
                pass
        with _log_lock:
            try:
                with open(self._log_path, "a", encoding="utf-8", errors="replace") as fp:
                    fp.write(data)
            except OSError:
                pass
        return len(data)

    def flush(self) -> None:
        if self._primary is not None:
            try:
                self._primary.flush()
            except OSError:
                pass

    def isatty(self) -> bool:
        return False


def _install_log_redirect(log_file: str) -> None:
    global _log_installed
    if _log_installed or not log_file:
        return
    parent = os.path.dirname(os.path.abspath(log_file))
    if parent:
        os.makedirs(parent, exist_ok=True)
    sys.stdout = _TeeStream(sys.stdout, log_file)
    sys.stderr = _TeeStream(sys.stderr, log_file)
    _log_installed = True


def _configure_tls_ca_bundle() -> None:
    try:
        import certifi

        ca_path = certifi.where()
        if ca_path and os.path.isfile(ca_path):
            os.environ.setdefault("SSL_CERT_FILE", ca_path)
            os.environ.setdefault("REQUESTS_CA_BUNDLE", ca_path)
    except Exception as exc:
        sys.stderr.write(f"[chaoxing_android_boot] certifi 配置跳过: {exc}\n")


def start(
    data_dir: str,
    static_dir: str,
    launch_token: str,
    preferred_port: int = 18523,
    max_port: int = 18550,
    log_file: str = "",
) -> str:
    """启动本地 Flask/Werkzeug 服务，返回 JSON 字符串结果。"""
    resolved_log = log_file or os.path.join(data_dir, "android_server.log")
    _install_log_redirect(resolved_log)
    _configure_tls_ca_bundle()

    try:
        resolved_static = static_dir.strip() if static_dir else ""
        if not resolved_static:
            boot_dir = os.path.dirname(os.path.abspath(__file__))
            resolved_static = os.path.join(boot_dir, "web", "dist")

        from api.android_runtime import start_android_server

        info = start_android_server(
            data_dir=data_dir,
            static_dir=resolved_static,
            launch_token=launch_token,
            preferred_port=int(preferred_port),
            max_port=int(max_port),
        )
        return json.dumps({"ok": True, **info}, ensure_ascii=False)
    except Exception as exc:
        tb = traceback.format_exc()
        sys.stderr.write(f"[chaoxing_android_boot] 启动失败:\n{tb}\n")
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


def stop() -> str:
    """优雅停止本地服务并清理资源。"""
    try:
        from api.android_runtime import stop_android_server

        stop_android_server()
        return json.dumps({"ok": True}, ensure_ascii=False)
    except Exception as exc:
        tb = traceback.format_exc()
        sys.stderr.write(f"[chaoxing_android_boot] 停机失败:\n{tb}\n")
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)


def get_status() -> str:
    """查询当前 Android 后端运行状态。"""
    try:
        from api.android_runtime import get_android_server_state

        state = get_android_server_state()
        return json.dumps({"ok": True, "state": state}, ensure_ascii=False)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)
