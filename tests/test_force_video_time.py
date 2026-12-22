# -*- coding: utf-8 -*-
"""合并进 video_time 工具的强制刷满音视频观看时长模式单元测试。"""

import json
import tempfile
import unittest
from unittest.mock import Mock, patch

from api import course_tool_tasks, web_tasks
from api.course_tools import AUDIO_REFERER, CourseTools, VIDEO_REFERER
from api.task_state import TaskStore


COURSE = {"courseId": "1001", "clazzId": "2002", "cpi": "3003", "title": "测试课程"}
DEFAULTS = {
    "courseId": "1001",
    "clazzId": "2002",
    "cpi": "3003",
    "userid": "u-1",
    "reportTimeInterval": 60,
    "reportUrl": "https://mooc1.chaoxing.com/mooc-ans/multimedia/log/a/3003",
}


class FakeResponse:
    def __init__(self, body, status_code=200):
        self.status_code = status_code
        self.text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        self.headers = {}
        self.url = ""
        self.closed = False

    def json(self):
        return json.loads(self.text)

    def close(self):
        self.closed = True


def _course_page():
    return """
    <div class="fanyaChapterWhite">
      <div class="chapter_unit">
        <ul><li><div id="cur101"><a class="clicktitle">第一章</a></div></li></ul>
      </div>
    </div>
    """


def _card_page(attachments):
    payload = {"defaults": DEFAULTS, "attachments": attachments}
    return f"<script>mArg = {json.dumps(payload, ensure_ascii=False)};</script>"


