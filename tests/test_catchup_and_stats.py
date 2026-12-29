"""Unit tests for Stage 2 tasks 2.2 (catch-up pass), 2.3 (statistics route & cleanups), and 2.4 (captcha routes/wiring)."""

from contextlib import nullcontext
from copy import deepcopy
import os
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch

import requests

import app as web
from api import study_runner, web_tasks
from api.base import Account, Chaoxing, CookieSessionExpiredError, StudyResult
from api.exceptions import InputFormatError
from api.study_runner import (
    ChapterResult,
    ChapterTask,
    JobProcessor,
    process_course,
    validate_catchup_rounds,
)
from api.task_state import TaskNotFound, TaskStore
from api.tiku_base import Tiku


COURSE = {"courseId": "course-1", "clazzId": "class-1", "cpi": "cpi-1", "title": "高等数学"}


def _point(chapter_id="1", *, title=None, has_finished=False, job_count=1, **extra):
    return {
        "id": str(chapter_id),
        "title": title or f"第{chapter_id}章",
        "has_finished": has_finished,
        "jobCount": job_count,
        **extra,
    }


def _cfg(**overrides):
    base = {
        "jobs": 2,
        "speed": 1.0,
        "retry_interval": 0,
        "notopen_action": "retry",
    }
    base.update(overrides)
    return base


