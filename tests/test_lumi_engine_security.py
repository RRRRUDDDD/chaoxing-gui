"""Unit tests for Lumi-inspired scheduler stability, session resilience, and security hardening."""

from __future__ import annotations

from collections import OrderedDict
from http.cookiejar import Cookie
import json
import os
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import requests

import app as app_module
import main
from api import cookies as cookies_mod
from api import privacy, study_runner
from api.base import StudyResult
from api.config import GlobalConst as gc
from api.cookies import (
    SSL_LOGIN_HINT,
    CookieValidationStatus,
    classify_request_error,
    validate_cookie_session,
)
from api.exceptions import InputFormatError
from api.session import SessionManager, reset_current_connections
from api.study_runner import (
    CAPTCHA_PAGE_REASON,
    ChapterResult,
    ChapterTask,
    CourseResult,
    JobProcessor,
    MEDIA_LOCK,
    course_completion_stats,
    filter_courses,
    format_completion_summary,
    is_media_job,
    process_chapter,
    process_course,
    process_job,
)


COURSE = {"courseId": "1001", "clazzId": "cls-1", "cpi": "cpi-1", "title": "高等数学"}


def _point(index: int = 1, **extra):
    return {
        "id": str(index),
        "title": f"第 {index} 章",
        "has_finished": False,
        "jobCount": 1,
        **extra,
    }


def _cfg(**extra):
    return {
        "jobs": 2,
        "speed": 1.0,
        "retry_interval": 0.0,
        "notopen_action": "retry",
        **extra,
    }


