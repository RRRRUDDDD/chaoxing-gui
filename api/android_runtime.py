"""Android Chaquopy 进程内运行时（CHAOXING_ANDROID=1）。

职责：
1. 必须在导入 ``app`` 之前完成环境变量（``CHAOXING_DATA_DIR``、``CHAOXING_ANDROID``、
   ``CHAOXING_HEADLESS``、``CHAOXING_STATIC_DIR``）与工作目录初始化，避免导入期副作用写错目录。
2. 首选绑定固定回环端口 ``127.0.0.1:18523..18550``（全部被占用时回退 ``0``），
   保持 WebView Origin 稳定以持久化前端 ``localStorage``（登录态/主题/下载目录/聊天记录）。
3. 提供一次性引导鉴权端点 ``GET /__android_auth?token=<launch_token>``（下发
   ``HttpOnly; SameSite=Strict`` Cookie 并 302 跳转 ``/``）以及针对 ``/api/*`` 的
   ``Host`` + ``Origin`` + Cookie / ``X-Auth-Token`` 守卫。
4. 提供优雅停机 ``stop_android_server()``，严禁调用 ``os._exit()``（与 Android Service 共享进程）。
"""

from __future__ import annotations

import hmac
import logging
import os
import secrets
import socket
import sys
import threading
from typing import Any, Callable, Optional

from flask import Flask, jsonify, make_response, redirect, request
from werkzeug.serving import BaseWSGIServer, make_server

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT_START = 18523
DEFAULT_PORT_END = 18550

AUTH_BOOTSTRAP_PATH = "/__android_auth"
ANDROID_STATUS_PATH = "/api/android/status"
SESSION_COOKIE_NAME = "cx_android_session"
TOKEN_HEADER = "X-Auth-Token"

_runtime_lock = threading.RLock()
_runtime_state: dict[str, Any] = {}


def _format_status_summary(running_study: int, running_course_tool: int, running_agent: int = 0) -> str:
    total = running_study + running_course_tool + running_agent
    if total <= 0:
        return "空闲中"
    parts = []
    if running_study > 0:
        parts.append(f"{running_study} 个学习任务")
    if running_course_tool > 0:
        parts.append(f"{running_course_tool} 个课程工具任务")
    if running_agent > 0:
        parts.append(f"{running_agent} 个 AI 任务")
    return "正在运行 " + "、".join(parts)


def _collect_running_agent_count() -> int:
    try:
        from api.ai.agent_runs import agent_run_manager

        return max(0, int(agent_run_manager.active_count()))
    except Exception:
        return 0


def _resolve_default_task_store() -> Any:
    with _runtime_lock:
        app_module = _runtime_state.get("app_module")
    if app_module is None:
        app_module = sys.modules.get("app")
    if app_module is None:
        return None
    return getattr(app_module, "task_store", None)


def _collect_running_task_counts(task_store: Any) -> tuple[int, int]:
    if task_store is None:
        return 0, 0
    try:
        breakdown_fn = getattr(task_store, "running_task_counts", None)
        if callable(breakdown_fn):
            counts = breakdown_fn()
            if isinstance(counts, dict):
                study = max(0, int(counts.get("study", 0)))
                course_tool = max(0, int(counts.get("course_tool", 0)))
                return study, course_tool
        running_count_fn = getattr(task_store, "running_count", None)
        if callable(running_count_fn):
            return max(0, int(running_count_fn())), 0
    except Exception:
        return 0, 0
    return 0, 0


def build_android_status_payload(task_store: Any) -> dict[str, Any]:
    """构建 ``GET /api/android/status`` 的快速无阻塞状态响应（异常安全回退至 0）。"""
    running_study, running_course_tool = _collect_running_task_counts(task_store)
    running_agent = _collect_running_agent_count()
    active_tasks = running_study + running_course_tool + running_agent
    payload: dict[str, Any] = {
        "status": True,
        "activeTasks": active_tasks,
        "runningStudyTasks": running_study,
        "runningCourseToolTasks": running_course_tool,
        "summary": _format_status_summary(running_study, running_course_tool, running_agent),
    }
    if running_agent > 0:
        payload["runningAgentRuns"] = running_agent
    return payload


