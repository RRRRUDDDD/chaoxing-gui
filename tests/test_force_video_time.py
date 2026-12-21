# -*- coding: utf-8 -*-
"""强制刷满音视频观看时长模式 (force_video_time) 单元测试。"""
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import main
from api import web_tasks
from api.base import Chaoxing, StudyResult
from api.decode import _process_attachment_cards, decode_course_card
from api.study_runner import init_chaoxing, process_chapter
from api.task_state import TaskStore


def _sample_cards():
    return [
        # 已通过的任务点视频
        {
            "type": "video",
            "isPassed": True,
            "job": True,
            "jobid": "job-video-passed",
            "otherInfo": "nodeId_1-cpi_2&extra=1",
            "playTime": 120000,
            "attDuration": 300,
            "property": {
                "mid": "mid-1",
                "objectid": "obj-video-1",
                "name": "passed_video.mp4",
                "jobid": "job-video-passed",
            },
        },
        # 非任务点音视频 (job=None, property 内含 objectId / mid)
        {
            "type": "video",
            "isPassed": False,
            "job": None,
            "otherInfo": "nodeId_1-cpi_2&foo=bar",
            "property": {
                "mid": "mid-2",
                "objectId": "obj-video-2",
                "name": "nontask_video.mp4",
                "_jobid": "",
            },
        },
        # 已通过的非任务点音频
        {
            "type": "audio",
            "isPassed": True,
            "job": None,
            "otherInfo": "nodeId_1-cpi_2",
            "property": {
                "mid": "mid-3",
                "objectid": "obj-audio-3",
                "module": "insertaudio",
                "name": "lesson.mp3",
            },
        },
        # 已通过的章节测验（两种模式下都应跳过）
        {
            "type": "workid",
            "isPassed": True,
            "job": True,
            "otherInfo": "nodeId_1-cpi_2",
            "enc": "enc-1",
            "property": {
                "workid": "work-1",
                "jobid": "job-work-1",
            },
        },
    ]


class ForceVideoTimeDecodeTests(unittest.TestCase):
    def test_default_mode_skips_passed_and_nontask_media_and_records_passed_jobs(self):
        html = f"var mArg = {json.dumps({'defaults': {'knowledgeid': '1'}, 'attachments': _sample_cards()})};"
        jobs, info = decode_course_card(html)
        self.assertEqual(jobs, [])
        passed_ids = {item.get("jobid") or item.get("objectid") for item in info["passed_jobs"]}
        self.assertIn("job-video-passed", passed_ids)
        self.assertIn("work-1", passed_ids)

    def test_force_video_time_keeps_passed_and_nontask_media_and_excludes_from_passed_jobs(self):
        html = f"var mArg = {json.dumps({'defaults': {'knowledgeid': '1'}, 'attachments': _sample_cards()})};"
        jobs, info = decode_course_card(html, force_video_time=True)
        self.assertEqual([j["objectid"] for j in jobs], ["obj-video-1", "obj-video-2", "obj-audio-3"])
        self.assertEqual(jobs[0]["otherinfo"], "nodeId_1-cpi_2")
        self.assertEqual(jobs[1]["otherinfo"], "nodeId_1-cpi_2")
        # passed_jobs 仅保留非音视频的已完成任务（如测验），避免调度器跳过强制重播的视频
        passed_types = [item["type"] for item in info["passed_jobs"]]
        self.assertEqual(passed_types, ["workid"])

    def test_process_attachment_cards_respects_default_false(self):
        self.assertEqual(_process_attachment_cards(_sample_cards()), [])
        forced = _process_attachment_cards(_sample_cards(), force_video_time=True)
        self.assertEqual(len(forced), 3)