class SchedulerMediaAndNoJobTests(unittest.TestCase):
    def test_default_parallel_media_config_is_false(self):
        self.assertFalse(gc.PARALLEL_MEDIA)
        self.assertTrue(is_media_job({"type": "video"}))
        self.assertTrue(is_media_job({"type": "audio"}))
        self.assertTrue(is_media_job({"type": "live"}))
        self.assertFalse(is_media_job({"type": "workid"}))
        self.assertFalse(is_media_job({"type": "document"}))
        self.assertFalse(is_media_job({"type": "read"}))

    def test_media_lock_serializes_videos_across_workers_while_non_media_runs_parallel(self):
        active_media = 0
        max_active_media = 0
        media_entered = threading.Event()
        doc_ran_during_media = threading.Event()
        release_first_media = threading.Event()
        lock = threading.Lock()

        def fake_video(*_args, **_kwargs):
            nonlocal active_media, max_active_media
            with lock:
                active_media += 1
                max_active_media = max(max_active_media, active_media)
            media_entered.set()
            release_first_media.wait(timeout=3.0)
            time.sleep(0.03)
            with lock:
                active_media -= 1
            return StudyResult.SUCCESS

        def fake_doc(*_args, **_kwargs):
            if media_entered.wait(timeout=3.0):
                doc_ran_during_media.set()
                release_first_media.set()
            return StudyResult.SUCCESS

        client = SimpleNamespace(
            study_video=fake_video,
            study_document=fake_doc,
        )

        results = []
        t1 = threading.Thread(
            target=lambda: results.append(
                process_job(client, COURSE, {"type": "video", "jobid": "v1"}, {}, 1.0, parallel_media=False)
            )
        )
        t2 = threading.Thread(
            target=lambda: results.append(
                process_job(client, COURSE, {"type": "video", "jobid": "v2"}, {}, 1.0, parallel_media=False)
            )
        )
        t3 = threading.Thread(
            target=lambda: results.append(
                process_job(client, COURSE, {"type": "document", "jobid": "d1"}, {}, 1.0, parallel_media=False)
            )
        )
        t1.start()
        self.assertTrue(media_entered.wait(timeout=3.0))
        t2.start()
        t3.start()
        for t in (t1, t2, t3):
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())

        self.assertEqual(max_active_media, 1, "serialized media must never overlap")
        self.assertTrue(doc_ran_during_media.is_set(), "non-media document must run while video holds MEDIA_LOCK")
        self.assertEqual(results, [StudyResult.SUCCESS] * 3)

    def test_parallel_media_option_allows_concurrent_videos(self):
        both_running = threading.Barrier(2, timeout=3.0)
        client = SimpleNamespace(
            study_video=lambda *_a, **_k: (both_running.wait(), StudyResult.SUCCESS)[1],
        )
        outcomes = []
        threads = [
            threading.Thread(
                target=lambda idx=i: outcomes.append(
                    process_job(client, COURSE, {"type": "video", "jobid": f"v{idx}"}, {}, 1.0, parallel_media=True)
                )
            )
            for i in range(2)
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())
        self.assertEqual(outcomes, [StudyResult.SUCCESS, StudyResult.SUCCESS])

    def test_cancel_unblocks_worker_waiting_for_media_lock(self):
        cancel = threading.Event()
        client = SimpleNamespace(study_video=Mock(return_value=StudyResult.SUCCESS))
        results = []

        self.assertTrue(MEDIA_LOCK.acquire(timeout=2.0))
        try:
            worker = threading.Thread(
                target=lambda: results.append(
                    process_job(
                        client,
                        COURSE,
                        {"type": "video", "jobid": "v-wait"},
                        {},
                        1.0,
                        cancel_check=cancel.is_set,
                        parallel_media=False,
                    )
                )
            )
            worker.start()
            time.sleep(0.05)
            cancel.set()
            worker.join(timeout=2.0)
            self.assertFalse(worker.is_alive())
        finally:
            MEDIA_LOCK.release()

        self.assertEqual(results, [StudyResult.SKIPPED])
        client.study_video.assert_not_called()

    def test_process_chapter_prioritizes_non_media_before_media(self):
        order = []
        jobs = [
            {"type": "video", "jobid": "v1"},
            {"type": "live", "jobid": "l1"},
            {"type": "workid", "jobid": "w1"},
            {"type": "document", "jobid": "d1"},
        ]
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=(jobs, {})),
        )

        def record(_cx, _course, job, *_args, **_kwargs):
            order.append(job["jobid"])
            return StudyResult.SUCCESS

        with patch("api.study_runner.process_job", side_effect=record):
            res = process_chapter(client, COURSE, _point(jobCount=4), 1.0, _cfg(parallel_media=False))

        self.assertEqual(res, ChapterResult.SUCCESS)
        self.assertEqual(set(order[:2]), {"w1", "d1"})
        self.assertEqual(order[2:], ["v1", "l1"])

    def test_finished_chapter_skips_no_job_cards_and_runs_real_workid_cards(self):
        chapter = _point(has_finished=True, jobCount=3)
        jobs = [
            {"type": "workid", "jobid": "graded-no-job", "_no_job": True},
            {"type": "video", "jobid": "optional-video"},
            {"type": "workid", "jobid": "pending-work"},
        ]
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=(jobs, {})),
        )
        seen = []
        with patch(
            "api.study_runner.process_job",
            side_effect=lambda _cx, _c, job, *_a, **_k: (seen.append(job["jobid"]), StudyResult.SUCCESS)[1],
        ):
            res = process_chapter(client, COURSE, chapter, 1.0, _cfg())

        self.assertEqual(res, ChapterResult.SUCCESS)
        self.assertEqual(seen, ["pending-work"])

    def test_finished_chapter_with_only_no_job_cards_succeeds_without_fetching_work(self):
        chapter = _point(has_finished=True, jobCount=1)
        jobs = [{"type": "workid", "jobid": "already-graded", "_no_job": True}]
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=(jobs, {})),
        )
        with patch("api.study_runner.process_job") as run_job:
            res = process_chapter(client, COURSE, chapter, 1.0, _cfg())

        self.assertEqual(res, ChapterResult.SUCCESS)
        run_job.assert_not_called()

    def test_unfinished_chapter_still_runs_no_job_workid_card(self):
        chapter = _point(has_finished=False, jobCount=1)
        jobs = [{"type": "workid", "jobid": "unsubmitted-no-job", "_no_job": True}]
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=(jobs, {})),
        )
        with patch("api.study_runner.process_job", return_value=StudyResult.SUCCESS) as run_job:
            res = process_chapter(client, COURSE, chapter, 1.0, _cfg())

        self.assertEqual(res, ChapterResult.SUCCESS)
        run_job.assert_called_once()


