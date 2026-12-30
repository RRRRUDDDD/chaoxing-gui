"""Android 运行时（api/android_runtime.py）、STATIC_DIR 覆盖与软链策略单元测试。"""

import json
import os
import socket
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from flask import Flask, jsonify

from api import android_runtime, course_tool_tasks
from api.fs_policy import reject_links
from api.shutdown import (
    ANDROID_SHUTDOWN_UNSUPPORTED_MSG,
    ShutdownManager,
    _execute_posix_shutdown,
)
from api.task_state import TaskNotFound, TaskStore

LAUNCH_TOKEN = "android-test-launch-token-987654321"


def _raw_http_request(
    port: int,
    path: str,
    *,
    method: str = "GET",
    host: str | None = None,
    origin: str | None = None,
    cookie: str | None = None,
    auth_token: str | None = None,
    body: dict | None = None,
):
    """经真实 socket 发送原始 HTTP 请求，可自由构造 Host/Origin/Cookie 头。"""
    sock = socket.create_connection(("127.0.0.1", port), timeout=5)
    req_lines = [f"{method} {path} HTTP/1.1"]
    req_lines.append(f"Host: {host if host is not None else f'127.0.0.1:{port}'}")
    if origin is not None:
        req_lines.append(f"Origin: {origin}")
    if cookie is not None:
        req_lines.append(f"Cookie: {cookie}")
    if auth_token is not None:
        req_lines.append(f"{android_runtime.TOKEN_HEADER}: {auth_token}")
    req_lines.append("Connection: close")
    payload_str = ""
    if body is not None:
        payload_str = json.dumps(body)
        req_lines.append("Content-Type: application/json")
        req_lines.append(f"Content-Length: {len(payload_str.encode('utf-8'))}")
    raw_req = ("\r\n".join(req_lines) + "\r\n\r\n" + payload_str).encode("utf-8")
    sock.sendall(raw_req)
    chunks = []
    while True:
        try:
            chunk = sock.recv(4096)
        except OSError:
            break
        if not chunk:
            break
        chunks.append(chunk)
    sock.close()
    raw = b"".join(chunks)
    head, _, response_body = raw.partition(b"\r\n\r\n")
    lines = head.split(b"\r\n")
    status = int(lines[0].split()[1])
    headers: dict[str, str] = {}
    set_cookies: list[str] = []
    for line in lines[1:]:
        k, _, v = line.partition(b":")
        key = k.decode("latin-1").strip().lower()
        val = v.decode("latin-1").strip()
        if key == "set-cookie":
            set_cookies.append(val)
        headers[key] = val
    return status, headers, set_cookies, response_body


class AndroidAuthGuardTests(unittest.TestCase):
    def setUp(self):
        self.app = Flask(__name__)

        @self.app.route("/")
        def index():
            return "<html>ok</html>", 200

        @self.app.route("/api/health", methods=["GET"])
        def health():
            return jsonify({"status": True, "msg": "OK"})

        @self.app.route("/api/echo", methods=["POST"])
        def echo():
            return jsonify({"status": True, "echo": True})

        self.server, self.port = android_runtime.bind_android_server(
            self.app,
            port_start=0,
            port_end=0,
        )
        android_runtime.register_android_auth(self.app, LAUNCH_TOKEN, self.port)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def test_bootstrap_sets_httponly_cookie_and_redirects(self):
        status, headers, set_cookies, _ = _raw_http_request(
            self.port,
            f"/{android_runtime.AUTH_BOOTSTRAP_PATH.lstrip('/')}?token={LAUNCH_TOKEN}",
        )
        self.assertEqual(status, 302)
        self.assertTrue(headers.get("location", "").endswith("/"))
        self.assertEqual(headers.get("cache-control"), "no-store")
        self.assertEqual(len(set_cookies), 1)
        cookie_hdr = set_cookies[0]
        self.assertIn(f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}", cookie_hdr)
        self.assertIn("httponly", cookie_hdr.lower())
        self.assertIn("samesite=strict", cookie_hdr.lower())

        # Using the issued cookie allows subsequent /api/* calls
        cookie_pair = cookie_hdr.split(";", 1)[0]
        api_status, _, _, body = _raw_http_request(
            self.port,
            "/api/health",
            cookie=cookie_pair,
            origin=f"http://127.0.0.1:{self.port}",
        )
        self.assertEqual(api_status, 200)
        self.assertTrue(json.loads(body)["status"])

    def test_bootstrap_rejects_bad_token_or_forged_host_or_origin(self):
        bad_token_status, _, set_cookies, _ = _raw_http_request(
            self.port,
            f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token=wrong",
        )
        self.assertEqual(bad_token_status, 401)
        self.assertEqual(set_cookies, [])

        bad_host_status, _, _, _ = _raw_http_request(
            self.port,
            f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token={LAUNCH_TOKEN}",
            host="evil.example.com",
        )
        self.assertEqual(bad_host_status, 401)

        bad_origin_status, _, _, _ = _raw_http_request(
            self.port,
            f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token={LAUNCH_TOKEN}",
            origin="https://evil.example.com",
        )
        self.assertEqual(bad_origin_status, 401)

    def test_api_requires_cookie_or_header_and_blocks_bad_origin_or_host(self):
        # Missing auth -> 401
        status, _, _, _ = _raw_http_request(self.port, "/api/health")
        self.assertEqual(status, 401)

        # Wrong cookie -> 401
        status, _, _, _ = _raw_http_request(
            self.port,
            "/api/health",
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}=wrong",
        )
        self.assertEqual(status, 401)

        # Forged Origin with valid cookie -> 401
        status, _, _, _ = _raw_http_request(
            self.port,
            "/api/echo",
            method="POST",
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}",
            origin="http://evil.local",
            body={"a": 1},
        )
        self.assertEqual(status, 401)

        # Forged Host with valid cookie -> 401
        status, _, _, _ = _raw_http_request(
            self.port,
            "/api/health",
            host="127.0.0.1:1",
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}",
        )
        self.assertEqual(status, 401)

        # Valid X-Auth-Token header -> 200
        status, _, _, body = _raw_http_request(
            self.port,
            "/api/health",
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["msg"], "OK")

        # Valid same-origin POST with cookie -> 200
        status, _, _, body = _raw_http_request(
            self.port,
            "/api/echo",
            method="POST",
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}",
            origin=f"http://127.0.0.1:{self.port}",
            body={"x": 1},
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["echo"])