def _token_matches(candidate: str, expected: str) -> bool:
    if not candidate or not expected:
        return False
    return hmac.compare_digest(candidate.encode("utf-8"), expected.encode("utf-8"))


def _can_bind_port(host: str, port: int) -> bool:
    """使用独立 socket 探测端口可绑定性，避免 Werkzeug make_server 失败时直接 sys.exit(1)。"""
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((host, port))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def bind_android_server(
    flask_app: Flask,
    *,
    host: str = DEFAULT_HOST,
    port_start: int = DEFAULT_PORT_START,
    port_end: int = DEFAULT_PORT_END,
) -> tuple[BaseWSGIServer, int]:
    """在 ``[port_start, port_end]`` 内顺序探测可用回环端口，全部占用时回退系统随机端口 ``0``。"""
    if port_start > 0 and port_end >= port_start:
        for candidate_port in range(port_start, port_end + 1):
            if not _can_bind_port(host, candidate_port):
                continue
            try:
                server = make_server(host, candidate_port, flask_app, threaded=True)
                return server, int(server.server_address[1])
            except (OSError, SystemExit):
                continue
    server = make_server(host, 0, flask_app, threaded=True)
    return server, int(server.server_address[1])


SESSION_COOKIE_MAX_AGE = 7 * 24 * 3600


def _sanitize_bootstrap_next(raw_next: str) -> str:
    candidate = str(raw_next or "").strip()
    if (
        not candidate
        or not candidate.startswith("/")
        or candidate.startswith("//")
        or candidate.startswith(AUTH_BOOTSTRAP_PATH)
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in candidate)
    ):
        return "/"
    return candidate


def register_android_auth(
    flask_app: Flask,
    launch_token: str,
    port: int,
    *,
    host: str = DEFAULT_HOST,
    task_store_provider: Optional[Callable[[], Any]] = None,
) -> None:
    """注册 Android 本地回环鉴权引导路由、状态查询端点与 ``before_request`` 守卫。

    - ``GET /__android_auth?token=<launch_token>``：校验 ``Host``、可选 ``Origin`` 与 ``token``，
      通过后设置 ``cx_android_session``（``HttpOnly; SameSite=Strict; Path=/``）并 302 跳转至 ``/``。
    - ``GET /api/android/status``：返回当前活跃学习任务与课程工具任务数量及中文摘要，
      供 Android 前台服务管理 ``PARTIAL_WAKE_LOCK`` 与常驻通知文案（受 ``_android_auth_guard`` 保护）。
    - 全局 ``Host`` 校验：所有请求必须匹配 ``127.0.0.1:<port>``（防 DNS Rebinding）。
    - ``/api/*`` 鉴权：校验 ``Origin``（若携带必须严格等于 ``http://127.0.0.1:<port>``），
      以及 ``cx_android_session`` Cookie 或 ``X-Auth-Token`` 请求头。
    """
    if not launch_token:
        raise ValueError("launch_token 不能为空")

    expected_host = f"{host}:{int(port)}"
    expected_origin = f"http://{expected_host}"

    @flask_app.before_request
    def _android_auth_guard():
        if request.host != expected_host:
            return jsonify({"status": False, "msg": "bad host", "code": "ANDROID_AUTH_REQUIRED"}), 401

        path = request.path or ""
        if path == "/api" or path.startswith("/api/"):
            origin = request.headers.get("Origin")
            if origin is not None and origin != expected_origin:
                return jsonify({"status": False, "msg": "bad origin", "code": "ANDROID_AUTH_REQUIRED"}), 401

            cookie_token = request.cookies.get(SESSION_COOKIE_NAME, "")
            header_token = request.headers.get(TOKEN_HEADER, "")
            if not (
                _token_matches(cookie_token, launch_token)
                or _token_matches(header_token, launch_token)
            ):
                return jsonify({"status": False, "msg": "unauthorized", "code": "ANDROID_AUTH_REQUIRED"}), 401
        return None

    def _android_auth_bootstrap():
        if request.host != expected_host:
            return jsonify({"status": False, "msg": "bad host", "code": "ANDROID_AUTH_REQUIRED"}), 401
        origin = request.headers.get("Origin")
        if origin is not None and origin != expected_origin:
            return jsonify({"status": False, "msg": "bad origin", "code": "ANDROID_AUTH_REQUIRED"}), 401

        supplied = request.args.get("token", "")
        if not _token_matches(supplied, launch_token):
            return jsonify({"status": False, "msg": "unauthorized", "code": "ANDROID_AUTH_REQUIRED"}), 401

        target_path = _sanitize_bootstrap_next(request.args.get("next", "/"))
        response = make_response(redirect(target_path, code=302))
        response.set_cookie(
            SESSION_COOKIE_NAME,
            launch_token,
            max_age=SESSION_COOKIE_MAX_AGE,
            httponly=True,
            samesite="Strict",
            path="/",
        )
        response.headers["Cache-Control"] = "no-store"
        return response

    flask_app.add_url_rule(
        AUTH_BOOTSTRAP_PATH,
        endpoint="android_auth_bootstrap",
        view_func=_android_auth_bootstrap,
        methods=["GET"],
    )

    def _android_status():
        store = None
        if task_store_provider is not None:
            try:
                store = task_store_provider()
            except Exception:
                store = None
        else:
            store = _resolve_default_task_store()
        response = make_response(jsonify(build_android_status_payload(store)), 200)
        response.headers["Cache-Control"] = "no-store"
        return response

    flask_app.add_url_rule(
        ANDROID_STATUS_PATH,
        endpoint="android_runtime_status",
        view_func=_android_status,
        methods=["GET"],
    )


