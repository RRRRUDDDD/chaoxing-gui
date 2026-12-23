"""Offline lifecycle tests for course utilities; never access account files."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from tests.storage_fixtures import saved_tasks_text
from unittest.mock import MagicMock, patch

from flask import Flask, jsonify

from api.task_state import TaskAlreadyRunning, TaskStore
from api import course_tool_tasks as tasks


COURSE = {"courseId": "c1", "clazzId": "cl1", "cpi": "cp1", "title": "课程一"}
RESOURCE = {
    "id": "resource1", "course_id": "c1", "course_title": "课程一",
    "chapter_id": "ch1", "chapter_title": "第一章", "name": "演示视频",
    "kind": "video", "watchable": True, "downloadable": True,
}


class CourseToolTaskTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.data_dir = Path(self.temporary.name)
        self.state_file = self.data_dir / "tasks.json"
        self.store = TaskStore(state_file=self.state_file)
        self.addCleanup(self.store.close)
        self.client = MagicMock()
        self.client.login.return_value = {"status": True}
        self.client.get_course_list.return_value = [COURSE]
        self.service = MagicMock()
        self.service.scan_course.return_value = [dict(RESOURCE, _attachment={"dtoken": "private-token"})]
        self.service.public_resource.side_effect = lambda resource: {key: value for key, value in resource.items() if not key.startswith("_")}
        self.service.add_visits.return_value = {"before": 12, "after": 14, "submitted": 2}
        self.service.watch_video.return_value = {"seconds": 6}
        self.patch("api.course_tool_tasks.create_service", return_value=self.service)
        self.patch("requests.sessions.Session.request", side_effect=AssertionError("offline tests only"))

    def patch(self, target, *args, **kwargs):
        patcher = patch(target, *args, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    @contextmanager
    def factory(self, username, password):
        try:
            yield self.client
        finally:
            self.client.close()

    def create(self, kind="visits", options=None, resources=None):
        if options is None:
            options = {"count": 2, "interval": 1}
        config = {"username": "alice", "password": "secret", "use_cookies": False,
                  "course_list": ["c1"], "task_type": kind, "tool_options": options}
        task_id = self.store.create(
            "alice", tasks.initial_status(config), tasks.initial_details(config, resources or []),
            resume_config=tasks.resume_config(config),
        )
        return task_id, config

    def run_task(self, kind="visits", options=None, resources=None):
        task_id, config = self.create(kind, options, resources)
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        return task_id

    def test_visits_counts_submissions_separately_and_closes_before_terminal(self):
        observed = []
        self.client.close.side_effect = lambda: observed.append(self.store.get_status(task_id)["status"])
        task_id, config = self.create()
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        self.assertEqual(observed, ["running"])
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        result = self.store.get_details(task_id)["tool"]["results"][0]
        self.assertEqual((result["before"], result["after"], result["submitted"]), (12, 14, 2))
        self.assertNotIn("secret", saved_tasks_text(self.state_file))

    def test_catalog_does_not_publish_private_attachment_parameters(self):
        task_id = self.run_task("catalog", {"purpose": "download"})
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        self.assertEqual(self.store.get_details(task_id)["tool"]["resources"], [RESOURCE])
        self.assertNotIn("private-token", saved_tasks_text(self.state_file))

    def test_single_course_catalog_with_418_resources_fits_complete_response_budget(self):
        resources = [
            dict(RESOURCE, id=f"{index:064x}", chapter_id=f"chapter-{index // 5:03}",
                 chapter_title=f"配套课程章节 {index // 5 + 1:03}", name=f"课程配套讲义 {index + 1:03}.pdf",
                 kind="document", watchable=False)
            for index in range(418)
        ]
        self.service.scan_course.return_value = resources
        task_id = self.run_task("catalog", {"purpose": "download"})
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        details = self.store.get_details(task_id)
        self.assertEqual(details["tool"]["course_ids"], ["c1"])
        self.assertEqual(details["tool"]["resources"], resources)
        self.assertEqual(details["tool"]["results"][0]["status"], "completed")
        self.service.scan_course.assert_called_once()
        complete_response_bytes = tasks._wire_size(details)
        budget = (complete_response_bytes + len(resources) * tasks.RESULT_RESERVE_BYTES
                  + tasks.SNAPSHOT_OVERHEAD_BYTES)
        self.assertGreater(budget, 1_500_000)
        self.assertLess(budget, 2 * 1024 * 1024)
        self.assertLess(complete_response_bytes, 2 * 1024 * 1024)

    def test_cancel_during_visits_keeps_submitted_count_and_releases_account_after_close(self):
        task_id, config = self.create()

        def add_visits(course, count, interval, on_progress=None):
            on_progress(1, count)
            self.store.request_cancel(task_id, "alice")
            raise RuntimeError("cancelled")

        self.service.add_visits.side_effect = add_visits
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        self.assertEqual(self.store.get_status(task_id)["status"], "cancelled")
        self.assertEqual(self.store.get_details(task_id)["tool"]["completed_units"], 1)
        self.client.close.assert_called_once()
        self.create()

    def test_upstream_failures_are_not_success_and_final_logs_are_visible(self):
        self.service.add_visits.side_effect = RuntimeError("statistics endpoint unavailable")
        task_id = self.run_task()
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        self.assertEqual(self.store.get_details(task_id)["tool"]["results"][0]["status"], "error")
        self.assertTrue(any("unavailable" in item["message"] for item in self.store.read_logs(task_id)["data"]))

    def test_video_refreshes_resource_metadata_instead_of_reusing_catalog_tokens(self):
        task_id = self.run_task("video_time", {"source_task_id": "source", "resource_ids": ["resource1"], "minutes": 0.1}, [RESOURCE])
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        args = self.service.watch_video.call_args.args
        self.assertIn("_attachment", args[1])
        self.assertEqual(args[2], 6)

    def test_read_time_runs_both_catalog_resource_and_studentstudy_url_modes(self):
        read_resource = {
            "id": "read1", "course_id": "c1", "course_title": "课程一",
            "chapter_id": "ch1", "chapter_title": "第一章", "name": "拓展阅读",
            "kind": "read", "watchable": False, "downloadable": False, "readable": True,
        }
        self.service.scan_course.return_value = [dict(read_resource, _attachment={"type": "read", "jobid": "read-1"})]
        self.service.read_resource.return_value = {"seconds": 6, "before_minutes": 5.4, "target_minutes": 60}
        task_id = self.run_task(
            "read_time", {"source_task_id": "source", "resource_ids": ["read1"], "minutes": 0.1}, [read_resource],
        )
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        row = self.store.get_details(task_id)["tool"]["results"][0]
        self.assertEqual(row["seconds"], 6)
        self.assertIn("5.4 / 60 分钟", row["message"])

        url = (
            "https://mooc1-2.chaoxing.com/mooc-ans/mycourse/studentstudy?"
            "chapterId=1028809632&courseId=254871694&clazzid=150302330"
            "&enc=294d6c3da667ef7473a6a70d342d997c&mooc2=1"
        )
        self.service.read_study_url.return_value = {"seconds": 30, "targets": 2}
        url_task_id = self.run_task("read_time", {"urls": [url], "minutes": 0.5})
        self.assertEqual(self.store.get_status(url_task_id)["status"], "completed")
        self.assertEqual(self.store.get_details(url_task_id)["tool"]["completed_units"], 30)
        self.service.read_study_url.assert_called_once()

    def test_missing_selected_resource_is_reported(self):
        self.service.scan_course.return_value = []
        task_id = self.run_task("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        self.service.download_resource.assert_not_called()

    def test_failed_download_does_not_claim_discarded_bytes_were_saved(self):
        def download(course, resource, directory, on_progress=None):
            on_progress(100, 200)
            raise RuntimeError("truncated transfer")

        self.service.download_resource.side_effect = download
        task_id = self.run_task("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        tool = self.store.get_details(task_id)["tool"]
        self.assertEqual(tool["completed_units"], 0)
        self.assertEqual(tool["results"][0]["bytes"], 0)
        self.assertNotIn("path", tool["results"][0])

    def test_cancelled_download_does_not_claim_discarded_bytes_were_saved(self):
        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])

        def download(course, resource, directory, on_progress=None):
            on_progress(100, None)
            self.store.request_cancel(task_id, "alice")
            raise RuntimeError("stopped")

        self.service.download_resource.side_effect = download
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        self.assertEqual(self.store.get_status(task_id)["status"], "cancelled")
        self.assertEqual(self.store.get_details(task_id)["tool"]["completed_units"], 0)

    def test_real_download_checkpoint_failure_removes_part_and_resets_unsaved_bytes(self):
        from api.course_tools import CourseTools

        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        service = CourseTools(self.client, cancel_check=lambda: self.store.is_cancelled(task_id))
        resource = dict(RESOURCE, _attachment={"objectId": "object1", "property": {}}, _defaults={})
        response = MagicMock()
        response.headers = {"Content-Length": "20"}
        response.iter_content.return_value = iter([b"0123456789"])
        original_checkpoint = self.store.checkpoint
        calls = 0

        def checkpoint(identifier):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("disk full")
            original_checkpoint(identifier)

        with patch("api.course_tool_tasks.create_service", return_value=service), \
                patch.object(service, "scan_course", return_value=[resource]), \
                patch.object(service, "_media_status", return_value={"filename": "video.mp4", "http": "https://cdn.chaoxing.com/video.mp4"}), \
                patch.object(service, "_open_download", return_value=response), \
                patch("api.course_tool_tasks.time.monotonic", side_effect=[0, 6]), \
                patch.object(self.store, "checkpoint", side_effect=checkpoint):
            tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        tool = self.store.get_details(task_id)["tool"]
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        self.assertEqual(tool["completed_units"], 0)
        self.assertIsNone(tool["current"])
        self.assertEqual(tool["results"], [])
        self.assertEqual(list(tasks.download_directory(self.data_dir, task_id).iterdir()), [])
        response.close.assert_called_once()

    @unittest.skipUnless(os.name == "nt", "Windows short-path regression")
    def test_real_download_with_windows_short_data_path_publishes_a_completed_result(self):
        import ctypes
        from api.course_tools import CourseTools

        get_short_path = ctypes.windll.kernel32.GetShortPathNameW
        get_short_path.argtypes = (ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32)
        get_short_path.restype = ctypes.c_uint32
        buffer = ctypes.create_unicode_buffer(32768)
        if not get_short_path(str(self.data_dir), buffer, len(buffer)) or "~" not in buffer.value:
            self.skipTest("fixture filesystem does not provide an 8.3 alias")
        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        service = CourseTools(self.client, cancel_check=lambda: self.store.is_cancelled(task_id))
        resource = dict(RESOURCE, _attachment={"objectId": "object1", "property": {}}, _defaults={})
        response = MagicMock()
        response.headers = {"Content-Length": "10"}
        response.iter_content.return_value = iter([b"0123456789"])
        with patch("api.course_tool_tasks.create_service", return_value=service), \
                patch.object(service, "scan_course", return_value=[resource]), \
                patch.object(service, "_media_status", return_value={"filename": "video.mp4", "http": "https://cdn.chaoxing.com/video.mp4"}), \
                patch.object(service, "_open_download", return_value=response):
            tasks.run_tool_task(task_id, self.store, config, buffer.value, self.factory)
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        tool = self.store.get_details(task_id)["tool"]
        self.assertEqual(tool["completed_units"], 10)
        self.assertEqual(tool["results"][0]["path"], "演示视频.mp4")
        self.assertEqual((Path(tool["output_dir"]) / tool["results"][0]["path"]).read_bytes(), b"0123456789")
        self.assertTrue(tasks._valid_download(tool["results"][0], Path(tool["output_dir"])))

    def test_download_task_stores_files_in_the_custom_directory(self):
        custom = self.data_dir / "课程资料"

        def download(course, resource, directory, on_progress=None):
            target = directory / "video.mp4"
            target.write_bytes(b"video")
            return {"path": str(target), "bytes": 5}

        self.service.download_resource.side_effect = download
        task_id = self.run_task("download", {
            "source_task_id": "source", "resource_ids": ["resource1"], "download_dir": str(custom),
        }, [RESOURCE])
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        tool = self.store.get_details(task_id)["tool"]
        self.assertEqual(tool["output_dir"], str(custom.resolve()))
        self.assertEqual(tool["results"][0]["path"], "video.mp4")
        self.assertEqual((custom / "video.mp4").read_bytes(), b"video")

    def test_open_downloads_uses_the_stored_custom_directory(self):
        custom = self.data_dir / "课程资料"
        custom.mkdir()
        task_id, _ = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        with self.store.edit(task_id) as task:
            task.details["tool"]["output_dir"] = str(custom.resolve())
        opener_patch = (
            patch("api.course_tool_tasks.os.startfile", create=True)
            if sys.platform == "win32"
            else patch("api.course_tool_tasks.subprocess.Popen")
        )
        with opener_patch as opening:
            self.assertEqual(tasks.open_download_directory(self.store, "alice", task_id, self.data_dir),
                             str(custom.resolve()))
        if sys.platform == "win32":
            opening.assert_called_once_with(str(custom.resolve()))
        else:
            expected_cmd = "open" if sys.platform == "darwin" else "xdg-open"
            opening.assert_called_once_with(
                [expected_cmd, str(custom.resolve())],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

    def test_open_downloads_dispatches_platform_opener(self):
        custom = self.data_dir / "课程资料"
        custom.mkdir()
        resolved = str(custom.resolve())
        task_id, _ = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        with self.store.edit(task_id) as task:
            task.details["tool"]["output_dir"] = resolved
        for platform_name, command in (("darwin", "open"), ("linux", "xdg-open")):
            with self.subTest(platform=platform_name), \
                    patch("api.course_tool_tasks.sys.platform", platform_name), \
                    patch("api.course_tool_tasks.subprocess.Popen") as opening:
                self.assertEqual(tasks.open_download_directory(self.store, "alice", task_id, self.data_dir), resolved)
                opening.assert_called_once_with(
                    [command, resolved],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )

    def test_completed_download_rows_remain_counted_when_resumed_worker_skips_them(self):
        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        directory = tasks.download_directory(self.data_dir, task_id, create=True)
        target = directory / "video.mp4"
        target.write_bytes(b"video")
        with self.store.edit(task_id) as task:
            task.details["tool"]["results"] = [{"id": "resource1", "status": "completed", "bytes": 5, "path": target.name}]
        self.store.checkpoint(task_id)
        restarted = TaskStore(state_file=self.state_file)
        self.addCleanup(restarted.close)
        details = tasks.restored_details(config, restarted.get_details(task_id), self.data_dir, task_id)
        restarted.resume(task_id, "alice", tasks.initial_status(config, details), details)
        tasks.run_tool_task(task_id, restarted, config, self.data_dir, self.factory)
        self.service.scan_course.assert_not_called()
        self.service.download_resource.assert_not_called()
        self.assertEqual(restarted.get_status(task_id)["status"], "completed")
        self.assertEqual(restarted.get_status(task_id)["progress"], 1)
        self.assertEqual(restarted.get_status(task_id)["stats"]["completed_tasks"], 1)
        self.assertEqual(restarted.get_details(task_id)["tool"]["total_units"], 5)

    def test_resumed_download_counts_restored_bytes_during_next_transfer(self):
        task_id, config = self.create(
            "download", {"source_task_id": "source", "resource_ids": ["resource1", "resource2"]},
            [RESOURCE, dict(RESOURCE, id="resource2", name="第二资源")],
        )
        directory = tasks.download_directory(self.data_dir, task_id, create=True)
        target = directory / "video.mp4"
        target.write_bytes(b"video")
        with self.store.edit(task_id) as task:
            task.details["tool"]["results"] = [{"id": "resource1", "status": "completed", "bytes": 5, "path": target.name}]
        self.store.checkpoint(task_id)
        restarted = TaskStore(state_file=self.state_file)
        self.addCleanup(restarted.close)
        details = tasks.restored_details(config, restarted.get_details(task_id), self.data_dir, task_id)
        restarted.resume(task_id, "alice", tasks.initial_status(config, details), details)
        self.service.scan_course.return_value = [
            dict(RESOURCE, _attachment={"dtoken": "private-token"}),
            dict(RESOURCE, id="resource2", name="第二资源", _attachment={"dtoken": "private-token"}),
        ]
        observed = []

        def download(course, resource, directory, on_progress=None):
            for received in (1, 2):
                on_progress(received, 3)
                observed.append(restarted.get_details(task_id)["tool"]["completed_units"])
            return {"path": str(directory / "second.mp4"), "name": "second.mp4", "bytes": 3}

        self.service.download_resource.side_effect = download
        tasks.run_tool_task(task_id, restarted, config, self.data_dir, self.factory)
        # 首个分块起 completed_units 就必须包含已恢复的 5 字节，而不是只显示当前文件。
        self.assertEqual(observed, [6, 7])
        self.assertEqual(restarted.get_details(task_id)["tool"]["completed_units"], 8)
        self.assertEqual(restarted.get_status(task_id)["status"], "completed")

    def test_terminal_state_clears_the_stale_current_card(self):
        task_id, config = self.create(
            "video_time", {"source_task_id": "source", "resource_ids": ["resource1"], "minutes": 0.1}, [RESOURCE],
        )
        residue = []

        def failing_watch(course, resource, seconds, on_progress=None):
            residue.append(self.store.get_details(task_id)["tool"]["current"])
            raise tasks.CheckpointError("保存执行记录失败，已停止后续操作；请检查数据目录")

        self.service.watch_video.side_effect = failing_watch
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        # 异常路径绕过 record()，先证明残留确实出现过，再断言终态已清理。
        self.assertTrue(residue and residue[0] is not None)
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        self.assertIsNone(self.store.get_details(task_id)["tool"]["current"])

    def test_selection_budget_reserves_complete_ascii_encoded_download_results(self):
        _, config = self.create("download", {"source_task_id": "source", "resource_ids": ["r0"]})
        details = tasks.initial_details(config, [])
        oversized = [dict(RESOURCE, id=f"r{i}", name="中" * 110, course_title="课" * 110, chapter_title="章" * 110) for i in range(1000)]
        self.assertFalse(tasks._selection_fits(details, oversized))
        resources = []
        for item in oversized:
            if not tasks._selection_fits(details, resources + [item]):
                break
            resources.append(item)
        self.assertGreater(len(resources), 0)
        details["tool"]["resources"] = resources
        details["tool"]["results"] = [{"id": item["id"], "name": "中" * 120,
            "course_title": "课" * 120, "course_id": "c1", "status": "error",
            "message": "错" * 240, "path": "文" * 53 + ".pdf", "bytes": 99999999999}
            for item in resources]
        self.assertLess(tasks._wire_size(details), tasks.MAX_SNAPSHOT_BYTES)

    def test_non_bmp_results_fit_selection_reserve_and_complete_flask_response(self):
        _, download_config = self.create("download", {"source_task_id": "source", "resource_ids": ["r0"]})
        probe = tasks.initial_details(download_config, [])
        title, message = "\U0001f4d6" * 120, "\U0001f4d6" * 240
        resources = []
        for index in range(tasks.MAX_ITEMS):
            item = dict(RESOURCE, id=f"r{index}", name=title, course_title=title)
            if not tasks._selection_fits(probe, resources + [item]):
                break
            resources.append(item)
        self.assertGreater(len(resources), 0)
        self.assertFalse(tasks._selection_fits(probe, resources + [item]))
        config = {"task_type": "download", "course_list": ["c1"], "tool_options": {
            "source_task_id": "source", "resource_ids": [item["id"] for item in resources],
        }}
        details = tasks.initial_details(config, resources)
        details["courses"] = [{"id": "c1", "title": title, "status": "completed", "chapters": []}]
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", tasks.initial_status(config), details)
        progress = tasks._Progress(store, task_id, config)
        for item in resources:
            progress.record(dict(COURSE, title=title), item, "error", message=message)
        store.finish(task_id, "error")
        with Flask(__name__).app_context():
            response = jsonify(status=True, data=store.get_details(task_id))
        self.assertLess(len(response.data), tasks.MAX_SNAPSHOT_BYTES)
        self.assertEqual(len(response.data), tasks._wire_size(store.get_details(task_id)))
        rows = response.get_json()["data"]["tool"]["results"]
        self.assertEqual(len(rows), len(resources))
        for item, row in zip(resources, rows):
            self.assertLessEqual(len(json.dumps(row, ensure_ascii=True, separators=(",", ":")).encode("utf-8")) + 1,
                                 tasks.RESULT_RESERVE_BYTES)
            self.assertEqual((row["id"], row["course_id"], row["status"], row["bytes"]),
                             (item["id"], "c1", "error", 0))
            self.assertEqual((row["name"], row["course_title"]), (title, title))
            self.assertTrue(message.startswith(row["message"]))
            self.assertLess(len(row["message"]), len(message))
            row["message"].encode("utf-8")

    def test_catalog_filters_irrelevant_resources_by_purpose(self):
        videos = [
            dict(RESOURCE, id=f"v{i}", name=f"视频 {i}", kind="video", watchable=True, downloadable=True, readable=False)
            for i in range(600)
        ]
        docs = [
            dict(RESOURCE, id=f"d{i}", name=f"阅读文档 {i}", kind="document", watchable=False, downloadable=True, readable=True)
            for i in range(25)
        ]
        self.service.scan_course.return_value = [*videos, *docs]
        task_id = self.run_task("catalog", {"purpose": "read_time"})
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")
        details = self.store.get_details(task_id)
        self.assertEqual(len(details["tool"]["resources"]), 25)
        self.assertTrue(all(item["kind"] == "document" for item in details["tool"]["resources"]))
        self.assertEqual(details["courses"][0]["status"], "completed")

    def test_catalog_failure_after_scanning_chapters_reports_error_not_partial(self):
        def failing_scan(course, on_chapter=None):
            for chapter in range(1, 237):
                on_chapter(f"第 {chapter} 节", chapter, 236)
            raise RuntimeError("章节卡片解析失败")

        self.service.scan_course.side_effect = failing_scan
        task_id = self.run_task("catalog", {"purpose": "read_time"})
        status = self.store.get_status(task_id)
        details = self.store.get_details(task_id)
        self.assertEqual(status["status"], "error")
        self.assertEqual(status["error"], "章节卡片解析失败")
        self.assertEqual(details["tool"]["resources"], [])
        self.assertEqual(details["courses"][0]["status"], "error")

    def test_single_oversized_course_catalog_truncates_gracefully_within_budget(self):
        # 2500 max-length Chinese resources exceed 4 MiB; a single course should
        # keep the fitting prefix as partial instead of failing with 0 items.
        oversized = [
            dict(RESOURCE, id=f"d{i}", name="中" * 110, course_title="课" * 110,
                 chapter_title="章" * 110, kind="document", watchable=False, readable=True, downloadable=True)
            for i in range(2500)
        ]
        self.service.scan_course.return_value = oversized
        task_id = self.run_task("catalog", {"purpose": "read_time"})
        status = self.store.get_status(task_id)
        details = self.store.get_details(task_id)
        self.assertEqual(status["status"], "partial")
        self.assertGreater(len(details["tool"]["resources"]), 1000)
        self.assertLess(len(details["tool"]["resources"]), 2500)
        self.assertLess(tasks._wire_size(details), tasks.MAX_SNAPSHOT_BYTES)
        self.assertEqual(details["tool"]["results"][0]["status"], "partial")
        self.assertIn("已保留前", details["tool"]["results"][0]["message"])
        self.assertEqual(details["courses"][0]["status"], "partial")

    def test_multi_course_catalog_overflow_preserves_earlier_courses_and_advises_splitting(self):
        course2 = {**COURSE, "courseId": "c2", "title": "课程二"}
        self.client.get_course_list.return_value = [COURSE, course2]

        def scan(course, on_chapter=None):
            prefix = course["courseId"]
            return [
                dict(RESOURCE, id=f"{prefix}-{i}", course_id=prefix, course_title=course["title"],
                     name="中" * 110, chapter_title="章" * 110, kind="document", downloadable=True)
                for i in range(1500)
            ]

        self.service.scan_course.side_effect = scan
        task_id, config = self.create("catalog", {"purpose": "download"})
        config["course_list"].append("c2")
        tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        status = self.store.get_status(task_id)
        details = self.store.get_details(task_id)
        self.assertEqual(status["status"], "partial")
        self.assertEqual(len(details["tool"]["resources"]), 1500)
        self.assertLess(tasks._wire_size(details), tasks.MAX_SNAPSHOT_BYTES)
        self.assertEqual([c["status"] for c in details["courses"]], ["completed", "error"])
        self.assertIn("分批", details["tool"]["results"][1]["message"])

    def test_result_budget_preserves_short_display_text_and_fact_fields(self):
        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        data = {"before": 12, "after": 14, "submitted": 2, "seconds": 6.5,
                "bytes": 9876543210, "path": "资料/讲义 \U0001f4d6.pdf"}
        message = '文件已保存\n"\U0001f4d6"\\'
        progress = tasks._Progress(self.store, task_id, config)
        progress.record(COURSE, RESOURCE, "completed", data, message)
        self.assertEqual(self.store.get_details(task_id)["tool"]["results"], [{
            "id": RESOURCE["id"], "name": RESOURCE["name"], "course_title": COURSE["title"],
            "course_id": COURSE["courseId"], "status": "completed", "message": message, **data,
        }])
        self.assertEqual(self.store.get_details(task_id)["tool"]["completed_units"], data["bytes"])

    def test_result_budget_shortens_display_fields_before_touching_saved_path(self):
        task_id, config = self.create("download", {"source_task_id": "source", "resource_ids": ["resource1"]}, [RESOURCE])
        title = "\U0001f4d6" * 120
        progress = tasks._Progress(self.store, task_id, config)
        for depth in (100, 200):
            with self.subTest(depth=depth):
                data = {"before": 12, "after": 14, "submitted": 2, "seconds": 6.5,
                        "bytes": 9876543210, "path": "资料/" * depth + "\U0001f4d6" * 53 + ".pdf"}
                progress.record(dict(COURSE, title=title), dict(RESOURCE, name=title),
                                "completed", data, "\U0001f4d6" * 240)
                row = self.store.get_details(task_id)["tool"]["results"][-1]
                self.assertLessEqual(len(json.dumps(row, ensure_ascii=True, separators=(",", ":")).encode("utf-8")) + 1,
                                     tasks.RESULT_RESERVE_BYTES)
                self.assertEqual({key: row[key] for key in data}, data)
                self.assertEqual((row["id"], row["course_id"], row["status"]), ("resource1", "c1", "completed"))
                self.assertEqual(row["message"], "")
                self.assertLess(len(row["name"]), len(title))
                for key in ("name", "course_title"):
                    self.assertTrue(title.startswith(row[key]))
                    row[key].encode("utf-8")
                if depth == 100:
                    self.assertEqual(row["course_title"], title)
                else:
                    self.assertEqual(row["name"], "")
                    self.assertLess(len(row["course_title"]), len(title))

    def test_authenticated_course_membership_is_rechecked_in_worker(self):
        self.client.get_course_list.return_value = []
        task_id = self.run_task()
        self.assertEqual(self.store.get_status(task_id)["status"], "error")
        self.service.add_visits.assert_not_called()

    def test_checkpoint_records_progress_before_a_later_process_restart(self):
        task_id, _ = self.create()
        with self.store.edit(task_id) as task:
            task.details["tool"]["completed_units"] = 1
        self.store.checkpoint(task_id)
        restarted = TaskStore(state_file=self.state_file)
        self.addCleanup(restarted.close)
        self.assertEqual(restarted.get_details(task_id)["tool"]["completed_units"], 1)
        with self.assertRaises(TaskAlreadyRunning):
            restarted.create("alice", {}, {})

    def test_failed_progress_checkpoint_aborts_later_requests_without_duplicate_rows(self):
        course2 = {**COURSE, "courseId": "c2", "title": "课程二"}
        self.client.get_course_list.return_value = [COURSE, course2]
        task_id, config = self.create()
        config["course_list"].append("c2")

        def add_visits(course, count, interval, on_progress=None):
            on_progress(1, count)
            self.fail("must not continue after acknowledgement persistence fails")

        self.service.add_visits.side_effect = add_visits
        with patch.object(self.store, "checkpoint", side_effect=OSError("disk full")):
            tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        self.service.add_visits.assert_called_once()
        self.assertEqual(self.store.get_status(task_id)["status"], "partial")
        self.assertEqual(self.store.get_details(task_id)["tool"]["completed_units"], 1)
        self.assertEqual(self.store.get_details(task_id)["tool"]["results"], [])
        self.assertIn("保存执行记录失败", self.store.get_status(task_id)["error"])

    def test_failed_result_checkpoint_does_not_append_duplicate_failure(self):
        task_id, config = self.create()
        with patch.object(self.store, "checkpoint", side_effect=OSError("disk full")):
            tasks.run_tool_task(task_id, self.store, config, self.data_dir, self.factory)
        results = self.store.get_details(task_id)["tool"]["results"]
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["status"], "completed")
        self.assertEqual(self.store.get_status(task_id)["status"], "partial")


class ToolOptionTests(unittest.TestCase):
    def test_invalid_numbers_shapes_and_untrusted_fields_are_rejected(self):
        for kind, options in [
            ("visits", {"count": True}), ("visits", {"count": 0}),
            ("visits", {"count": 1.5}), ("visits", {"interval": 0}),
            ("visits", {"interval": "NaN"}), ("catalog", {"purpose": "unknown"}),
            ("download", {"source_task_id": "../bad", "resource_ids": ["r"]}),
            ("download", {"source_task_id": "t", "resource_ids": []}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "path": "C:/"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "Download"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "D:\\"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "D:\\Down<load"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "D:\\a\\..\\b"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "D:\\Download."}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "D:\\CON"}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": 3}),
            ("download", {"source_task_id": "t", "resource_ids": ["r"], "download_dir": "x" * 201}),
            ("video_time", {"source_task_id": "t", "resource_ids": ["r"], "minutes": float("inf")}),
            ("video_time", {"source_task_id": "t", "resource_ids": ["r"], "minutes": 0}),
        ]:
            with self.subTest(kind=kind, options=options), self.assertRaises(ValueError):
                tasks.parse_options(kind, options)

    def test_download_dir_option_normalizes_to_none_or_trimmed_text(self):
        base = {"source_task_id": "t", "resource_ids": ["r"]}
        self.assertIsNone(tasks.parse_options("download", dict(base))["download_dir"])
        self.assertIsNone(tasks.parse_options("download", {**base, "download_dir": "   "})["download_dir"])
        sample = "D:\\Download" if os.name == "nt" else "/tmp/Download"
        self.assertEqual(
            tasks.parse_options("download", {**base, "download_dir": f" {sample} "})["download_dir"],
            sample)
        with patch("api.course_tool_tasks.sys.platform", "linux"):
            self.assertEqual(
                tasks.parse_options("download", {**base, "download_dir": " /home/user/Downloads "})["download_dir"],
                "/home/user/Downloads")
            for bad in ("/", "Download", "/a/../b", "/a/./b", "D:\\Download"):
                with self.subTest(posix_bad=bad), self.assertRaises(ValueError):
                    tasks.parse_options("download", {**base, "download_dir": bad})
        self.assertNotIn("download_dir", tasks.parse_options("visits", {"count": 1, "interval": 1}))

    def test_custom_download_directory_is_created_outside_the_data_dir(self):
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as other:
            target = Path(other) / "课程资料"
            resolved = tasks.download_directory(directory, "task-1", create=True, custom=str(target))
            self.assertTrue(resolved.is_dir())
            self.assertEqual(resolved, target.resolve())
            self.assertFalse(resolved.is_relative_to(Path(directory).resolve()))

    def test_custom_download_directory_rejects_links_and_unusable_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            outside = Path(directory) / "outside"
            outside.mkdir()
            link = Path(directory) / "link"
            try:
                os.symlink(outside, link, target_is_directory=True)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"directory symlinks unavailable: {exc}")
            with self.assertRaises(ValueError):
                tasks.download_directory(directory, "task-1", create=True, custom=str(link))
            self.assertEqual(list(outside.iterdir()), [])

    def test_uncreatable_custom_download_directory_reports_a_friendly_error(self):
        with tempfile.TemporaryDirectory() as directory:
            blocked = Path(directory) / "file.txt"
            blocked.write_text("x", encoding="utf-8")
            with self.assertRaises(ValueError) as raised:
                tasks.download_directory(directory, "task-1", create=True, custom=str(blocked / "sub"))
            self.assertIn("无法创建下载目录", str(raised.exception))

    def test_download_directory_rejects_bad_task_id_and_linked_parents(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(ValueError):
                tasks.download_directory(directory, "../escape", create=True)
            path = tasks.download_directory(directory, "task-1", create=True)
            self.assertTrue(path.is_dir())
            self.assertEqual(path.parent, Path(directory).resolve() / "downloads")

    def test_real_linked_download_root_is_rejected_without_writing_outside(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            outside = root / "outside"
            outside.mkdir()
            data = root / "data"
            data.mkdir()
            try:
                os.symlink(outside, data / "downloads", target_is_directory=True)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(f"directory symlinks unavailable: {exc}")
            with self.assertRaises(ValueError):
                tasks.download_directory(data, "task-1", create=True)
            self.assertEqual(list(outside.iterdir()), [])

    def test_read_time_catalog_and_url_modes_parse_sanitize_and_execute(self):
        url1 = (
            "https://mooc1-2.chaoxing.com/mooc-ans/mycourse/studentstudy?"
            "chapterId=1028809632&courseId=254871694&clazzid=150302330"
            "&enc=294d6c3da667ef7473a6a70d342d997c&mooc2=1"
        )
        url2 = (
            "https://mooc1.chaoxing.com/mycourse/studentstudy?"
            "chapterId=1218107929&courseId=266019740&clazzid=151748129&cpi=481751950"
            "&enc=1cce499397ac4d363336a4e2b931693b&mooc2=1&openc=bf9829a4439722e477de7b53b7744397"
        )
        self.assertEqual(tasks.parse_options("catalog", {"purpose": "read_time"}), {"purpose": "read_time"})
        parsed = tasks.parse_options("read_time", {"urls": [url1, url1, url2], "minutes": 0.5})
        self.assertEqual(len(parsed["urls"]), 2)
        self.assertEqual(parsed["minutes"], 0.5)

        saved = tasks.resume_config({"task_type": "read_time", "course_list": ["254871694"], "tool_options": parsed})
        self.assertNotIn("294d6c3da667ef7473a6a70d342d997c", json.dumps(saved))
        self.assertNotIn("bf9829a4439722e477de7b53b7744397", json.dumps(saved))
        # Sanitized resume_config still passes parse_options on restart.
        self.assertEqual(len(tasks.parse_options("read_time", saved["tool_options"])["urls"]), 2)

        for bad in (
            {"urls": [], "minutes": 10},
            {"urls": ["https://evil.example/mycourse/studentstudy?chapterId=1&courseId=2&clazzid=3"], "minutes": 10},
            {"urls": [url1], "source_task_id": "src", "resource_ids": ["r1"], "minutes": 10},
            {"urls": [url1], "minutes": 0},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                tasks.parse_options("read_time", bad)


if __name__ == "__main__":
    unittest.main()