class CatchupPassTests(unittest.TestCase):
    def test_validate_catchup_rounds_defaults_clamps_and_rejects_invalid(self):
        self.assertEqual(validate_catchup_rounds(None), 1)
        self.assertEqual(validate_catchup_rounds(0), 0)
        self.assertEqual(validate_catchup_rounds("0"), 0)
        self.assertEqual(validate_catchup_rounds(1), 1)
        self.assertEqual(validate_catchup_rounds("1"), 1)
        # Upper-bounded to prevent unbounded loops
        self.assertEqual(validate_catchup_rounds(5), 1)
        self.assertEqual(validate_catchup_rounds("99"), 1)
        for bad in (True, False, -1, "-2", 1.5, "abc", [], {}):
            with self.subTest(bad=bad), self.assertRaises(InputFormatError):
                validate_catchup_rounds(bad)

    def test_catchup_enabled_recovers_failed_and_unconfirmed_chapters_with_notopen_continue(self):
        ch1 = _point("ch-1", has_finished=False, _unconfirmed=True)
        ch2 = _point("ch-2", has_finished=False)
        ch3 = _point("ch-3", has_finished=False)
        refreshed = {
            "points": [
                _point("ch-1", has_finished=True),   # still caught up because _unconfirmed
                _point("ch-2", has_finished=False),  # failed in main pass -> recovered in catch-up
                _point("ch-3", has_finished=False),  # still NOT_OPEN in catch-up -> skipped via continue
            ]
        }
        client = Mock(session_manager=None)
        client.get_course_point.return_value = refreshed

        calls = []
        notopen_actions_seen = []

        def fake_process_chapter(_cx, _course, pt, _speed, cfg, **_kwargs):
            pid = pt["id"]
            calls.append(pid)
            notopen_actions_seen.append((pid, cfg.get("notopen_action")))
            if pid == "ch-1":
                return ChapterResult.SUCCESS
            if pid == "ch-2":
                # Fail on the single main-pass try, succeed on catch-up
                return ChapterResult.ERROR if calls.count("ch-2") == 1 else ChapterResult.SUCCESS
            if pid == "ch-3":
                return ChapterResult.NOT_OPEN
            return ChapterResult.SUCCESS

        orig_init = JobProcessor.__init__

        def short_init(proc, *args, **kwargs):
            orig_init(proc, *args, **kwargs)
            proc.max_tries = 1

        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", web_tasks.initial_study_status(), {"courses": [], "active_jobs": {}})
        progress = web_tasks.StudyProgress(store, task_id)
        progress.set_courses([COURSE])
        progress.begin_course(COURSE, 0)
        progress.add_chapters(COURSE, {"points": [ch1, ch2, ch3]})

        cfg = _cfg(
            jobs=1,
            notopen_action="retry",
            catchup_rounds=1,
            task_store=store,
            task_id=task_id,
            chapter_result_callback=progress.chapter_result,
        )
        with patch.object(JobProcessor, "__init__", short_init), \
             patch("api.study_runner.process_chapter", side_effect=fake_process_chapter), \
             patch("api.study_runner.verify_course", return_value={"status": "confirmed"}):
            result = process_course(client, COURSE, cfg, point_list={"points": [ch1, ch2, ch3]})
        progress.finish_course(COURSE, result)

        # Re-fetched chapter list exactly once for catch-up
        client.get_course_point.assert_called_once_with("course-1", "class-1", "cpi-1")
        # Catch-up ran ch-1 (_unconfirmed), ch-2 (ERROR->SUCCESS), ch-3 (NOT_OPEN->continue)
        self.assertEqual(calls.count("ch-1"), 2)
        self.assertEqual(calls.count("ch-2"), 2)
        self.assertEqual(calls.count("ch-3"), 2)
        # Catch-up forced notopen_action="continue" even though main pass used "retry"
        catchup_actions = [act for pid, act in notopen_actions_seen[3:]]
        self.assertEqual(catchup_actions, ["continue", "continue", "continue"])
        # _unconfirmed cleared on ch-1 and ch-2 recovered to SUCCESS
        self.assertFalse(result.tasks[0].point.get("_unconfirmed", False))
        self.assertEqual(result.tasks[0].result, ChapterResult.SUCCESS)
        self.assertEqual(result.tasks[1].result, ChapterResult.SUCCESS)
        # ch-3 remained failed from main pass (not silently masked as success)
        self.assertEqual(result.tasks[2].result, ChapterResult.ERROR)
        # Final completion_stat reflects 2/3 (66%)
        self.assertEqual(
            result.completion_stat,
            {
                "course_id": "course-1",
                "clazz_id": "class-1",
                "title": "高等数学",
                "done_chapters": 2,
                "total_chapters": 3,
                "percent": 66,
            },
        )
        # StudyProgress also upgraded ch-2 from error -> completed
        details = store.get_details(task_id)["courses"][0]
        self.assertEqual([c["status"] for c in details["chapters"]], ["completed", "completed", "error"])
        self.assertEqual(store.get_status(task_id)["completion_stats"], [result.completion_stat])

    def test_catchup_disabled_when_zero(self):
        ch1 = _point("ch-1", _unconfirmed=True)
        ch2 = _point("ch-2")
        client = Mock(session_manager=None)

        orig_init = JobProcessor.__init__

        def short_init(proc, *args, **kwargs):
            orig_init(proc, *args, **kwargs)
            proc.max_tries = 1

        with patch.object(JobProcessor, "__init__", short_init), \
             patch(
                 "api.study_runner.process_chapter",
                 side_effect=[ChapterResult.SUCCESS, ChapterResult.ERROR],
             ) as run, \
             patch("api.study_runner.verify_course", return_value={"status": "unknown"}):
            result = process_course(
                client, COURSE, _cfg(jobs=1, catchup_rounds=0), point_list={"points": [ch1, ch2]}
            )

        client.get_course_point.assert_not_called()
        self.assertEqual(run.call_count, 2)
        self.assertEqual(result.completion_stat["done_chapters"], 1)
        self.assertEqual(result.completion_stat["percent"], 50)

    def test_catchup_respects_cancellation_before_and_during_catchup(self):
        cancel = threading.Event()
        ch1 = _point("ch-1")
        ch2 = _point("ch-2")
        client = Mock(session_manager=None)

        def fetch_then_cancel(*_args):
            cancel.set()
            return {"points": [_point("ch-1"), _point("ch-2")]}

        client.get_course_point.side_effect = fetch_then_cancel

        orig_init = JobProcessor.__init__

        def short_init(proc, *args, **kwargs):
            orig_init(proc, *args, **kwargs)
            proc.max_tries = 1

        with patch.object(JobProcessor, "__init__", short_init), \
             patch("api.study_runner.process_chapter", return_value=ChapterResult.ERROR) as run, \
             patch("api.study_runner.verify_course", return_value={"status": "unknown"}):
            process_course(
                client,
                COURSE,
                _cfg(jobs=1, catchup_rounds=1, cancel_check=cancel.is_set),
                point_list={"points": [ch1, ch2]},
            )

        # Cancelled right as get_course_point returned -> catch-up must NOT run process_chapter again
        self.assertEqual(client.get_course_point.call_count, 1)
        self.assertEqual(run.call_count, 2)

        # Also test cancelling mid-catchup between chapters
        cancel2 = threading.Event()
        client2 = Mock(session_manager=None)
        client2.get_course_point.return_value = {"points": [_point("ch-1"), _point("ch-2")]}
        phase = {"count": 0}

        def process_cancel_mid(_cx, _course, pt, _speed, _cfg, **_kwargs):
            phase["count"] += 1
            if phase["count"] == 3:  # First chapter of catch-up
                cancel2.set()
                return ChapterResult.SKIPPED
            return ChapterResult.ERROR

        with patch.object(JobProcessor, "__init__", short_init), \
             patch("api.study_runner.process_chapter", side_effect=process_cancel_mid) as run2, \
             patch("api.study_runner.verify_course", return_value={"status": "unknown"}):
            process_course(
                client2,
                COURSE,
                _cfg(jobs=1, catchup_rounds=1, cancel_check=cancel2.is_set),
                point_list={"points": [_point("ch-1"), _point("ch-2")]},
            )

        # 2 main calls + 1 catch-up call (2nd catch-up chapter skipped immediately due to cancel)
        self.assertEqual(run2.call_count, 3)

    def test_catchup_anti_infinite_loop_dedupes_ids_and_caps_rounds(self):
        ch1 = _point("dup-1")
        client = Mock(session_manager=None)
        # Refreshed response maliciously/buggily repeats the same chapter ID 3 times
        client.get_course_point.return_value = {
            "points": [_point("dup-1"), _point("dup-1"), _point("dup-1")]
        }

        orig_init = JobProcessor.__init__

        def short_init(proc, *args, **kwargs):
            orig_init(proc, *args, **kwargs)
            proc.max_tries = 1

        with patch.object(JobProcessor, "__init__", short_init), \
             patch("api.study_runner.process_chapter", return_value=ChapterResult.ERROR) as run, \
             patch("api.study_runner.verify_course", return_value={"status": "unknown"}):
            process_course(
                client,
                COURSE,
                _cfg(jobs=1, catchup_rounds=10),  # clamped to 1
                point_list={"points": [ch1]},
            )

        # 1 main attempt + exactly 1 deduplicated catch-up attempt (never 3 or 10)
        self.assertEqual(client.get_course_point.call_count, 1)
        self.assertEqual(run.call_count, 2)

    def test_catchup_resolves_manual_review_by_4tuple_and_updates_completion_stats(self):
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", web_tasks.initial_study_status(), {"courses": [], "active_jobs": {}})

        ch1 = _point("ch-1", title="测验章")
        work_job = {"type": "workid", "jobid": "w-100", "name": "章节测验"}
        attempt_counter = {"n": 0}

        def fake_job(_cx, _course, job, *_args, **_kwargs):
            attempt_counter["n"] += 1
            if attempt_counter["n"] <= 2:
                job["_work_err"] = "submit:not-json"
                return StudyResult.ERROR
            # Succeeds on catch-up pass!
            return StudyResult.SUCCESS

        client = SimpleNamespace(
            session_manager=None,
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=([dict(work_job)], {})),
            get_course_point=Mock(return_value={"points": [_point("ch-1", title="测验章", has_finished=False)]}),
        )
        notified = []

        orig_init = JobProcessor.__init__

        def short_init(proc, *args, **kwargs):
            orig_init(proc, *args, **kwargs)
            proc.max_tries = 2

        cfg = _cfg(
            jobs=1,
            catchup_rounds=1,
            task_store=store,
            task_id=task_id,
            manual_review_notify_callback=lambda items: notified.append(items),
        )
        with patch.object(JobProcessor, "__init__", short_init), \
             patch("api.study_runner.process_job", side_effect=fake_job), \
             patch("api.study_runner.verify_course", return_value={"status": "confirmed"}):
            result = process_course(client, COURSE, cfg, point_list={"points": [ch1]})

        self.assertTrue(result.success)
        self.assertEqual(notified, [], "catch-up resolved quiz must not escalate or notify")
        self.assertEqual(len(result.manual_reviews), 1)
        self.assertEqual(result.manual_reviews[0]["status"], "resolved")
        self.assertEqual(result.completion_stat["done_chapters"], 1)
        self.assertEqual(result.completion_stat["percent"], 100)
        snap = store.get_snapshot(task_id)
        self.assertEqual(snap["manual_review_tasks"][0]["status"], "resolved")
        self.assertEqual(snap["completion_stats"][0]["percent"], 100)