def prepare_android_environment(
    *,
    data_dir: str,
    static_dir: Optional[str] = None,
) -> str:
    """在导入 ``app`` 之前设置 Android 运行所需的环境变量与工作目录。"""
    resolved_data = os.path.abspath(data_dir)
    os.makedirs(resolved_data, exist_ok=True)
    os.environ["CHAOXING_DATA_DIR"] = resolved_data
    os.environ["CHAOXING_ANDROID"] = "1"
    os.environ["CHAOXING_HEADLESS"] = "1"
    if static_dir:
        os.environ["CHAOXING_STATIC_DIR"] = os.path.abspath(static_dir)
    os.chdir(resolved_data)
    return resolved_data


def get_android_server_state() -> Optional[dict[str, Any]]:
    """返回当前运行中的 Android 后端信息副本；未启动时返回 ``None``。"""
    with _runtime_lock:
        if not _runtime_state:
            return None
        return {
            "host": _runtime_state["host"],
            "port": _runtime_state["port"],
            "launch_token": _runtime_state["launch_token"],
            "bootstrap_url": _runtime_state["bootstrap_url"],
            "health_url": _runtime_state["health_url"],
            "status_url": _runtime_state["status_url"],
            "running": bool(_runtime_state["thread"].is_alive()),
        }