class PortProbingTests(unittest.TestCase):
    def test_probing_skips_occupied_port_and_falls_back_to_ephemeral(self):
        app = Flask(__name__)

        # Reserve two consecutive ports using raw sockets
        blocker1 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocker1.bind(("127.0.0.1", 0))
        blocker1.listen(1)
        p1 = blocker1.getsockname()[1]

        try:
            # Range of [p1, p1] -> must fall back to ephemeral port != p1
            server, chosen = android_runtime.bind_android_server(
                app,
                port_start=p1,
                port_end=p1,
            )
            try:
                self.assertNotEqual(chosen, p1)
                self.assertGreater(chosen, 0)
            finally:
                server.server_close()

            # Range starting at occupied p1 up to p1 + 5 -> selects an available port in range or ephemeral
            server2, chosen2 = android_runtime.bind_android_server(
                app,
                port_start=p1,
                port_end=p1 + 5,
            )
            try:
                self.assertNotEqual(chosen2, p1)
                self.assertGreater(chosen2, 0)
            finally:
                server2.server_close()
        finally:
            blocker1.close()


class AndroidServerLifecycleTests(unittest.TestCase):
    def tearDown(self):
        android_runtime.stop_android_server()

    def test_start_and_stop_server_with_custom_static_dir_no_os_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_path = os.path.join(tmp, "data")
            static_path = os.path.join(tmp, "static")
            os.makedirs(static_path, exist_ok=True)
            with open(os.path.join(static_path, "index.html"), "w", encoding="utf-8") as fh:
                fh.write("<!doctype html><title>Android Smoke</title>")

            orig_cwd = os.getcwd()
            env_backup = {
                k: os.environ.get(k)
                for k in ("CHAOXING_DATA_DIR", "CHAOXING_ANDROID", "CHAOXING_HEADLESS", "CHAOXING_STATIC_DIR")
            }
            try:
                import app as app_module

                with patch("os._exit", side_effect=AssertionError("os._exit must not be called")), \
                        patch.object(app_module, "shutdown_backend_resources") as shutdown_mock:
                    info = android_runtime.start_android_server(
                        data_dir=data_path,
                        static_dir=static_path,
                        launch_token=LAUNCH_TOKEN,
                        preferred_port=0,
                        max_port=0,
                    )
                    self.assertTrue(info["running"])
                    port = info["port"]

                    # Idempotent second start returns the same server
                    info2 = android_runtime.start_android_server(
                        data_dir=data_path,
                        static_dir=static_path,
                        launch_token="different-token-ignored",
                        preferred_port=0,
                        max_port=0,
                    )
                    self.assertEqual(info2["port"], port)
                    self.assertEqual(info2["launch_token"], LAUNCH_TOKEN)

                    # Bootstrap -> index served from custom static_dir -> /api/health works
                    status, _, cookies, _ = _raw_http_request(
                        port,
                        f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token={LAUNCH_TOKEN}",
                    )
                    self.assertEqual(status, 302)
                    cookie_pair = cookies[0].split(";", 1)[0]

                    idx_status, _, _, idx_body = _raw_http_request(port, "/", cookie=cookie_pair)
                    self.assertEqual(idx_status, 200)
                    self.assertIn(b"Android Smoke", idx_body)

                    api_status, _, _, api_body = _raw_http_request(port, "/api/health", cookie=cookie_pair)
                    self.assertEqual(api_status, 200)
                    self.assertTrue(json.loads(api_body)["status"])

                    # /api/android/status works via X-Auth-Token as polled by ServerService.kt
                    status_code, status_headers, _, status_body = _raw_http_request(
                        port,
                        android_runtime.ANDROID_STATUS_PATH,
                        auth_token=LAUNCH_TOKEN,
                    )
                    self.assertEqual(status_code, 200)
                    self.assertEqual(status_headers.get("cache-control"), "no-store")
                    status_payload = json.loads(status_body)
                    self.assertTrue(status_payload["status"])
                    self.assertEqual(status_payload["activeTasks"], 0)
                    self.assertEqual(status_payload["runningStudyTasks"], 0)
                    self.assertEqual(status_payload["runningCourseToolTasks"], 0)
                    self.assertEqual(status_payload["summary"], "空闲中")

                    # Stop gracefully without calling os._exit
                    android_runtime.stop_android_server()
                    self.assertIsNone(android_runtime.get_android_server_state())
                    shutdown_mock.assert_called_once()
            finally:
                os.chdir(orig_cwd)
                for key, old_val in env_backup.items():
                    if old_val is None:
                        os.environ.pop(key, None)
                    else:
                        os.environ[key] = old_val