class VideoTimeForceFullPlaybackTests(unittest.TestCase):
    def setUp(self):
        self.session = Mock()
        self.client = Mock()
        self.client.session_manager.get_session.return_value = self.session
        self.client.get_uid.return_value = "u-1"
        self.client.get_fid.return_value = "fid-1"
        self.tools = CourseTools(self.client)

    def test_scan_marks_nontask_video_and_audio_with_mid_as_watchable(self):
        passed_video = {
            "type": "video",
            "job": True,
            "isPassed": True,
            "jobid": "j-passed",
            "mid": "m-passed",
            "objectId": "obj-passed",
            "otherInfo": "nodeId_1-cpi_3003",
            "property": {"name": "已通过视频.mp4", "module": "insertvideo", "duration": 90},
        }
        nontask_video = {
            "type": "video",
            "mid": "m-nontask",
            "objectId": "obj-nontask",
            "otherInfo": "nodeId_1-cpi_3003",
            "property": {"name": "非任务点视频.mp4", "module": "insertvideo", "duration": 60},
        }
        nontask_audio = {
            "type": "audio",
            "mid": "m-audio",
            "objectId": "obj-audio",
            "otherInfo": "nodeId_1-cpi_3003",
            "property": {"name": "非任务点音频.mp3", "module": "insertaudio", "duration": 40},
        }
        bare_audio = {
            "type": "video",
            "property": {"name": "缺参数音频.mp3", "module": "insertaudio", "objectid": "obj-bare"},
        }
        self.session.get.side_effect = [
            FakeResponse(_course_page()),
            FakeResponse('<input id="cardcount" value="1">'),
            FakeResponse(_card_page([passed_video, nontask_video, nontask_audio, bare_audio])),
        ]

        found = self.tools.scan_course(COURSE)
        by_name = {item["name"]: item for item in found}

        self.assertTrue(by_name["已通过视频.mp4"]["watchable"])
        self.assertTrue(by_name["非任务点视频.mp4"]["watchable"])
        self.assertEqual(by_name["非任务点音频.mp3"]["kind"], "audio")
        self.assertTrue(by_name["非任务点音频.mp3"]["watchable"])
        self.assertFalse(by_name["缺参数音频.mp3"]["watchable"])

        filtered = course_tool_tasks._filter_catalog_resources(found, "video_time")
        self.assertEqual(len(filtered), 4)
        self.assertIn("非任务点音频.mp3", [item["name"] for item in filtered])

    def test_watch_video_full_duration_supports_nontask_video_and_speed(self):
        resource = {
            "id": "res-nontask",
            "course_id": "1001",
            "kind": "video",
            "watchable": True,
            "_attachment": {
                "type": "video",
                "mid": "m-nontask",
                "objectId": "obj-nontask",
                "otherInfo": "nodeId_1-cpi_3003",
                "property": {"name": "非任务点视频.mp4", "rt": "0.9"},
            },
            "_defaults": dict(DEFAULTS),
        }
        waits = []
        self.session.get.side_effect = [
            FakeResponse({"status": "success", "duration": 100, "dtoken": "tok-1"}),
            FakeResponse({"isPassed": False}),
            FakeResponse({"isPassed": False}),
            FakeResponse({"isPassed": False}),
        ]
        progress = Mock()

        with patch.object(self.tools, "_wait", side_effect=waits.append):
            result = self.tools.watch_video(COURSE, resource, full_duration=True, speed=2.0, on_progress=progress)

        self.assertEqual(result, {"seconds": 100})
        # 100s at 60s heartbeat -> steps 60s + 40s; at 2.0x wait is 30s + 20s
        self.assertEqual(waits, [30.0, 20.0])
        report_calls = self.session.get.call_args_list[1:]
        self.assertEqual([c.kwargs["params"]["playingTime"] for c in report_calls], [0, 60, 100])
        self.assertEqual([c.kwargs["params"]["isdrag"] for c in report_calls], [0, 0, 4])
        self.assertTrue(all(c.kwargs["params"]["jobid"] == "" for c in report_calls))
        self.assertTrue(all(c.kwargs["params"]["dtype"] == "Video" for c in report_calls))
        self.assertEqual(report_calls[0].kwargs["headers"]["Referer"], VIDEO_REFERER)

    def test_watch_video_full_duration_supports_audio_dtype_and_referer(self):
        resource = {
            "id": "res-audio",
            "course_id": "1001",
            "kind": "audio",
            "watchable": True,
            "_attachment": {
                "type": "audio",
                "mid": "m-audio",
                "objectId": "obj-audio",
                "otherInfo": "nodeId_1-cpi_3003",
                "property": {"name": "音频.mp3", "module": "insertaudio", "rt": "0.9"},
            },
            "_defaults": dict(DEFAULTS),
        }
        self.session.get.side_effect = [
            FakeResponse({"status": "success", "duration": 45, "dtoken": "tok-audio"}),
            FakeResponse({"isPassed": False}),
            FakeResponse({"isPassed": True}),
        ]

        with patch.object(self.tools, "_wait"):
            result = self.tools.watch_video(COURSE, resource, full_duration=True, speed=1.5)

        self.assertEqual(result, {"seconds": 45})
        status_call = self.session.get.call_args_list[0]
        self.assertEqual(status_call.kwargs["headers"]["Referer"], AUDIO_REFERER)
        report_calls = self.session.get.call_args_list[1:]
        self.assertTrue(all(c.kwargs["params"]["dtype"] == "Audio" for c in report_calls))
        self.assertTrue(all(c.kwargs["headers"]["Referer"] == AUDIO_REFERER for c in report_calls))

    def test_watch_video_rejects_invalid_speed(self):
        resource = {"id": "r1", "course_id": "1001", "kind": "video", "_attachment": {}, "_defaults": {}}
        with self.assertRaisesRegex(ValueError, "播放倍速"):
            self.tools.watch_video(COURSE, resource, full_duration=True, speed=3.0)