class LockedHoldCascadeAndWorkIsolationTests(unittest.TestCase):
    def test_not_open_chapter_holds_until_earlier_chapter_completes(self):
        ch1 = _point(1)
        ch2 = _point(2)
        ch1_done = threading.Event()
        ch2_tried_early = threading.Event()
        ch2_calls = 0
        lock = threading.Lock()

        def fake_chapter(_cx, _course, pt, *_args, **_kwargs):
            nonlocal ch2_calls
            if pt["id"] == "1":
                ch2_tried_early.wait(timeout=3.0)
                ch1_done.set()
                return ChapterResult.SUCCESS
            with lock:
                ch2_calls += 1
            if not ch1_done.is_set():
                ch2_tried_early.set()
                return ChapterResult.NOT_OPEN
            return ChapterResult.SUCCESS

        tasks = [ChapterTask(0, ch1), ChapterTask(1, ch2)]
        processor = JobProcessor(Mock(session_manager=None), COURSE, tasks, _cfg(jobs=2))
        with patch("api.study_runner.process_chapter", side_effect=fake_chapter):
            result = processor.run()

        self.assertTrue(result.success)
        self.assertEqual(ch2_calls, 2)
        self.assertEqual(tasks[1].tries, 0, "held NOT_OPEN chapter must not burn retry count")

    def test_blocking_not_open_chapter_cascade_skips_held_dependent_chapters(self):
        ch1 = _point(1)
        ch2 = _point(2)
        ch3 = _point(3)
        held_seen = threading.Event()
        calls = {"1": 0, "2": 0, "3": 0}
        lock = threading.Lock()

        def fake_chapter(_cx, _course, pt, *_args, **_kwargs):
            with lock:
                calls[pt["id"]] += 1
            if pt["id"] == "1":
                held_seen.wait(timeout=3.0)
                return ChapterResult.NOT_OPEN
            if calls["2"] >= 1 and calls["3"] >= 1:
                held_seen.set()
            return ChapterResult.NOT_OPEN

        tasks = [ChapterTask(0, ch1), ChapterTask(1, ch2), ChapterTask(2, ch3)]
        processor = JobProcessor(
            Mock(session_manager=None),
            COURSE,
            tasks,
            _cfg(jobs=3, notopen_action="continue"),
        )
        with patch("api.study_runner.process_chapter", side_effect=fake_chapter):
            result = processor.run()

        self.assertEqual(calls["1"], 1)
        self.assertEqual(calls["2"], 1, "dependent ch2 must be cascade-skipped without retrying")
        self.assertEqual(calls["3"], 1, "dependent ch3 must be cascade-skipped without retrying")
        self.assertEqual(len(result.skipped), 3)
        self.assertEqual(result.failed, [])
        self.assertEqual({t.point["id"] for t in processor.blocked_tasks}, {"2", "3"})

    def test_serial_mode_cascade_drops_locked_chapters_when_prerequisite_is_not_open(self):
        ch1 = _point(1, need_unlock=False)
        ch2 = _point(2, need_unlock=True)
        ch3 = _point(3, need_unlock=True)
        tasks = [ChapterTask(0, ch1), ChapterTask(1, ch2), ChapterTask(2, ch3)]
        client = Mock(session_manager=None)
        processor = JobProcessor(client, COURSE, tasks, _cfg(jobs=2, notopen_action="continue"))

        with patch("api.study_runner.process_chapter", return_value=ChapterResult.NOT_OPEN) as run:
            result = processor.run()

        self.assertEqual(run.call_count, 1)
        client.get_course_point.assert_not_called()
        self.assertEqual(len(result.skipped), 3)
        self.assertEqual({t.point["id"] for t in processor.blocked_tasks}, {"2", "3"})

    def test_same_work_failure_normalization_rules(self):
        self.assertTrue(
            JobProcessor.same_work_failure(
                {
                    "_attempts": [
                        ["workid|w1|fetch:HTTP 403「无权限访问」"],
                        ["workid|w1|fetch:HTTP 502"],
                        [f"workid|w1|fetch:{CAPTCHA_PAGE_REASON}"],
                        ["workid|w1|fetch:HTTP 403"],
                        ["workid|w1|fetch:HTTP 500"],
                    ]
                },
                threshold=5,
            )
        )
        self.assertTrue(
            JobProcessor.same_work_failure(
                {
                    "_attempts": [
                        [f"workid|w1|submit:{CAPTCHA_PAGE_REASON}"],
                        ["workid|w1|submit:not-json"],
                        ["workid|w1|submit:not-json"],
                    ]
                },
                threshold=3,
            )
        )
        # Different workid or different non-equivalent reason must not match
        self.assertFalse(
            JobProcessor.same_work_failure(
                {
                    "_attempts": [
                        ["workid|w1|submit:甲"],
                        ["workid|w1|submit:甲"],
                        ["workid|w1|submit:乙"],
                    ]
                },
                threshold=3,
            )
        )
        # Mixed video/exception failure must not match
        self.assertFalse(
            JobProcessor.same_work_failure(
                {
                    "_attempts": [
                        ["workid|w1|fetch:HTTP 403"],
                        ["video|v1|"],
                        ["workid|w1|fetch:HTTP 403"],
                    ]
                },
                threshold=3,
            )
        )

    def test_same_work_failure_isolates_chapter_test_without_tripping_circuit_breaker(self):
        ch1 = _point(1, jobCount=1)
        ch2 = _point(2, jobCount=1)

        def get_jobs(_course, pt, cancel_check=None):
            if pt["id"] == "1":
                return ([{"type": "workid", "jobid": "w-stuck", "name": "第一章测验"}], {})
            return ([{"type": "read", "jobid": "r-ok"}], {})

        def run_job(_cx, _course, job, *_args, **_kwargs):
            if job["jobid"] == "w-stuck":
                job["_work_err"] = "fetch:HTTP 403「无权限访问」"
                return StudyResult.ERROR
            return StudyResult.SUCCESS

        client = SimpleNamespace(
            session_manager=None,
            rate_limiter=Mock(),
            get_job_list=Mock(side_effect=get_jobs),
        )
        tasks = [ChapterTask(0, ch1), ChapterTask(1, ch2)]
        processor = JobProcessor(client, COURSE, tasks, _cfg(jobs=2))
        processor.max_tries = 3

        with patch("api.study_runner.process_job", side_effect=run_job):
            result = processor.run()

        self.assertFalse(processor.network_circuit_open)
        self.assertEqual(len(processor.manual_review_tasks), 1)
        self.assertEqual(processor.manual_review_tasks[0].point["id"], "1")
        self.assertTrue(ch1.get("_manual_review"))
        self.assertIn("403", ch1.get("_manual_review_reason", ""))
        self.assertEqual(tasks[0].result, ChapterResult.SKIPPED)
        self.assertEqual(tasks[1].result, ChapterResult.SUCCESS)
        self.assertEqual(result.completed, [tasks[1]])
        self.assertEqual(result.failed, [])

    def test_completion_summary_formatting_and_process_course_logging(self):
        c1 = {"courseId": "1", "clazzId": "A", "title": "高等数学"}
        c2 = {"courseId": "2", "clazzId": "B", "title": "高等数学"}
        r1 = CourseResult(
            (
                ChapterTask(0, _point(1), ChapterResult.SUCCESS),
                ChapterTask(1, _point(2), ChapterResult.EMPTY),
                ChapterTask(2, _point(3), ChapterResult.ERROR),
            )
        )
        r2 = CourseResult((ChapterTask(0, _point(1), ChapterResult.SUCCESS),))

        self.assertEqual(course_completion_stats(c1, r1), ("高等数学", 2, 3, 66))
        summary = format_completion_summary([(c1, r1), (c2, r2)])
        self.assertEqual(
            summary,
            "完成情况：高等数学（班级 A） 2/3 章（66%）、高等数学（班级 B） 1/1 章（100%）（共 75%）",
        )
        self.assertEqual(format_completion_summary([]), "")

        client = Mock(session_manager=None)
        with patch("api.study_runner.process_chapter", return_value=ChapterResult.SUCCESS), \
             patch("api.study_runner.verify_course", return_value={"status": "confirmed"}), \
             patch.object(study_runner.logger, "info") as log_info:
            process_course(client, COURSE, _cfg(), point_list={"points": [_point(1), _point(2)]})
        self.assertTrue(
            any("课程完成情况" in str(call.args[0]) and 100 in call.args for call in log_info.call_args_list)
        )