class AndroidFsPolicyTests(unittest.TestCase):
    def test_android_system_root_symlinks_allowed_only_when_android_env_enabled(self):
        fake_link = SimpleNamespace(st_mode=stat.S_IFLNK, st_file_attributes=0)
        fake_dir = SimpleNamespace(st_mode=stat.S_IFDIR, st_file_attributes=0)
        data_root = Path("/data/data").absolute()
        sdcard_root = Path("/sdcard").absolute()
        target_data = Path("/data/data/com.chaoxing.gui/files/downloads")
        target_sdcard = Path("/sdcard/Download/chaoxing")

        allow_map = {
            str(data_root): ("/data/user/0", "user/0"),
            str(sdcard_root): ("/storage/emulated/0", "/storage/self/primary"),
        }

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch("api.fs_policy._ANDROID_SYSTEM_ROOT_SYMLINKS", allow_map), \
                patch("api.fs_policy.os.readlink", side_effect=lambda p: "/data/user/0" if p == data_root else "/storage/emulated/0"), \
                patch.object(Path, "lstat", lambda p: fake_link if p in (data_root, sdcard_root) else fake_dir):
            self.assertEqual(reject_links(target_data), target_data.absolute())
            self.assertEqual(reject_links(target_sdcard), target_sdcard.absolute())

        # Without CHAOXING_ANDROID=1, the same symlink is rejected
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "0"}), \
                patch("api.fs_policy._ANDROID_SYSTEM_ROOT_SYMLINKS", allow_map), \
                patch("api.fs_policy.os.readlink", return_value="/data/user/0"), \
                patch.object(Path, "lstat", lambda p: fake_link if p == data_root else fake_dir):
            with self.assertRaisesRegex(ValueError, "符号链接"):
                reject_links(target_data)

        # Even with CHAOXING_ANDROID=1, arbitrary user symlinks are still rejected
        user_link = Path("/data/data/com.chaoxing.gui/files/evil_link").absolute()
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch("api.fs_policy._ANDROID_SYSTEM_ROOT_SYMLINKS", allow_map), \
                patch("api.fs_policy.os.readlink", return_value="/etc"), \
                patch.object(Path, "lstat", lambda p: fake_link if p == user_link else fake_dir):
            with self.assertRaisesRegex(ValueError, "符号链接"):
                reject_links(user_link)