def start_android_server(
    *,
    data_dir: str,
    static_dir: Optional[str] = None,
    launch_token: Optional[str] = None,
    host: str = DEFAULT_HOST,
    preferred_port: int = DEFAULT_PORT_START,
    max_port: int = DEFAULT_PORT_END,
) -> dict[str, Any]:
    """初始化环境并启动进程内 Flask/Werkzeug 服务。

    若服务已在运行，则幂等返回当前活跃的端口与引导 URL，绝不重复拉起第二个实例。
    """
    with _runtime_lock:
        if _runtime_state and _runtime_state["thread"].is_alive():
            return get_android_server_state() or {}

        prepare_android_environment(data_dir=data_dir, static_dir=static_dir)
        logging.getLogger("werkzeug").setLevel(logging.WARNING)

        import app as app_module
        from api.ai import init_ai_runtime
        from api.logger import logger
        from api.privacy import redact

        try:
            init_ai_runtime()
        except Exception as exc:
            logger.warning("Android AI 运行时初始化失败: {}", redact(exc))

        effective_token = launch_token or secrets.token_urlsafe(32)
        effective_static = os.path.abspath(static_dir) if static_dir else app_module.STATIC_DIR
        flask_app = app_module.create_app(
            tauri_mode=False,
            android_mode=True,
            static_dir=effective_static,
        )

        server, actual_port = bind_android_server(
            flask_app,
            host=host,
            port_start=preferred_port,
            port_end=max_port,
        )
        register_android_auth(
            flask_app,
            effective_token,
            actual_port,
            host=host,
            task_store_provider=lambda: getattr(app_module, "task_store", None),
        )

        thread = threading.Thread(
            target=server.serve_forever,
            name="chaoxing-android-http",
            daemon=True,
        )
        thread.start()

        bootstrap_url = f"http://{host}:{actual_port}{AUTH_BOOTSTRAP_PATH}?token={effective_token}"
        health_url = f"http://{host}:{actual_port}/api/health"
        status_url = f"http://{host}:{actual_port}{ANDROID_STATUS_PATH}"
        _runtime_state.clear()
        _runtime_state.update(
            {
                "host": host,
                "port": actual_port,
                "launch_token": effective_token,
                "bootstrap_url": bootstrap_url,
                "health_url": health_url,
                "status_url": status_url,
                "server": server,
                "thread": thread,
                "app_module": app_module,
            }
        )
        logger.info("Android 本地后端已就绪: http://{}:{}", host, actual_port)
        return get_android_server_state() or {}


def stop_android_server(*, join_timeout: float = 3.0) -> None:
    """优雅停止本地 HTTP 服务并释放持久化/AI 资源，严禁调用 ``os._exit()``。"""
    with _runtime_lock:
        state = dict(_runtime_state)
        _runtime_state.clear()

    if not state:
        return

    server: Optional[BaseWSGIServer] = state.get("server")
    thread: Optional[threading.Thread] = state.get("thread")
    app_module = state.get("app_module")

    if server is not None:
        try:
            server.shutdown()
        except Exception as exc:
            logging.getLogger(__name__).warning("停止 Android HTTP 服务失败: %s", exc)
        try:
            server.server_close()
        except Exception as exc:
            logging.getLogger(__name__).warning("关闭 Android HTTP Socket 失败: %s", exc)

    if thread is not None and thread.is_alive():
        thread.join(timeout=max(0.0, float(join_timeout)))

    if app_module is not None:
        shutdown_fn = getattr(app_module, "shutdown_backend_resources", None)
        if callable(shutdown_fn):
            try:
                shutdown_fn()
            except Exception as exc:
                logging.getLogger(__name__).warning("Android 后端资源清理失败: %s", exc)


def _main(argv: Optional[list[str]] = None) -> int:
    """桌面端本地调试入口：模拟 Android 运行时启动并打印引导 URL。"""
    import argparse
    import time

    parser = argparse.ArgumentParser(description="Run Chaoxing-GUI in Android local-loopback runtime mode")
    parser.add_argument("--data-dir", default=os.environ.get("CHAOXING_DATA_DIR") or os.getcwd())
    parser.add_argument("--static-dir", default=os.environ.get("CHAOXING_STATIC_DIR") or None)
    parser.add_argument("--token", default=None)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT_START)
    args = parser.parse_args(argv)

    info = start_android_server(
        data_dir=args.data_dir,
        static_dir=args.static_dir,
        launch_token=args.token,
        preferred_port=args.port,
        max_port=max(args.port, DEFAULT_PORT_END),
    )
    print(f"Android runtime listening on http://{info['host']}:{info['port']}", flush=True)
    print(f"Bootstrap URL: {info['bootstrap_url']}", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        stop_android_server()
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