class VideoTimeForceTaskOptionsAndExecutionTests(unittest.TestCase):
    def test_parse_options_supports_full_and_full_course_modes(self):
        self.assertEqual(
            course_tool_tasks.parse_options("video_time", {"mode": "full_course", "speed": 1.5}),
            {"mode": "full_course", "speed": 1.5},
        )
        self.assertEqual(
            course_tool_tasks.parse_options(
                "video_time",
                {"mode": "full", "source_task_id": "cat-1", "resource_ids": ["r1"], "speed": 2.0},
            ),
            {"mode": "full", "source_task_id": "cat-1", "resource_ids": ["r1"], "speed": 2.0},
        )
        with self.assertRaisesRegex(ValueError, "不需要传入资源列表"):
            course_tool_tasks.parse_options(
                "video_time",
                {"mode": "full_course", "source_task_id": "cat-1"},
            )
        with self.assertRaisesRegex(ValueError, "不需要传入自定义分钟数"):
            course_tool_tasks.parse_options(
                "video_time",
                {"mode": "full", "source_task_id": "cat-1", "resource_ids": ["r1"], "minutes": 10},
            )
        with self.assertRaisesRegex(ValueError, "不支持设置播放倍速"):
            course_tool_tasks.parse_options(
                "video_time",
                {"source_task_id": "cat-1", "resource_ids": ["r1"], "minutes": 10, "speed": 1.5},
            )

    def test_run_tool_task_full_course_scans_and_replays_all_watchable_media(self):
        store = TaskStore(ttl_seconds=60)
        config = {
            "username": "13800138000",
            "password": "",
            "use_cookies": True,
            "task_type": "video_time",
            "course_list": ["1001"],
            "tool_options": {"mode": "full_course", "speed": 1.5},
            "shutdown_on_complete": False,
        }
        task_id = store.create(
            config["username"],
            course_tool_tasks.initial_status(config),
            course_tool_tasks.initial_details(config, []),
            resume_config=course_tool_tasks.resume_config(config),
        )

        fake_client = Mock()
        fake_client.__enter__ = Mock(return_value=fake_client)
        fake_client.__exit__ = Mock(return_value=False)
        fake_client.login.return_value = {"status": True}
        fake_client.get_course_list.return_value = [COURSE]

        scanned_items = [
            {"id": "v1", "course_id": "1001", "name": "视频一", "kind": "video", "watchable": True, "duration": 60},
            {"id": "a1", "course_id": "1001", "name": "音频一", "kind": "audio", "watchable": True, "duration": 40},
            {"id": "d1", "course_id": "1001", "name": "讲义一", "kind": "document", "watchable": False},
        ]
        fake_service = Mock()
        fake_service.scan_course.return_value = scanned_items

        def fake_watch(course, resource, *, full_duration=False, speed=1.0, on_progress=None):
            self.assertTrue(full_duration)
            self.assertEqual(speed, 1.5)
            if callable(on_progress):
                on_progress(resource["duration"], resource["duration"])
            return {"seconds": resource["duration"]}

        fake_service.watch_video.side_effect = fake_watch

        with tempfile.TemporaryDirectory() as tmpdir, patch.object(
            course_tool_tasks, "create_service", return_value=fake_service
        ):
            course_tool_tasks.run_tool_task(task_id, store, config, tmpdir, lambda u, p: fake_client)

        status = store.get_status(task_id)
        details = store.get_details(task_id)
        self.assertEqual(status["status"], "completed")
        self.assertEqual(status["task_label"], "强制刷满音视频时长")
        self.assertEqual(status["total"], 2)
        self.assertEqual(status["progress"], 2)
        self.assertEqual(details["tool"]["completed_units"], 100)
        self.assertEqual(details["tool"]["total_units"], 100)
        self.assertEqual([r["id"] for r in details["tool"]["results"]], ["v1", "a1"])

    def test_build_study_config_tolerates_legacy_force_video_time_without_enabling_it(self):
        base_payload = {
            "username": "13800138000",
            "password": "pw",
            "course_list": ["1001"],
            "jobs": 1,
            "speed": 1.0,
            "notopen_action": "retry",
        }
        common, _ = web_tasks.build_study_config({**base_payload, "force_video_time": True})
        self.assertNotIn("force_video_time", common)
        with self.assertRaisesRegex(ValueError, "force_video_time"):
            web_tasks.build_study_config({**base_payload, "force_video_time": "yes"})


if __name__ == "__main__":
    unittest.main()