class AndroidStatusEndpointTests(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)
        self.app = Flask(__name__)
        self.server, self.port = android_runtime.bind_android_server(
            self.app,
            port_start=0,
            port_end=0,
        )
        android_runtime.register_android_auth(
            self.app,
            LAUNCH_TOKEN,
            self.port,
            task_store_provider=lambda: self.store,
        )
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def test_status_enforces_auth_host_and_origin(self):
        # Missing auth -> 401
        code, _, _, _ = _raw_http_request(self.port, android_runtime.ANDROID_STATUS_PATH)
        self.assertEqual(code, 401)

        # Wrong token -> 401
        code, _, _, _ = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            auth_token="wrong-token",
        )
        self.assertEqual(code, 401)

        # Forged Host with valid token -> 401
        code, _, _, _ = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            host="evil.local:18523",
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(code, 401)

        # Forged Origin with valid cookie -> 401
        code, _, _, _ = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}",
            origin="http://evil.local",
        )
        self.assertEqual(code, 401)

    def test_status_reports_idle_study_and_course_tool_counts(self):
        # Initially idle
        code, headers, _, body = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(code, 200)
        self.assertEqual(headers.get("cache-control"), "no-store")
        self.assertEqual(
            json.loads(body),
            {
                "status": True,
                "activeTasks": 0,
                "runningStudyTasks": 0,
                "runningCourseToolTasks": 0,
                "summary": "空闲中",
            },
        )

        # One running study task
        study_id = self.store.create("alice", {"progress": 0, "total": 2}, {"courses": []})
        code, _, _, body = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(code, 200)
        self.assertEqual(
            json.loads(body),
            {
                "status": True,
                "activeTasks": 1,
                "runningStudyTasks": 1,
                "runningCourseToolTasks": 0,
                "summary": "正在运行 1 个学习任务",
            },
        )

        # Add a running course-tool task on another account
        tool_id = self.store.create(
            "bob",
            {"task_type": "video_time", "progress": 0, "total": 1},
            {"courses": [], "tool": {}},
        )
        code, _, _, body = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            cookie=f"{android_runtime.SESSION_COOKIE_NAME}={LAUNCH_TOKEN}",
            origin=f"http://127.0.0.1:{self.port}",
        )
        self.assertEqual(code, 200)
        self.assertEqual(
            json.loads(body),
            {
                "status": True,
                "activeTasks": 2,
                "runningStudyTasks": 1,
                "runningCourseToolTasks": 1,
                "summary": "正在运行 1 个学习任务、1 个课程工具任务",
            },
        )

        # Add an interrupted task and a finished task — neither should be counted as active
        interrupted_id = self.store.create("carol", {"progress": 0, "total": 1}, {"courses": []})
        self.store.interrupt(interrupted_id, "restarted")
        self.store.finish(study_id, "completed")

        code, _, _, body = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(code, 200)
        self.assertEqual(
            json.loads(body),
            {
                "status": True,
                "activeTasks": 1,
                "runningStudyTasks": 0,
                "runningCourseToolTasks": 1,
                "summary": "正在运行 1 个课程工具任务",
            },
        )

        # Finish remaining course-tool task -> back to idle
        self.store.finish(tool_id, "completed")
        code, _, _, body = _raw_http_request(
            self.port,
            android_runtime.ANDROID_STATUS_PATH,
            auth_token=LAUNCH_TOKEN,
        )
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(body)["activeTasks"], 0)
        self.assertEqual(json.loads(body)["summary"], "空闲中")

    def test_status_falls_back_gracefully_on_internal_error(self):
        broken_store = MagicMock()
        broken_store.running_task_counts.side_effect = RuntimeError("store exploded")
        payload = android_runtime.build_android_status_payload(broken_store)
        self.assertEqual(
            payload,
            {
                "status": True,
                "activeTasks": 0,
                "runningStudyTasks": 0,
                "runningCourseToolTasks": 0,
                "summary": "空闲中",
            },
        )


class AndroidOpenDownloadDirectoryTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)
        self.data_dir = Path(self.tempdir.name)
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)

    def _create_download_task(self, *, output_dir: Path | None = None, account: str = "alice") -> str:
        tool_details = {"purpose": "download", "resources": [], "results": []}
        if output_dir is not None:
            tool_details["output_dir"] = str(output_dir.resolve())
        return self.store.create(
            account,
            {"task_type": "download", "progress": 1, "total": 1},
            {"courses": [], "tool": tool_details},
        )

    def test_android_open_download_directory_skips_os_openers_and_guides_user(self):
        out_dir = self.data_dir / "downloads" / "demo"
        out_dir.mkdir(parents=True)
        task_id = self._create_download_task(output_dir=out_dir)

        for platform_name in ("win32", "darwin", "linux"):
            with self.subTest(platform=platform_name), \
                    patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                    patch("api.course_tool_tasks.sys.platform", platform_name), \
                    patch("api.course_tool_tasks.os.startfile", create=True) as startfile_mock, \
                    patch("api.course_tool_tasks.subprocess.Popen") as popen_mock:
                with self.assertRaises(ValueError) as ctx:
                    course_tool_tasks.open_download_directory(self.store, "alice", task_id, self.data_dir)
                msg = str(ctx.exception)
                self.assertIn(str(out_dir.resolve()), msg)
                self.assertIn("请在手机文件管理器的下载目录查看，或点击应用内打开目录", msg)
                startfile_mock.assert_not_called()
                popen_mock.assert_not_called()

    def test_android_open_download_directory_preserves_validation_and_http_400(self):
        import app as web

        out_dir = self.data_dir / "downloads" / "demo-http"
        out_dir.mkdir(parents=True)
        task_id = self._create_download_task(output_dir=out_dir)

        # Wrong account still raises TaskNotFound
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}):
            with self.assertRaises(TaskNotFound):
                course_tool_tasks.open_download_directory(self.store, "bob", task_id, self.data_dir)

        # HTTP endpoint translates ValueError cleanly into 400 JSON without spawning openers
        client = web.app.test_client()
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch.object(web, "task_store", self.store), \
                patch.object(web, "DATA_DIR", str(self.data_dir)), \
                patch("api.course_tool_tasks.os.startfile", create=True) as startfile_mock, \
                patch("api.course_tool_tasks.subprocess.Popen") as popen_mock:
            resp = client.post(f"/api/task/{task_id}/open-downloads", json={"username": "alice"})
            self.assertEqual(resp.status_code, 400)
            body = resp.get_json()
            self.assertFalse(body["status"])
            self.assertIn("请在手机文件管理器的下载目录查看，或点击应用内打开目录", body["msg"])
            startfile_mock.assert_not_called()
            popen_mock.assert_not_called()


class AndroidShutdownGuardTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.store = TaskStore(ttl_seconds=60, clock=lambda: self.now, wall_time=lambda: self.now)
        self.addCleanup(self.store.close)

    def _create_task(self, *, shutdown_on_complete: bool = True) -> str:
        return self.store.create(
            "alice",
            {"progress": 0, "total": 1, "shutdown_on_complete": shutdown_on_complete},
            {"courses": [], "active_jobs": {}},
        )

    def test_android_refuses_shutdown_without_spawning_subprocesses_or_timers(self):
        for platform_name in ("win32", "darwin", "linux"):
            with self.subTest(platform=platform_name):
                runner = MagicMock()
                manager = ShutdownManager(
                    delay=60,
                    wall_time=lambda: self.now,
                    runner=runner,
                    platform=platform_name,
                )
                self.addCleanup(manager.reset)
                task_id = self._create_task(shutdown_on_complete=True)

                with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}):
                    info = manager.finish_task(self.store, task_id, "completed")
                    self.assertEqual(
                        info,
                        {"state": "failed", "error": ANDROID_SHUTDOWN_UNSUPPORTED_MSG},
                    )
                    runner.assert_not_called()
                    self.assertIsNone(manager._timer)

                    status = self.store.get_status(task_id)
                    self.assertEqual(status["status"], "completed")
                    self.assertEqual(status["shutdown"], info)
                    logs = self.store.read_logs(task_id, 0)["data"]
                    self.assertTrue(
                        any(ANDROID_SHUTDOWN_UNSUPPORTED_MSG in entry["message"] for entry in logs)
                    )

                    # Direct posix helper must also refuse under CHAOXING_ANDROID=1
                    _execute_posix_shutdown(runner, platform_name)
                    runner.assert_not_called()

    def test_android_cancel_for_task_never_spawns_shutdown_abort(self):
        runner = MagicMock()
        manager = ShutdownManager(
            delay=60,
            wall_time=lambda: self.now,
            runner=runner,
            platform="win32",
        )
        self.addCleanup(manager.reset)
        task_id = self._create_task(shutdown_on_complete=True)

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}):
            # Disarming a running task succeeds cleanly without spawning commands
            res = manager.cancel_for_task(self.store, task_id, "alice")
            self.assertEqual(res, {"state": "cancelled"})
            runner.assert_not_called()

            # Even if a task status says scheduled, _cancel_os never runs shutdown /a on Android
            with self.store.edit(task_id) as task:
                task.status["shutdown"] = {"state": "scheduled"}
            res2 = manager.cancel_for_task(self.store, task_id, "alice")
            self.assertEqual(res2, {"state": "cancelled"})
            runner.assert_not_called()


class AndroidLoggerEnqueueFallbackTests(unittest.TestCase):
    def test_should_enqueue_logs_disabled_on_android(self):
        from api.logger import should_enqueue_logs

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}):
            self.assertFalse(should_enqueue_logs())
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "0"}):
            self.assertTrue(should_enqueue_logs())

    def test_add_log_sink_falls_back_on_sem_open_oserror(self):
        from api import logger as logger_mod

        calls = []

        def fake_add(sink, **kwargs):
            calls.append(kwargs.get("enqueue"))
            if kwargs.get("enqueue"):
                raise OSError("sem_open not implemented")
            return 99

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "0"}), \
                patch.object(logger_mod.logger, "add", side_effect=fake_add):
            sink_id = logger_mod.add_log_sink(lambda msg: None)
        self.assertEqual(sink_id, 99)
        self.assertEqual(calls, [True, False])

    def test_task_log_sink_uses_non_enqueued_sink_on_android(self):
        from api import logger as logger_mod
        from api.task_logging import task_log_sink

        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        task_id = store.create("alice", {"status": "running", "username": "alice"}, {})

        captured_enqueue = []
        real_add = logger_mod.logger.add

        def spy_add(sink, **kwargs):
            captured_enqueue.append(kwargs.get("enqueue"))
            return real_add(sink, **kwargs)

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch.object(logger_mod.logger, "add", side_effect=spy_add):
            with task_log_sink(store, task_id):
                logger_mod.logger.info("android task log ok")

        self.assertEqual(captured_enqueue, [False])
        logs = store.read_logs(task_id, 0)["data"]
        self.assertTrue(any("android task log ok" in entry["message"] for entry in logs))