class TikuConfigPathCleanupTests(unittest.TestCase):
    def test_tiku_resolves_config_path_by_precedence_and_reads_percent_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_ini = Path(tmp) / "config.ini"
            env_ini = Path(tmp) / "env.ini"
            explicit_ini = Path(tmp) / "explicit.ini"
            override_ini = Path(tmp) / "override.ini"

            data_ini.write_text("[tiku]\ntoken = data%token\n", encoding="utf-8")
            env_ini.write_text("[tiku]\ntoken = env%token\n", encoding="utf-8")
            explicit_ini.write_text("[tiku]\ntoken = explicit%token\n", encoding="utf-8")
            override_ini.write_text("[tiku]\ntoken = override%token\n", encoding="utf-8")

            # 1. Explicit config_path constructor arg wins
            t1 = Tiku(config_path=str(explicit_ini))
            self.assertEqual(t1.resolve_config_path(), str(explicit_ini))
            self.assertEqual(t1._get_conf()["token"], "explicit%token")

            # 2. Instance/class CONFIG_PATH override wins over env and data_dir
            t2 = Tiku()
            t2.CONFIG_PATH = str(override_ini)
            with patch.dict(os.environ, {"CHAOXING_CONFIG_PATH": str(env_ini), "CHAOXING_DATA_DIR": tmp}):
                self.assertEqual(t2.resolve_config_path(), str(override_ini))
                self.assertEqual(t2._get_conf()["token"], "override%token")

            # 3. CHAOXING_CONFIG_PATH env var wins over data_dir()
            t3 = Tiku()
            with patch.dict(os.environ, {"CHAOXING_CONFIG_PATH": str(env_ini), "CHAOXING_DATA_DIR": tmp}):
                self.assertEqual(t3.resolve_config_path(), str(env_ini))
                self.assertEqual(t3._get_conf()["token"], "env%token")

            # 4. CHAOXING_DATA_DIR / data_dir() dynamic fallback
            t4 = Tiku()
            with patch.dict(os.environ, {"CHAOXING_DATA_DIR": tmp}, clear=False):
                os.environ.pop("CHAOXING_CONFIG_PATH", None)
                self.assertEqual(t4.resolve_config_path(), str(data_ini))
                self.assertEqual(t4._get_conf()["token"], "data%token")