class StrictCourseFilterAndMainConfigTests(unittest.TestCase):
    def test_filter_courses_never_falls_back_to_all_when_zero_match(self):
        courses = [COURSE]
        for interactive in (False, True):
            with self.subTest(interactive=interactive), patch("builtins.input", side_effect=AssertionError("no prompt")):
                with self.assertRaises(InputFormatError):
                    filter_courses(courses, ["9999"], interactive=interactive)
                with self.assertRaises(InputFormatError):
                    filter_courses([], ["1001"], interactive=interactive)

    def test_interactive_filter_fails_fast_when_account_has_no_courses(self):
        with patch("builtins.input", side_effect=AssertionError("must not prompt on empty account")):
            with self.assertRaises(InputFormatError):
                filter_courses([], None, interactive=True)

    def test_main_parses_parallel_media_from_ini_and_cli(self):
        with tempfile.NamedTemporaryFile("w", suffix=".ini", delete=False, encoding="utf-8") as f:
            f.write("[common]\nparallel_media = true\njobs = 3\n")
            path = f.name
        self.addCleanup(lambda: Path(path).unlink(missing_ok=True))

        common, _, _ = main.load_config_from_file(path)
        self.assertTrue(common["parallel_media"])

        with patch("sys.argv", ["main.py", "-u", "u", "-p", "p", "--parallel-media"]):
            args = main.parse_args()
        common_cli, _, _ = main.build_config_from_args(args)
        self.assertTrue(common_cli["parallel_media"])

        with patch("sys.argv", ["main.py", "-u", "u", "-p", "p"]):
            args_default = main.parse_args()
        common_default, _, _ = main.build_config_from_args(args_default)
        self.assertFalse(common_default["parallel_media"])