class Phase1CapabilitiesAndRestartTests(unittest.TestCase):
    def test_capabilities_endpoint_android_vs_desktop(self):
        import app as web

        android_app = web.create_app(android_mode=True, tauri_mode=False)
        android_client = android_app.test_client()
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1", "CHAOXING_ANDROID_DOWNLOAD_DIR": "/sdcard/Download/CX"}):
            resp = android_client.get("/api/capabilities")
            self.assertEqual(resp.status_code, 200)
            body = resp.get_json()
            self.assertTrue(body["status"])
            data = body["data"]
            self.assertEqual(data["platform"], "android")
            self.assertTrue(data["is_android"])
            self.assertEqual(data["default_download_dir"], "/sdcard/Download/CX")
            caps = data["capabilities"]
            self.assertFalse(caps["shutdown"])
            self.assertFalse(caps["local_ocs_server"])
            self.assertFalse(caps["windows_toast"])
            self.assertTrue(caps["http_file_downloads"])

        desktop_app = web.create_app(android_mode=False, tauri_mode=False)
        desktop_client = desktop_app.test_client()
        with patch.dict(os.environ, {"CHAOXING_ANDROID": "0"}):
            resp = desktop_client.get("/api/capabilities")
            self.assertEqual(resp.status_code, 200)
            data = resp.get_json()["data"]
            self.assertFalse(data["is_android"])
            self.assertTrue(data["capabilities"]["shutdown"])
            self.assertTrue(data["capabilities"]["local_ocs_server"])

    def test_android_rejects_shutdown_and_local_ocs_server(self):
        from api import web_tasks
        from api.ai import init_ai_runtime
        from api.ai.routes import _toggle_server
        from api.ai.tools.chaoxing_tools import register_chaoxing_tools
        from api.ai.tools.registry import ToolRegistry

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}):
            with self.assertRaisesRegex(ValueError, "不支持完成后自动关机"):
                web_tasks.build_study_config({
                    "username": "u",
                    "password": "p",
                    "course_list": ["100"],
                    "shutdown_on_complete": True,
                })
            with self.assertRaisesRegex(ValueError, "不支持完成后自动关机"):
                web_tasks.build_tool_config(
                    {
                        "username": "u",
                        "password": "p",
                        "task_type": "visits",
                        "course_list": ["100"],
                        "shutdown_on_complete": True,
                    },
                    load_web_config_fn=lambda: {},
                )

            with patch("api.ai.get_ai_server") as server_mock:
                init_ai_runtime()
                server_mock.assert_not_called()

            with self.assertRaisesRegex(ValueError, "本地 OCS"):
                _toggle_server(MagicMock(), MagicMock(), {"enable": True})

            registry = ToolRegistry()
            register_chaoxing_tools(registry)
            self.assertIsNone(registry.get("chaoxing_cancel_shutdown"))
            start_spec = registry.get("chaoxing_start_study")
            self.assertIsNotNone(start_spec)
            self.assertNotIn("shutdown_on_complete", start_spec.parameters["properties"])

    def test_task_store_restart_and_cancel_all_running(self):
        store = TaskStore(ttl_seconds=60, cleanup_interval=0.05)
        try:
            tid = store.create("alice", {"progress": 0, "total": 1}, {"courses": []})
            cancelled = store.cancel_all_running()
            self.assertEqual(cancelled, 1)
            self.assertTrue(store.is_cancelled(tid))
            store.close()
            self.assertFalse(store._cleaner.is_alive())
            # Creating another task after close restarts the cleaner cleanly
            tid2 = store.create("bob", {"progress": 0, "total": 1}, {"courses": []})
            self.assertTrue(tid2)
            self.assertIsNotNone(store._cleaner)
            self.assertTrue(store._cleaner.is_alive())
        finally:
            store.close()

    def test_diagnostic_report_includes_android_version_and_boot_log_tail(self):
        from api.privacy import build_diagnostic_report

        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "android_server.log").write_text(
                "[2026-01-01 00:00:00.000][ServerService] Backend ready\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"CHAOXING_ANDROID": "1", "CHAOXING_APP_VERSION": "1.6.9-android"}):
                report = build_diagnostic_report(data_dir=tmp, include_logs=True)
            self.assertEqual(report["environment"]["version"], "1.6.9-android")
            self.assertTrue(report["environment"]["is_android"])
            self.assertIn("Android", report["environment"]["os"])
            self.assertIn("Backend ready", report["markdown"])

    def test_bootstrap_cookie_max_age_and_safe_next_redirect(self):
        flask_app = Flask(__name__)
        server, port = android_runtime.bind_android_server(flask_app, port_start=0, port_end=0)
        android_runtime.register_android_auth(flask_app, LAUNCH_TOKEN, port)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            status, headers, cookies, _ = _raw_http_request(
                port,
                f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token={LAUNCH_TOKEN}&next=/settings/preferences",
            )
            self.assertEqual(status, 302)
            self.assertTrue(headers.get("location", "").endswith("/settings/preferences"))
            self.assertIn("max-age=", cookies[0].lower())

            # Unsafe protocol-relative next falls back to /
            status2, headers2, _, _ = _raw_http_request(
                port,
                f"{android_runtime.AUTH_BOOTSTRAP_PATH}?token={LAUNCH_TOKEN}&next=//evil.example",
            )
            self.assertEqual(status2, 302)
            self.assertTrue(headers2.get("location", "").endswith("/"))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)