class VideoReportIntervalTests(unittest.TestCase):
    def setUp(self):
        self.client = Chaoxing(account=Account("alice", "secret"), tiku=None)
        self.addCleanup(self.client.close)

    def test_parse_report_time_interval_handles_valid_invalid_and_clamped_values(self):
        self.assertEqual(self.client._get_video_wait_time(None), 60)
        self.assertEqual(self.client._get_video_wait_time({}), 60)
        self.assertEqual(self.client._get_video_wait_time({"reportTimeInterval": 15}), 15)
        self.assertEqual(self.client._get_video_wait_time({"reportTimeInterval": "45"}), 45)
        self.assertEqual(self.client._get_video_wait_time({"reportTimeInterval": 999}), 300)
        for bad in (0, -10, "bad", "", None, True, False, float("nan")):
            with self.subTest(bad=bad):
                self.assertEqual(self.client._get_video_wait_time({"reportTimeInterval": bad}), 60)

    def test_study_video_uses_job_info_report_time_interval_consistently(self):
        session = SimpleNamespace(cookies=[])
        job = {
            "name": "interval-video",
            "playTime": 0,
            "objectid": "obj-1",
            "jobid": "j-1",
            "otherinfo": "nodeId_1-x",
            "videoFaceCaptureEnc": "",
            "attDuration": "",
            "attDurationEnc": "",
            "rt": "0.9",
        }
        now = [1000.0]
        reported_times = []

        def fake_time():
            return now[0]

        def fake_wait(_seconds, _cancel=None):
            now[0] += 5.0
            return False

        def fake_log(_sess, _c, _j, _info, _tok, _dur, playing_time, *_args, **_kwargs):
            reported_times.append(playing_time)
            return (playing_time >= 45, 200)

        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "_refresh_video_status", return_value={"dtoken": "tok", "duration": 45}), \
             patch.object(self.client, "video_progress_log", side_effect=fake_log), \
             patch("api.base.time.time", side_effect=fake_time), \
             patch("api.base._wait_for_cancel", side_effect=fake_wait), \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {"reportTimeInterval": "15"}, _speed=1.0)

        self.assertEqual(res, StudyResult.SUCCESS)
        # Reports at 0s, 15s, 30s, 45s matching reportTimeInterval=15
        self.assertEqual(reported_times, [0, 15, 30, 45])