class ForceVideoTimePlaybackTests(unittest.TestCase):
    def _make_chaoxing(self, force_video_time: bool):
        cx = Chaoxing(force_video_time=force_video_time)
        cx.session_manager = Mock()
        cx.session_manager.get_session.return_value = Mock()
        return cx

    def test_default_mode_stops_as_soon_as_server_returns_passed(self):
        cx = self._make_chaoxing(False)
        cx._refresh_video_status = Mock(return_value={"status": "success", "dtoken": "dt", "duration": 60})
        reports = []

        def log_progress(_s, _c, _j, _ji, _dt, dur, play_time, _t, **kwargs):
            reports.append((play_time, kwargs.get("_isdrag")))
            return True, 200

        cx.video_progress_log = log_progress
        result = cx.study_video(
            {"clazzId": "c1"},
            {"jobid": "j1", "objectid": "o1", "name": "v.mp4", "playTime": 30000},
            {},
        )
        self.assertEqual(result, StudyResult.SUCCESS)
        # 默认模式下，从 30s 续播且首报即 passed=True 时直接结束
        self.assertEqual(reports, [(30, 3)])

    def test_force_video_time_replays_from_zero_until_full_duration_even_if_already_passed(self):
        cx = self._make_chaoxing(True)
        cx._refresh_video_status = Mock(return_value={"status": "success", "dtoken": "dt", "duration": 40})
        reports = []

        def log_progress(_s, _c, _j, _ji, _dt, dur, play_time, _t, **kwargs):
            reports.append((play_time, kwargs.get("_isdrag")))
            # 模拟服务端对已通过视频首报就返回 isPassed=True
            return True, 200

        cx.video_progress_log = log_progress
        now = [100.0]

        def fake_time():
            return now[0]

        def fake_wait(seconds, _cancel_check=None):
            now[0] += 40.0
            return False

        with patch("api.base.time.time", side_effect=fake_time), \
             patch("api.base._wait_for_cancel", side_effect=fake_wait):
            result = cx.study_video(
                {"clazzId": "c1"},
                {"jobid": "j1", "objectid": "o1", "name": "v.mp4", "playTime": 30000},
                {},
            )
        self.assertEqual(result, StudyResult.SUCCESS)
        # 首报从 0s 开始 (_isdrag=0)，未提前退出，直到达到总时长 40s (_isdrag=4)
        self.assertEqual(reports, [(0, 0), (40, 4)])

    def test_force_video_time_completes_nontask_video_without_jobid_at_full_duration(self):
        cx = self._make_chaoxing(True)
        cx._refresh_video_status = Mock(return_value={"status": "success", "dtoken": "dt", "duration": 30})
        reports = []

        def log_progress(_s, _c, _j, _ji, _dt, dur, play_time, _t, **kwargs):
            reports.append((play_time, kwargs.get("_isdrag")))
            # 非任务点视频服务端始终返回 isPassed=False
            return False, 200

        cx.video_progress_log = log_progress
        now = [10.0]

        def fake_wait(_seconds, _cancel_check=None):
            now[0] += 30.0
            return False

        with patch("api.base.time.time", side_effect=lambda: now[0]), \
             patch("api.base._wait_for_cancel", side_effect=fake_wait):
            result = cx.study_video(
                {"clazzId": "c1"},
                {"jobid": "", "objectid": "o-nontask", "name": "nontask.mp4", "playTime": 0},
                {},
            )
        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertEqual(reports, [(0, 0), (30, 4)])

    def test_wait_time_interval_tighter_when_force_video_time_enabled(self):
        cx_default = self._make_chaoxing(False)
        cx_force = self._make_chaoxing(True)
        for _ in range(20):
            self.assertGreaterEqual(cx_force._get_video_wait_time(), 30)
            self.assertLessEqual(cx_force._get_video_wait_time(), 58)
            self.assertGreaterEqual(cx_default._get_video_wait_time(), 30)
            self.assertLessEqual(cx_default._get_video_wait_time(), 90)

    def test_get_job_list_passes_force_video_time_to_decode_course_card(self):
        cx = self._make_chaoxing(True)
        html = f"var mArg = {json.dumps({'defaults': {'knowledgeid': '1'}, 'attachments': _sample_cards()})};"
        cx._get_past_captcha = Mock(side_effect=[
            Mock(status_code=200, text=html, raise_for_status=Mock()),
            Mock(status_code=200, text="<html>empty</html>", raise_for_status=Mock()),
        ])
        jobs, info = cx.get_job_list({"courseId": "c1", "clazzId": "cl1", "cpi": "cpi"}, {"id": "1", "title": "ch1"})
        self.assertEqual(len(jobs), 3)
        self.assertEqual([item["type"] for item in info["passed_jobs"]], ["workid"])

    def test_process_chapter_executes_forced_passed_video_instead_of_skipping(self):
        html = f"var mArg = {json.dumps({'defaults': {'knowledgeid': '1'}, 'attachments': _sample_cards()})};"
        jobs, job_info = decode_course_card(html, force_video_time=True)
        client = SimpleNamespace(
            rate_limiter=Mock(),
            session_manager=None,
            get_job_list=Mock(return_value=(jobs, job_info)),
        )
        executed = []

        def fake_process_job(_client, _course, job, *_args, **_kwargs):
            executed.append(job["objectid"])
            return StudyResult.SUCCESS

        with patch("api.study_runner.process_job", side_effect=fake_process_job):
            res = process_chapter(
                client,
                {"courseId": "c1", "title": "课程"},
                {"id": "1", "title": "第一章", "has_finished": True},
                1.0,
                {},
            )
        self.assertEqual(res.name, "SUCCESS")
        self.assertEqual(set(executed), {"obj-video-1", "obj-video-2", "obj-audio-3"})