class Phase2StreamingDownloadAndFsPolicyTests(unittest.TestCase):
    def test_android_multi_user_symlinks_allowed(self):
        import re as _re

        fake_link = SimpleNamespace(st_mode=stat.S_IFLNK, st_file_attributes=0)
        fake_dir = SimpleNamespace(st_mode=stat.S_IFDIR, st_file_attributes=0)
        data_root = Path("/data/data").absolute()
        sdcard_root = Path("/sdcard").absolute()
        target_data = Path("/data/data/com.chaoxing.gui/files/downloads")
        target_sdcard = Path("/sdcard/Download/chaoxing")

        pattern_map = {
            data_root.as_posix(): _re.compile(r"^(?:/data/)?user/\d+$"),
            sdcard_root.as_posix(): _re.compile(r"^(?:/storage/emulated/\d+|/storage/self/primary|/mnt/user/\d+/primary)$"),
        }

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch("api.fs_policy._ANDROID_SYSTEM_ROOT_SYMLINK_PATTERNS", pattern_map), \
                patch("api.fs_policy.os.readlink", side_effect=lambda p: "/data/user/10" if p == data_root else "/storage/emulated/10"), \
                patch.object(Path, "lstat", lambda p: fake_link if p in (data_root, sdcard_root) else fake_dir):
            self.assertEqual(reject_links(target_data), target_data.absolute())
            self.assertEqual(reject_links(target_sdcard), target_sdcard.absolute())

    def test_task_streaming_download_listing_and_file_stream(self):
        import app as web

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            out_dir = data_dir / "downloads" / "task_dl"
            out_dir.mkdir(parents=True)
            pdf_file = out_dir / "高等数学讲义.pdf"
            payload = b"%PDF-1.4\nhello mobile stream\n"
            pdf_file.write_bytes(payload)

            store = TaskStore(ttl_seconds=60)
            self.addCleanup(store.close)
            task_id = store.create(
                "alice",
                {"task_type": "download", "status": "completed", "progress": 1, "total": 1},
                {
                    "courses": [],
                    "tool": {
                        "purpose": "download",
                        "output_dir": str(out_dir.resolve()),
                        "resources": [],
                        "results": [
                            {
                                "id": "res_1",
                                "name": "高等数学讲义.pdf",
                                "status": "completed",
                                "bytes": len(payload),
                                "path": str(pdf_file.resolve()),
                            }
                        ],
                    },
                },
            )

            client = web.create_app(android_mode=True, tauri_mode=False).test_client()
            with patch.object(web, "task_store", store), patch.object(web, "DATA_DIR", str(data_dir)):
                list_resp = client.get(f"/api/task/{task_id}/downloads")
                self.assertEqual(list_resp.status_code, 200)
                list_body = list_resp.get_json()
                self.assertTrue(list_body["status"])
                self.assertEqual(len(list_body["data"]["files"]), 1)
                self.assertEqual(list_body["data"]["files"][0]["id"], "res_1")

                dl_resp = client.get(f"/api/task/{task_id}/downloads/res_1")
                self.assertEqual(dl_resp.status_code, 200)
                self.assertEqual(dl_resp.data, payload)
                self.assertIn("UTF-8''", dl_resp.headers.get("Content-Disposition", ""))
                self.assertEqual(dl_resp.headers.get("Cache-Control"), "no-store")

    def test_streaming_question_bank_export_json_and_csv(self):
        from api.ai.config import AIConfigStore
        from api.ai.db import AIDB
        from api.ai.routes import create_ai_blueprint

        with tempfile.TemporaryDirectory() as tmp:
            db = AIDB(os.path.join(tmp, "ai.db"))
            try:
                db.save_question({
                    "question": "什么是 TCP 协议？",
                    "options": "A. 传输层\nB. 应用层",
                    "questionType": "single",
                    "answer": "传输层",
                    "explanation": "面向连接的传输层协议",
                })

                test_app = Flask(__name__)
                cfg = AIConfigStore(os.path.join(tmp, "ai_cfg.json"))
                test_app.register_blueprint(create_ai_blueprint(lambda: db, lambda: cfg, MagicMock, MagicMock))
                tclient = test_app.test_client()

                resp_json = tclient.get("/api/ai/questions/export?format=json")
                self.assertEqual(resp_json.status_code, 200)
                self.assertEqual(resp_json.headers.get("Cache-Control"), "no-store")
                self.assertIn("attachment;", resp_json.headers.get("Content-Disposition", ""))
                parsed = json.loads(resp_json.data.decode("utf-8"))
                self.assertEqual(len(parsed), 1)
                self.assertEqual(parsed[0]["answer"], "传输层")

                resp_csv = tclient.get("/api/ai/questions/export?format=csv")
                self.assertEqual(resp_csv.status_code, 200)
                csv_text = resp_csv.data.decode("utf-8")
                self.assertIn("什么是 TCP 协议？", csv_text)
                self.assertIn("传输层", csv_text)
            finally:
                db.close()