class CourseStatisticsAndCaptchaRoutesTests(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)
        self.patch("app.task_store", self.store)
        self.patch("requests.sessions.Session.request", side_effect=AssertionError("offline tests only"))
        self.client = web.app.test_client()
        self.chaoxing = MagicMock()
        self.chaoxing.login.return_value = {"status": True, "msg": "ok"}
        self.chaoxing.get_course_list.return_value = [
            {"courseId": "c-100", "clazzId": "cls-200", "cpi": "cpi-300", "title": "高数"}
        ]
        self.patch("app.Chaoxing", return_value=self.chaoxing)
        self.patch("app.Tiku")

    def patch(self, target, *args, **kwargs):
        patcher = patch(target, *args, **kwargs)
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def test_course_statistics_route_with_course_object_and_resolved_cpi(self):
        expected = {"visits": 12, "watched_minutes": 42.5, "total_minutes": 100.0, "warnings": []}
        with patch("app.CourseTools") as tools_cls:
            tools_cls.return_value.get_statistics.return_value = expected

            # Form 1: full course dict with cpi -> does not call get_course_list
            resp1 = self.client.post(
                "/api/course/statistics",
                json={
                    "username": "alice",
                    "password": "",
                    "use_cookies": True,
                    "course": {"courseId": "c-100", "clazzId": "cls-200", "cpi": "cpi-300", "title": "高数"},
                },
            )
            self.assertEqual(resp1.status_code, 200)
            self.assertEqual(resp1.get_json(), {"status": True, "data": expected})
            self.chaoxing.get_course_list.assert_not_called()
            tools_cls.return_value.get_statistics.assert_called_once()

            # Form 2: course_id + clazz_id without cpi -> resolves cpi via get_course_list
            tools_cls.return_value.get_statistics.reset_mock()
            resp2 = self.client.post(
                "/api/course/statistics",
                json={
                    "username": "alice",
                    "password": "secret",
                    "course_id": "c-100",
                    "clazz_id": "cls-200",
                },
            )
            self.assertEqual(resp2.status_code, 200)
            self.assertEqual(resp2.get_json(), {"status": True, "data": expected})
            self.chaoxing.get_course_list.assert_called_once()
            called_course = tools_cls.return_value.get_statistics.call_args.args[0]
            self.assertEqual(called_course["cpi"], "cpi-300")

    def test_course_statistics_route_error_status_codes(self):
        # 400 validation errors
        for payload in (
            {},
            {"username": "", "password": "pw", "course_id": "1", "clazz_id": "2"},
            {"username": "alice", "password": "pw"},
            {"username": "alice", "password": "pw", "course": "bad"},
            {"username": "alice", "password": "pw", "course_id": "1", "clazz_id": ""},
            {"username": "alice", "password": "pw", "course_id": True, "clazz_id": "2"},
        ):
            with self.subTest(payload=payload):
                self.assertEqual(self.client.post("/api/course/statistics", json=payload).status_code, 400)

        # 404 when course_id/clazz_id not found during cpi lookup
        resp_404 = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "pw", "course_id": "missing", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_404.status_code, 404)

        # 401 when login fails
        self.chaoxing.login.return_value = {"status": False, "msg": "密码错误"}
        resp_401 = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "pw", "course_id": "c-100", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_401.status_code, 401)

        # 502 transient when login reports transient failure
        self.chaoxing.login.return_value = {"status": False, "transient": True, "msg": "网络超时"}
        resp_502_login = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "", "use_cookies": True, "course_id": "c-100", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_502_login.status_code, 502)
        self.assertTrue(resp_502_login.get_json()["transient"])

        # 401 when cookie session expired
        self.chaoxing.login.return_value = {"status": True}
        self.chaoxing.get_course_list.side_effect = CookieSessionExpiredError("cookies 已失效")
        resp_expired = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "", "use_cookies": True, "course_id": "c-100", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_expired.status_code, 401)

        # 502 on RequestException
        self.chaoxing.get_course_list.side_effect = requests.exceptions.ConnectionError("reset by peer")
        resp_502 = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "pw", "course_id": "c-100", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_502.status_code, 502)
        self.assertTrue(resp_502.get_json()["transient"])

        # 500 on unexpected error
        self.chaoxing.get_course_list.side_effect = RuntimeError("unexpected boom")
        resp_500 = self.client.post(
            "/api/course/statistics",
            json={"username": "alice", "password": "pw", "course_id": "c-100", "clazz_id": "cls-200"},
        )
        self.assertEqual(resp_500.status_code, 500)
        self.assertFalse(resp_500.get_json()["status"])

    def test_parse_captcha_action_validation(self):
        self.assertEqual(
            web_tasks.parse_captcha_action({"username": " alice ", "action": "SUBMIT", "code": " ab12 ", "captcha_id": " cid-1 "}),
            ("alice", "submit", "ab12", "cid-1"),
        )
        self.assertEqual(
            web_tasks.parse_captcha_action({"username": "alice", "action": "refresh"}),
            ("alice", "refresh", "", ""),
        )
        self.assertEqual(
            web_tasks.parse_captcha_action({"username": "alice", "action": "skip", "captcha_id": "cid-2"}),
            ("alice", "skip", "", "cid-2"),
        )
        for bad in (
            "not-a-dict",
            {},
            {"username": " ", "action": "skip"},
            {"username": "alice", "action": "unknown"},
            {"username": "alice", "action": "submit"},
            {"username": "alice", "action": "submit", "code": "   "},
            {"username": "alice", "action": "submit", "code": 1234},
            {"username": "alice", "action": "skip", "captcha_id": 99},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                web_tasks.parse_captcha_action(bad)

    def test_captcha_get_and_post_routes_with_stubbed_task_store(self):
        stub_store = MagicMock()
        prompt = {
            "captcha_id": "cap-1",
            "image_data_url": "data:image/png;base64,iVBORw0KGgo=",
            "status": "waiting",
        }
        stub_store.get_captcha_prompt.return_value = prompt
        stub_store.resolve_captcha.return_value = {"task_id": "t-1", "captcha_id": "cap-1", "action": "submit"}

        with patch("app.task_store", stub_store):
            # GET 200
            r_get = self.client.get("/api/task/t-1/captcha")
            self.assertEqual(r_get.status_code, 200)
            self.assertEqual(r_get.get_json(), {"status": True, "data": prompt})
            stub_store.get_captcha_prompt.assert_called_once_with("t-1")

            # GET 404 on TaskNotFound and KeyError
            for exc in (TaskNotFound("missing"), KeyError("missing")):
                stub_store.get_captcha_prompt.side_effect = exc
                self.assertEqual(self.client.get("/api/task/missing/captcha").status_code, 404)

            # POST submit 200
            r_post = self.client.post(
                "/api/task/t-1/captcha",
                json={"username": "alice", "action": "submit", "code": " X9Y8 ", "captcha_id": "cap-1"},
            )
            self.assertEqual(r_post.status_code, 200)
            self.assertEqual(r_post.get_json()["status"], True)
            stub_store.resolve_captcha.assert_called_once_with(
                "t-1", "alice", "submit", code="X9Y8", captcha_id="cap-1"
            )

            # POST refresh & skip 200
            stub_store.resolve_captcha.reset_mock()
            r_ref = self.client.post(
                "/api/task/t-1/captcha",
                json={"username": "alice", "action": "refresh"},
            )
            self.assertEqual(r_ref.status_code, 200)
            stub_store.resolve_captcha.assert_called_once_with(
                "t-1", "alice", "refresh", code="", captcha_id=""
            )

            # POST 400 on validation error (empty code on submit)
            self.assertEqual(
                self.client.post(
                    "/api/task/t-1/captcha",
                    json={"username": "alice", "action": "submit", "code": ""},
                ).status_code,
                400,
            )

            # POST 404 on TaskNotFound
            stub_store.resolve_captcha.side_effect = TaskNotFound("t-missing")
            self.assertEqual(
                self.client.post(
                    "/api/task/t-missing/captcha",
                    json={"username": "alice", "action": "skip"},
                ).status_code,
                404,
            )

            # POST 400 on store ValueError
            stub_store.resolve_captcha.side_effect = ValueError("验证码请求已过期")
            self.assertEqual(
                self.client.post(
                    "/api/task/t-1/captcha",
                    json={"username": "alice", "action": "skip"},
                ).status_code,
                400,
            )

            # POST 500 on unexpected error
            stub_store.resolve_captcha.side_effect = RuntimeError("internal fail")
            self.assertEqual(
                self.client.post(
                    "/api/task/t-1/captcha",
                    json={"username": "alice", "action": "skip"},
                ).status_code,
                500,
            )

    def test_run_study_task_wires_optional_captcha_handler_and_chaoxing_uses_it(self):
        # 1. When store exposes request_captcha, run_study_task injects captcha_handler into common_config
        captured_config = {}
        store = TaskStore()
        self.addCleanup(store.close)
        store.request_captcha = Mock(return_value={"action": "submit", "code": "1234"})
        task_id = store.create("alice", web_tasks.initial_study_status(), {"courses": [], "active_jobs": {}})

        fake_client = MagicMock()
        fake_client.login.return_value = {"status": True}
        fake_client.get_course_list.return_value = [COURSE]
        fake_client.get_course_point.return_value = {"points": []}

        def fake_init(common_cfg, _tiku_cfg):
            captured_config.update(common_cfg)
            return fake_client

        with patch("api.study_runner.init_chaoxing", side_effect=fake_init), \
             patch("api.study_runner.process_course", return_value=study_runner.CourseResult((), {"status": "confirmed"})):
            web_tasks.run_study_task(
                task_id,
                store,
                {
                    "username": "alice",
                    "password": "secret",
                    "use_cookies": False,
                    "course_list": ["course-1"],
                    "jobs": 1,
                    "speed": 1.0,
                    "retry_interval": 0,
                    "notopen_action": "retry",
                    "interactive": False,
                    "shutdown_on_complete": False,
                    "include_homework": False,
                    "parallel_media": False,
                    "catchup_rounds": 1,
                },
                {},
                {"provider": ""},
            )

        handler = captured_config.get("captcha_handler")
        self.assertTrue(callable(handler))
        res = handler(image_base64="AAAA", reason="antispider")
        self.assertEqual(res, {"action": "submit", "code": "1234"})
        store.request_captcha.assert_called_once()
        self.assertEqual(store.request_captcha.call_args.args[0], task_id)
        self.assertEqual(store.request_captcha.call_args.kwargs["image_base64"], "AAAA")
        self.assertTrue(callable(store.request_captcha.call_args.kwargs["cancel_check"]))

        # 2. Chaoxing.solve_captcha invokes solver.attempt_with_fallback when captcha_handler is set
        cx = Chaoxing(account=Account("alice", "secret"), tiku=None, captcha_handler=handler)
        self.addCleanup(cx.close)
        with patch("api.base.CAPTCHA_PROTOCOL_VERIFIED", False), patch("api.base.CxCaptcha") as solver_cls:
            solver_cls.return_value.attempt_with_fallback = Mock(return_value=True)
            self.assertTrue(cx.solve_captcha())
            solver_cls.return_value.attempt_with_fallback.assert_called_once()
            self.assertIs(solver_cls.return_value.attempt_with_fallback.call_args.kwargs["manual_handler"], handler)

    def test_config_and_start_preserve_and_validate_catchup_rounds(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(web, "CONFIG_FILE", str(Path(directory) / "config.json")):
            self.assertEqual(
                self.client.post("/api/config", json={"settings": {"catchup_rounds": -1}}).status_code,
                400,
            )
            self.assertEqual(
                self.client.post("/api/config", json={"settings": {"catchup_rounds": True}}).status_code,
                400,
            )
            resp_ok = self.client.post("/api/config", json={"settings": {"catchup_rounds": 0}})
            self.assertEqual(resp_ok.status_code, 200)
            self.assertEqual(self.client.get("/api/config").get_json()["data"]["settings"]["catchup_rounds"], 0)

            # Clamped >1 to 1 on save
            resp_clamp = self.client.post("/api/config", json={"settings": {"catchup_rounds": 3}})
            self.assertEqual(resp_clamp.status_code, 200)
            self.assertEqual(self.client.get("/api/config").get_json()["data"]["settings"]["catchup_rounds"], 1)

        # build_study_config default and validation
        cfg_default, _ = web_tasks.build_study_config({
            "username": "alice", "password": "secret", "course_list": ["c-1"],
        })
        self.assertEqual(cfg_default["catchup_rounds"], 1)

        cfg_zero, _ = web_tasks.build_study_config({
            "username": "alice", "password": "secret", "course_list": ["c-1"], "catchup_rounds": 0,
        })
        self.assertEqual(cfg_zero["catchup_rounds"], 0)

        with self.assertRaises(InputFormatError):
            web_tasks.build_study_config({
                "username": "alice", "password": "secret", "course_list": ["c-1"], "catchup_rounds": -1,
            })


if __name__ == "__main__":
    unittest.main()