class CookieAndSessionResilienceTests(unittest.TestCase):
    def test_validate_cookie_session_distinguishes_network_and_tls_from_expired(self):
        session = requests.Session()
        self.addCleanup(session.close)
        session.cookies.set("_uid", "12345", domain=".chaoxing.com", path="/")

        with patch.object(session, "post", side_effect=requests.exceptions.SSLError("certificate verify failed")):
            res = validate_cookie_session(session)
        self.assertEqual(res.status, CookieValidationStatus.TLS_ERROR)
        self.assertTrue(res.transient)
        self.assertFalse(res.expired)
        self.assertEqual(res.error, SSL_LOGIN_HINT)
        self.assertNotIn("cookies 已失效", res.error)

        with patch.object(session, "post", side_effect=requests.exceptions.ConnectionError("network unreachable")):
            res = validate_cookie_session(session)
        self.assertEqual(res.status, CookieValidationStatus.NETWORK_ERROR)
        self.assertTrue(res.transient)
        self.assertFalse(res.expired)
        self.assertNotIn("cookies 已失效", res.error)

        with patch.object(session, "post", return_value=Mock(status_code=503, url="https://mooc2-ans.chaoxing.com/", text="")):
            res = validate_cookie_session(session)
        self.assertEqual(res.status, CookieValidationStatus.HTTP_ERROR)
        self.assertTrue(res.transient)
        self.assertFalse(res.expired)

        with patch.object(
            session,
            "post",
            return_value=Mock(status_code=200, url="https://passport2.chaoxing.com/fanyalogin", text="<form/>"),
        ):
            res = validate_cookie_session(session)
        self.assertEqual(res.status, CookieValidationStatus.EXPIRED)
        self.assertTrue(res.expired)
        self.assertFalse(res.transient)

        with patch.object(
            session,
            "post",
            return_value=Mock(status_code=200, url="https://mooc2-ans.chaoxing.com/mooc2-ans/visit/courselistdata", text="<div/>"),
        ):
            res = validate_cookie_session(session)
        self.assertEqual(res.status, CookieValidationStatus.VALID)
        self.assertTrue(res.ok)
        self.assertEqual(res.response_text, "<div/>")

        empty_session = requests.Session()
        self.addCleanup(empty_session.close)
        res = validate_cookie_session(empty_session)
        self.assertEqual(res.status, CookieValidationStatus.EXPIRED)
        self.assertTrue(res.expired)

    def test_reset_connections_drops_pooled_sessions_and_preserves_session_cookies_without_expiry(self):
        manager = SessionManager("alice")
        self.addCleanup(manager.close)

        session_cookie = Cookie(
            version=0,
            name="JSESSIONID",
            value="no-expiry-session-cookie",
            port=None,
            port_specified=False,
            domain=".chaoxing.com",
            domain_specified=True,
            domain_initial_dot=True,
            path="/",
            path_specified=True,
            secure=True,
            expires=None,
            discard=True,
            comment=None,
            comment_url=None,
            rest={"HttpOnly": None},
            rfc2109=False,
        )
        jar = requests.cookies.RequestsCookieJar()
        jar.set_cookie(session_cookie)
        jar.set("_uid", "alice-uid", domain=".chaoxing.com", path="/")
        manager.set_cookies(jar)

        old_session = manager.get_session()
        # Simulate a freshly rotated in-memory session cookie received during an active request.
        old_session.cookies.set("vc3", "rotated-session-tok", domain=".chaoxing.com", path="/")

        with patch.object(old_session, "close", wraps=old_session.close) as close_spy:
            with manager.context():
                dropped = reset_current_connections()
        self.assertEqual(dropped, 1)
        close_spy.assert_called_once()

        fresh_session = manager.get_session()
        self.assertIsNot(fresh_session, old_session)
        self.assertEqual(fresh_session.cookies.get("_uid"), "alice-uid")
        self.assertEqual(fresh_session.cookies.get("JSESSIONID"), "no-expiry-session-cookie")
        self.assertEqual(fresh_session.cookies.get("vc3"), "rotated-session-tok")
        preserved_jsess = next(c for c in fresh_session.cookies if c.name == "JSESSIONID")
        self.assertIsNone(preserved_jsess.expires)
        self.assertTrue(preserved_jsess.discard)
        self.assertTrue(preserved_jsess.secure)