class Phase4QrCaptchaAndBackgroundTests(unittest.TestCase):
    def test_android_status_counts_active_agent_runs(self):
        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        with patch("api.ai.agent_runs.agent_run_manager.active_count", return_value=2):
            payload = android_runtime.build_android_status_payload(store)
        self.assertEqual(payload["activeTasks"], 2)
        self.assertEqual(payload["runningAgentRuns"], 2)
        self.assertIn("2 个 AI 任务", payload["summary"])

    def test_android_captcha_ocr_short_circuits_without_probing(self):
        from api.captcha_ocr import captcha_ocr

        with patch.dict(os.environ, {"CHAOXING_ANDROID": "1"}), \
                patch("api.captcha_ocr.CaptchaOcr", side_effect=AssertionError("must not init CaptchaOcr on Android")):
            self.assertIsNone(captcha_ocr())

    def test_qr_login_and_face_verify_image_endpoints(self):
        import base64
        import app as web

        png_bytes = b"\x89PNG\r\n\x1a\nfake-png-bytes"
        b64_png = base64.b64encode(png_bytes).decode("ascii")
        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        task_id = store.create("alice", {"status": "running"}, {})
        with store.edit(task_id) as task:
            task.status["pending_face_verify"] = {
                "verify_id": "v99",
                "qr_base64": f"data:image/png;base64,{b64_png}",
            }

        client = web.create_app(android_mode=True, tauri_mode=False).test_client()
        with patch.object(web, "task_store", store), \
                patch.object(web.qr_login_manager, "get_qr_image", return_value=(png_bytes, "image/png")):
            qr_resp = client.get("/api/login/qr/tok123/image")
            self.assertEqual(qr_resp.status_code, 200)
            self.assertEqual(qr_resp.data, png_bytes)
            self.assertEqual(qr_resp.headers.get("Cache-Control"), "no-store")
            self.assertIn("attachment;", qr_resp.headers.get("Content-Disposition", ""))

            face_resp = client.get(f"/api/task/{task_id}/face-verify/image")
            self.assertEqual(face_resp.status_code, 200)
            self.assertEqual(face_resp.data, png_bytes)
            self.assertEqual(face_resp.headers.get("Cache-Control"), "no-store")

    def test_course_tool_task_injects_captcha_handler(self):
        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        task_id = store.create(
            "alice",
            {"task_type": "visits", "progress": 0, "total": 1},
            {"courses": [], "tool": {"results": [], "completed_units": 0}},
        )
        injected_handlers = []

        class _FakeClient:
            captcha_handler = None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def login(self, login_with_cookies=False):
                injected_handlers.append(self.captcha_handler)
                return {"status": False, "msg": "stop-early"}

        config = {
            "username": "alice",
            "password": "secret",
            "use_cookies": False,
            "task_type": "visits",
            "course_list": ["100"],
            "tool_options": {"count": 1, "interval": 1},
            "shutdown_on_complete": False,
        }
        with tempfile.TemporaryDirectory() as tmp:
            course_tool_tasks.run_tool_task(task_id, store, config, tmp, lambda u, p: _FakeClient())
        self.assertEqual(len(injected_handlers), 1)
        self.assertTrue(callable(injected_handlers[0]))

    def test_wait_for_cancel_wakes_immediately_on_cancel_event(self):
        import time
        from api.base import _wait_for_cancel

        ev = threading.Event()
        check = lambda: ev.is_set()
        check.cancel_event = ev

        def _trigger():
            time.sleep(0.05)
            ev.set()

        t = threading.Thread(target=_trigger, daemon=True)
        t.start()
        t0 = time.monotonic()
        cancelled = _wait_for_cancel(5.0, check)
        elapsed = time.monotonic() - t0
        self.assertTrue(cancelled)
        self.assertLess(elapsed, 1.0)


if __name__ == "__main__":
    unittest.main()