class ForceVideoTimeConfigAndWebTests(unittest.TestCase):
    def test_init_chaoxing_propagates_force_video_time(self):
        cx_off = init_chaoxing({"username": "13800138000", "password": "pw", "jobs": 1}, {})
        self.assertFalse(cx_off.force_video_time)
        cx_on = init_chaoxing(
            {"username": "13800138000", "password": "pw", "jobs": 1, "force_video_time": True},
            {},
        )
        self.assertTrue(cx_on.force_video_time)

    def test_cli_config_ini_and_args_parse_force_video_time(self):
        with tempfile.NamedTemporaryFile("w", suffix=".ini", delete=False, encoding="utf-8") as f:
            f.write("[common]\nusername = 13800138000\npassword = pw\nforce_video_time = true\n")
            path = f.name
        try:
            common, _, _ = main.load_config_from_file(path)
            self.assertTrue(common["force_video_time"])
        finally:
            os.unlink(path)

        with patch("sys.argv", ["main.py", "-u", "13800138000", "-p", "pw", "--force-video-time"]):
            common, _, _ = main.init_config()
            self.assertTrue(common["force_video_time"])

    def test_web_tasks_validates_and_persists_force_video_time(self):
        base_payload = {
            "username": "13800138000",
            "password": "pw",
            "course_list": ["1001"],
            "jobs": 1,
            "speed": 1.0,
        }
        common_default, _ = web_tasks.build_study_config(base_payload)
        self.assertFalse(common_default["force_video_time"])

        with self.assertRaisesRegex(ValueError, "force_video_time"):
            web_tasks.build_study_config({**base_payload, "force_video_time": "yes"})

        common_on, configs = web_tasks.build_study_config({**base_payload, "force_video_time": True})
        self.assertTrue(common_on["force_video_time"])

        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        launched = []
        task_id = web_tasks.start_study_task(
            store,
            common_on,
            configs,
            launch_study=lambda tid, _s, cfg, *_c: launched.append((tid, cfg["force_video_time"])),
        )
        self.assertTrue(store.get_status(task_id)["force_video_time"])
        self.assertEqual(launched, [(task_id, True)])


if __name__ == "__main__":
    unittest.main()
