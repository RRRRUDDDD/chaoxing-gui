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


if __name__ == "__main__":
    unittest.main()