class PrivacyAndDiagnosticsTests(unittest.TestCase):
    def setUp(self):
        self._p1 = patch.object(privacy, "_secrets", OrderedDict())
        self._p2 = patch.object(privacy, "_account_secrets", OrderedDict())
        self._p1.start()
        self._p2.start()
        self.addCleanup(self._p1.stop)
        self.addCleanup(self._p2.stop)

    def test_secret_registry_skips_short_and_placeholder_values_and_redacts_longest_first(self):
        for ignored in ("abc", "  a  ", "xxx", "xxxxxx", "None", "null", "true", "FALSE", True, False):
            privacy.register_secret(ignored)
        self.assertEqual(privacy.redact("abc xxx xxxxxx None null true FALSE"), "abc xxx xxxxxx None null true FALSE")

        privacy.register_secret("token-short")
        privacy.register_secret("token-short-extended")
        out = privacy.redact("seen token-short-extended and token-short")
        self.assertEqual(out, "seen [redacted] and [redacted]")

        privacy.register_config(
            {
                "siliconflow_key": "sf-secret-111, sf-secret-222",
                "go_authorization": "go-auth-secret-333",
                "http_proxy": "http://user:proxypass@127.0.0.1:7890",
                "backup_providers": json.dumps([{"key": "backup-secret-444", "model": "m"}]),
            }
        )
        for secret in ("sf-secret-111", "sf-secret-222", "go-auth-secret-333", "proxypass", "backup-secret-444"):
            self.assertNotIn(secret, privacy.redact(f"err={secret}"))

    def test_build_diagnostic_report_and_flask_endpoint_are_sanitized(self):
        privacy.register_secret("super-secret-api-key-999")
        privacy.register_account_secret("my-secret-password-888")

        with tempfile.TemporaryDirectory() as tmp:
            log_dir = Path(tmp)
            old_log = log_dir / "chaoxing.old.log"
            old_log.write_text("2026-12-01 08:00:00.000 | ERROR    | old - 旧日志错误\n", encoding="utf-8")
            os.utime(old_log, (1_700_000_000, 1_700_000_000))

            new_log = log_dir / "chaoxing.log"
            lines = ["2026-12-28 09:00:00.000 | INFO     | run - 普通信息不收录\n"]
            for i in range(45):
                lines.append(
                    f"2026-12-28 09:01:{i % 60:02d}.123 | ERROR    | runner - 故障#{i} super-secret-api-key-999\n"
                )
            lines.append(
                "2026-12-28 09:02:00.000 | WARNING  | auth - 密码校验失败 my-secret-password-888\n"
            )
            new_log.write_text("".join(lines), encoding="utf-8")

            sample_cfg = {
                "settings": {
                    "speed": 1.5,
                    "jobs": 4,
                    "parallel_media": False,
                    "username": "13800138000",
                    "password": "my-secret-password-888",
                    "tiku_config": {
                        "provider": "AI",
                        "key": "super-secret-api-key-999",
                        "submit_mode": "auto",
                        "cover_rate": 0.8,
                    },
                    "notification_config": {
                        "provider": "Bark",
                        "url": "https://api.day.app/secret-push-token",
                    },
                }
            }
            report = privacy.build_diagnostic_report(
                data_dir=log_dir,
                config=sample_cfg,
                description="  视频进度异常 super-secret-api-key-999\n补充说明 ",
                include_logs=True,
            )
            self.assertEqual(len(report["recent_problems"]), 40)
            md = report["markdown"]
            self.assertIn("故障#44", md)
            self.assertIn("密码校验失败", md)
            self.assertNotIn("故障#0", md)
            self.assertNotIn("旧日志错误", md)
            self.assertNotIn("普通信息不收录", md)
            for secret in (
                "super-secret-api-key-999",
                "my-secret-password-888",
                "13800138000",
                "secret-push-token",
            ):
                self.assertNotIn(secret, md)

            # Verify read-only Flask endpoint `/api/diagnostics/report`
            flask_app = app_module.create_app(tauri_mode=True)
            client = flask_app.test_client()
            with patch.object(app_module, "DATA_DIR", str(log_dir)), \
                 patch.object(app_module, "load_web_config", return_value=sample_cfg):
                resp = client.get("/api/diagnostics/report?include_logs=true&description=test")
                self.assertEqual(resp.status_code, 200)
                body = resp.get_json()
                self.assertTrue(body["status"])
                self.assertEqual(len(body["data"]["recent_problems"]), 40)
                self.assertNotIn("super-secret-api-key-999", body["data"]["markdown"])

                resp_no_logs = client.get("/api/diagnostics/report?include_logs=false")
                self.assertEqual(resp_no_logs.status_code, 200)
                self.assertEqual(resp_no_logs.get_json()["data"]["recent_problems"], [])

    def test_app_login_reports_tls_error_as_502_not_expired_cookies(self):
        flask_app = app_module.create_app(tauri_mode=True)
        client = flask_app.test_client()
        fake_cx = Mock()
        fake_cx.login.side_effect = requests.exceptions.SSLError("certificate verify failed")
        fake_cm = Mock()
        fake_cm.__enter__ = Mock(return_value=fake_cx)
        fake_cm.__exit__ = Mock(return_value=False)
        with patch.object(app_module, "_login_client", return_value=fake_cm):
            resp = client.post("/api/login", json={"username": "alice", "password": "", "use_cookies": True})
        self.assertEqual(resp.status_code, 502)
        data = resp.get_json()
        self.assertFalse(data["status"])
        self.assertTrue(data.get("transient"))
        self.assertIn("SSL/TLS", data["msg"])
        self.assertNotIn("cookies 已失效", data["msg"])


if __name__ == "__main__":
    unittest.main()
