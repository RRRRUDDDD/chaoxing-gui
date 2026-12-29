"""End-to-end Chaoxing protocol scenario tests over real local HTTP (127.0.0.1:0).

Covers all 4 Task 2.1 scenario groups without stubbing out HTTP transport:
1. Video full lifecycle (ananas/status, multimedia/log/a isdrag=3/0/4 + enc, read-only
   knowledge/cards end confirmation, 403 token-expired refresh, and dt > 45s suspend guard).
2. Chapter quiz lifecycle (real obfuscated TTF/cmap font decoding, multi-blank completion
   submission, anti-spider captcha backoff, same-reason failure isolation across jobs, and
   hidden-answer marking_dui/marking_cuo icon-only auto-redo).
3. Locked / checkpoint chapters (concurrent hold & unlock release, serial need_unlock
   refresh & unlock with verify_course, and cascade skip when prerequisite cannot open).
4. Network/session resilience (abrupt TCP socket reset + 5xx -> SessionManager.reset_connections
   preserving expires=None session cookies over fresh connections).

Compatible with both ``pytest`` and ``python -m unittest``.
"""
from __future__ import annotations

import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests

import api.base as api_base
import api.cxsecret_font as cxfont
from api.base import VIDEO_END_CONFIRM_WAITS, StudyResult
from api.cookies import CookieValidationStatus, validate_cookie_session
from api.exceptions import CaptchaNotPassed
from api.session import reset_current_connections
from api.study_runner import (
    ChapterResult,
    ChapterTask,
    JobProcessor,
    process_course,
)
from tests.common.chaoxing_mock import (
    ChaoxingMockServer,
    MockChapter,
    MockCourse,
    MockVideo,
    MockWork,
    build_obfuscated_font_ttf,
    compute_video_enc,
)


class _FakeTiku:
    """Minimal deterministic Tiku implementation for real HTTP quiz scenarios."""

    DISABLE = False
    SUPPORTS_BATCH_QUERY = False
    SUBMIT_MODE = "auto"
    COVER_RATE = 0.8
    AUTO_RETRY_ON_FAIL = False
    MAX_RETRY_ATTEMPTS = 1
    true_list = ("正确", "对", "true", "√")
    false_list = ("错误", "错", "false", "×")

    def __init__(self, resolver):
        self._resolver = resolver
        self.queries: list[dict] = []

    def get_submit_params(self) -> str:
        return "" if self.SUBMIT_MODE == "auto" else "1"

    def query(self, q_info: dict):
        self.queries.append(dict(q_info))
        return self._resolver(q_info)

    def _query(self, q_info: dict):
        return self.query(q_info)

    def close(self) -> None:
        return None


class _StubFontHashDAO:
    def __init__(self, hash_to_uni: dict[str, str]) -> None:
        self.hash_map = dict(hash_to_uni)

    def find_char(self, font_hash: str):
        return self.hash_map.get(font_hash)


def _fast_cfg(**extra) -> dict:
    return {
        "jobs": 2,
        "speed": 1.0,
        "retry_interval": 0.0,
        "notopen_action": "retry",
        **extra,
    }


def _step_clock(values: list[float], fallback_step: float = 10.0):
    """Return a deterministic time.time() stub that advances by fallback_step once exhausted."""
    idx = {"i": 0}
    last = {"v": values[-1] if values else 1000.0}

    def _now() -> float:
        i = idx["i"]
        idx["i"] = i + 1
        if i < len(values):
            last["v"] = values[i]
            return values[i]
        last["v"] += fallback_step
        return last["v"]

    return _now


def _fake_time_module(values: list[float], fallback_step: float = 10.0):
    """Return a module-scoped ``time`` proxy for ``api.base`` without touching global ``time.time``."""
    clock_now = _step_clock(values, fallback_step=fallback_step)
    return SimpleNamespace(time=clock_now, sleep=time.sleep, monotonic=time.monotonic)


class VideoScenariosE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        self.mock = ChaoxingMockServer(expected_uid="10086", expected_fid="1024")
        self.mock.start()
        self.addCleanup(self.mock.stop)

    def test_video_full_flow_enc_isdrag_and_readonly_card_confirmation(self) -> None:
        video = MockVideo(
            objectid="obj-vid-1",
            jobid="job-vid-1",
            name="第一章视频",
            duration=60,
            dtoken="dtoken-alpha",
            report_time_interval=30,
            play_time_ms=0,
            rt="0.9",
            confirm_after_card_reads=2,
        )
        chapter = MockChapter(chapter_id="101", title="第一章", videos=[video])
        course = self.mock.register_course(
            MockCourse(course_id="2001", clazz_id="3001", cpi="4001", title="视频协议课", chapters=[chapter])
        )

        # Deterministic clock: start=1000, +30s (mid report isdrag=3), +30s (end report isdrag=4).
        fake_time = _fake_time_module([1000.0, 1030.0, 1060.0])
        waits: list[float] = []

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)

            # 1. Fetch real job list via GET /mooc-ans/knowledge/cards
            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "101", "title": "第一章"})
            self.assertEqual(len(jobs), 1)
            self.assertEqual(job_info["reportTimeInterval"], 30)
            job = jobs[0]

            # 2. Verify direct isdrag=0 heartbeat over real HTTP alongside enc verification
            session = client.session_manager.get_session()
            status_resp = session.get(
                f"https://mooc1.chaoxing.com/ananas/status/{video.objectid}?k=1024&flag=normal"
            )
            self.assertEqual(status_resp.status_code, 200)
            self.assertEqual(status_resp.json()["dtoken"], "dtoken-alpha")
            passed_zero, code_zero = client.video_progress_log(
                session,
                course.as_dict(),
                job,
                job_info,
                "dtoken-alpha",
                60,
                15,
                _isdrag=0,
            )
            self.assertEqual((passed_zero, code_zero), (False, 200))

            # 3. Full study_video loop: ananas/status -> isdrag=3 -> isdrag=3 -> isdrag=4 ->
            #    read-only knowledge/cards polling (2 polls before isPassed flips True)
            with patch.object(client, "_get_video_wait_time", return_value=30), \
                 patch.object(api_base, "get_timestamp", return_value="1700000000000"), \
                 patch.object(api_base, "time", fake_time), \
                 patch("api.base._wait_for_cancel", side_effect=lambda s, _cc: (waits.append(s) or False)), \
                 patch("api.base._open_progress", return_value=Mock()):
                result = client.study_video(course.as_dict(), job, job_info, _speed=1.0)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertTrue(video.passed)
        # Observed isdrag sequence across direct heartbeat + full study_video run covers 0, 3, and 4
        self.assertEqual([entry["isdrag"] for entry in video.logs], ["0", "3", "3", "4"])
        self.assertEqual([entry["playingTime"] for entry in video.logs], [15, 0, 30, 60])
        for entry in video.logs:
            expected = compute_video_enc(
                "3001", "job-vid-1", "obj-vid-1", entry["playingTime"], 60, "10086"
            )
            self.assertEqual(entry["enc"], expected)
        # Only ONE isdrag=4 was sent because the 2nd read-only knowledge/cards poll confirmed completion
        self.assertEqual(sum(1 for e in video.logs if e["isdrag"] == "4"), 1)
        self.assertIn(VIDEO_END_CONFIRM_WAITS[0], waits)
        self.assertIn(VIDEO_END_CONFIRM_WAITS[1], waits)
        self.assertNotIn(VIDEO_END_CONFIRM_WAITS[2], waits)
        # Initial get_job_list (1) + 2 read-only card confirmation polls = 3 total cards requests
        self.assertEqual(len(self.mock.requests_for("/mooc-ans/knowledge/cards")), 3)

    def test_video_403_token_expired_triggers_status_refresh_and_reconnect(self) -> None:
        video = MockVideo(
            objectid="obj-vid-403",
            jobid="job-vid-403",
            name="令牌过期重连视频",
            duration=60,
            dtoken="dtoken-stale",
            status_sequence=[
                {"dtoken": "dtoken-stale", "duration": 60, "reportTimeInterval": 30},
                {"dtoken": "dtoken-fresh", "duration": 90, "reportTimeInterval": 30, "playTime": 30000},
            ],
            forbidden_on_logs=1,
        )
        chapter = MockChapter(chapter_id="102", title="第二章", videos=[video])
        course = self.mock.register_course(
            MockCourse(course_id="2002", clazz_id="3002", cpi="4002", title="403重连课", chapters=[chapter])
        )

        # Initial last_iter=2000.0 -> 403 refresh resets last_iter=2001.0 (playTime=30s, duration=90s)
        # -> +30s (60s mid report) -> +30s (90s finish isdrag=4).
        fake_time = _fake_time_module([2000.0, 2001.0, 2031.0, 2061.0])

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)

            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "102", "title": "第二章"})
            with patch.object(client, "_get_video_wait_time", return_value=30), \
                 patch.object(api_base, "get_timestamp", return_value="1700000000000"), \
                 patch.object(api_base, "time", fake_time), \
                 patch("api.base._wait_for_cancel", return_value=False), \
                 patch("api.base._open_progress", return_value=Mock()):
                result = client.study_video(course.as_dict(), jobs[0], job_info, _speed=1.0)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertTrue(video.passed)
        status_reqs = self.mock.requests_for("/ananas/status/obj-vid-403")
        self.assertEqual(len(status_reqs), 2, "403 must trigger a fresh ananas/status fetch")

        log_reqs = self.mock.requests_for("/mooc-ans/multimedia/log/a/")
        self.assertEqual(log_reqs[0].status, 403)
        self.assertTrue(log_reqs[0].path.endswith("/dtoken-stale"))
        self.assertTrue(all(r.status == 200 and r.path.endswith("/dtoken-fresh") for r in log_reqs[1:]))
        # Refreshed duration=90 and playTime=30 fed into subsequent valid enc calculations
        self.assertEqual([e["playingTime"] for e in video.logs], [30, 60, 90])
        self.assertTrue(all(e["duration"] == 90 and e["dtoken"] == "dtoken-fresh" for e in video.logs))

    def test_video_clock_suspend_gap_over_45s_does_not_jump_playing_time(self) -> None:
        video = MockVideo(
            objectid="obj-vid-sleep",
            jobid="job-vid-sleep",
            name="休眠防跳变视频",
            duration=60,
            dtoken="dtoken-sleep",
            play_time_ms=10000,
        )
        chapter = MockChapter(chapter_id="103", title="第三章", videos=[video])
        course = self.mock.register_course(
            MockCourse(course_id="2003", clazz_id="3003", cpi="4003", title="防跳变课", chapters=[chapter])
        )

        # Initial last_iter=3000.0 -> host sleeps 180s (>45s, ignored -> stays 10s) ->
        # +15s (25s) -> +30s (55s, mid log) -> +10s (60s, finish isdrag=4).
        fake_time = _fake_time_module([3000.0, 3180.0, 3195.0, 3225.0, 3235.0])
        observed_progress: list[tuple[float, float]] = []

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)

            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "103", "title": "第三章"})
            with patch.object(client, "_get_video_wait_time", return_value=30), \
                 patch.object(api_base, "get_timestamp", return_value="1700000000000"), \
                 patch.object(api_base, "time", fake_time), \
                 patch("api.base._wait_for_cancel", return_value=False), \
                 patch("api.base._open_progress", return_value=Mock()):
                result = client.study_video(
                    course.as_dict(),
                    jobs[0],
                    job_info,
                    _speed=1.0,
                    progress_callback=lambda _c, _j, cur, total: observed_progress.append((cur, total)),
                )

        self.assertEqual(result, StudyResult.SUCCESS)
        # Initial=10.0, after 180s sleep MUST remain 10.0, then advance cleanly to 25 -> 55 -> 60
        self.assertEqual(observed_progress, [(10.0, 60.0), (10.0, 60.0), (25.0, 60.0), (55.0, 60.0), (60.0, 60.0)])
        self.assertEqual([(e["playingTime"], e["isdrag"]) for e in video.logs], [(10, "3"), (55, "3"), (60, "4")])


class ChapterQuizScenariosE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        self.mock = ChaoxingMockServer(expected_uid="10086", expected_fid="1024")
        self.mock.start()
        self.addCleanup(self.mock.stop)

    def test_obfuscated_font_decoding_and_multi_blank_completion_submission(self) -> None:
        # Build a real post-format-3 TTF mapping obfuscated CJK codepoints to plaintext,
        # including Kangxi radical U+2F08 ('⼈') which cxsecret_font normalizes to '人'.
        font_b64, hash_to_uni = build_obfuscated_font_ttf(
            {
                "一": "计",
                "丁": "算",
                "丂": "机",
                "七": "\u2f08",  # ⼈ -> 人
            },
            post_format_3=True,
        )
        work = MockWork(
            work_id="5101",
            jobid="work-5101",
            name="字体混淆与多空填空测验",
            font_b64=font_b64,
            questions=[
                {
                    "id": "9101",
                    "type": "single",
                    "title": "现代一丁丂科学属于哪类学科？",
                    "options": ["A. 一丁丂与七工智能", "B. 古典文学"],
                    "obfuscated": True,
                },
                {
                    "id": "9102",
                    "type": "completion",
                    "title": "请依次填写两个带千分位的数值：___ 与 ___",
                    "blank_count": 2,
                },
            ],
            answer_key={
                "9101": "A",
                "9102": ["1,000", "2,000"],
            },
        )
        chapter = MockChapter(chapter_id="201", title="测验第一章", works=[work])
        course = self.mock.register_course(
            MockCourse(course_id="2101", clazz_id="3101", cpi="4101", title="测验协议课", chapters=[chapter])
        )

        def answer_resolver(q: dict):
            if "现代计算机科学" in q["title"] and "计算机与人工智能" in q["options"]:
                return "计算机与人工智能"
            if q["type"] == "completion":
                return "1,000；2,000"
            return None

        tiku = _FakeTiku(answer_resolver)

        with self.mock.route_sessions(), \
             patch.object(cxfont, "font_hash_dao", return_value=_StubFontHashDAO(hash_to_uni)), \
             patch("api.base._wait_for_cancel", return_value=False):
            client = self.mock.make_chaoxing(tiku=tiku)
            self.addCleanup(client.close)

            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "201", "title": "测验第一章"})
            self.assertEqual(len(jobs), 1)
            result = client.study_work(course.as_dict(), jobs[0], job_info)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertTrue(work.passed)
        # Verify real 302 redirect from /mooc-ans/api/work -> /mooc-ans/workHandle/handle
        api_work_reqs = self.mock.requests_for("/mooc-ans/api/work")
        handle_reqs = self.mock.requests_for("/mooc-ans/workHandle/handle")
        self.assertEqual(len(api_work_reqs), 1)
        self.assertEqual(api_work_reqs[0].status, 302)
        self.assertEqual(len(handle_reqs), 1)
        self.assertEqual(handle_reqs[0].status, 200)

        # Verify Tiku received decoded Chinese text (including Kangxi radical '⼈' -> '人')
        self.assertEqual(tiku.queries[0]["title"], "1. 现代计算机科学属于哪类学科？")
        self.assertIn("A. 计算机与人工智能", tiku.queries[0]["options"])

        # Verify real HTTP POST form submission to /mooc-ans/work/addStudentWorkNew
        self.assertEqual(len(work.submissions), 1)
        submitted = work.submissions[0]
        self.assertEqual(submitted["pyFlag"], "")
        self.assertEqual(submitted["answer9101"], "A")
        self.assertEqual(submitted["answerEditor91021"], "1,000")
        self.assertEqual(submitted["answerEditor91022"], "2,000")
        self.assertEqual(submitted["tiankongsize9102"], "2")
        self.assertEqual(jobs[0]["work_result"]["score"], 100.0)
        self.assertTrue(jobs[0]["work_result"]["passed"])

    def test_antispider_captcha_page_triggers_backoff_and_recovers(self) -> None:
        work = MockWork(
            work_id="5102",
            jobid="work-5102",
            name="验证码退避测验",
            questions=[
                {
                    "id": "9201",
                    "type": "single",
                    "title": "TCP 工作在哪一层？",
                    "options": ["A. 传输层", "B. 物理层"],
                }
            ],
            answer_key={"9201": "A"},
        )
        chapter = MockChapter(chapter_id="202", title="验证码章节", works=[work])
        course = self.mock.register_course(
            MockCourse(course_id="2102", clazz_id="3102", cpi="4102", title="反爬退避课", chapters=[chapter])
        )
        # First handle hit returns a non-HTML anti-spider verification response containing
        # /processVerifyPng.ac & /html/processVerify.ac so _fetch_work_page exercises its
        # escalating backoff before succeeding on retry #2.
        self.mock.inject_faults("/mooc-ans/workHandle/handle", ["captcha_url_only"])

        tiku = _FakeTiku(lambda _q: "A")
        waits: list[float] = []

        with self.mock.route_sessions(), \
             patch("api.base._wait_for_cancel", side_effect=lambda s, _cc: (waits.append(s) or False)):
            client = self.mock.make_chaoxing(tiku=tiku)
            self.addCleanup(client.close)

            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "202", "title": "验证码章节"})
            result = client.study_work(course.as_dict(), jobs[0], job_info)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertTrue(work.passed)
        self.assertIn(3.0, waits, "anti-spider captcha page must trigger >=3.0s backoff")
        self.assertEqual(len(self.mock.requests_for("/mooc-ans/workHandle/handle")), 2)

        # Also verify standard HTML /processVerifyPng.ac + /html/processVerify.ac triggers
        # CaptchaNotPassed when CAPTCHA_PROTOCOL_VERIFIED is False.
        self.mock.inject_faults("/mooc-ans/workHandle/handle", ["captcha"])
        with self.mock.route_sessions():
            client2 = self.mock.make_chaoxing(tiku=tiku)
            self.addCleanup(client2.close)
            with self.assertRaises(CaptchaNotPassed):
                client2._fetch_work_page(
                    client2.session_manager.get_session(),
                    "https://mooc1.chaoxing.com/mooc-ans/workHandle/handle",
                    {"workId": "5102"},
                    None,
                )

    def test_same_reason_work_failure_isolation_across_jobs_and_chapters(self) -> None:
        stuck_work = MockWork(
            work_id="5103",
            jobid="work-5103",
            name="持续验证码拦截测验",
            always_captcha=True,
        )
        ch1 = MockChapter(chapter_id="203", title="卡死测验章", works=[stuck_work])
        ch2 = MockChapter(
            chapter_id="204",
            title="正常文档章",
            documents=[{"jobid": "doc-204", "title": "正常文档"}],
        )
        course = self.mock.register_course(
            MockCourse(course_id="2103", clazz_id="3103", cpi="4103", title="同原因隔离课", chapters=[ch1, ch2])
        )
        tiku = _FakeTiku(lambda _q: "A")

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing(tiku=tiku)
            self.addCleanup(client.close)

            point_list = client.get_course_point(course.course_id, course.clazz_id, course.cpi)
            tasks = [ChapterTask(index=i, point=pt) for i, pt in enumerate(point_list["points"])]
            processor = JobProcessor(client, course.as_dict(), tasks, _fast_cfg(jobs=2))
            processor.max_tries = 3
            result = processor.run()
            settled = processor.settle_manual_reviews()

        self.assertFalse(processor.network_circuit_open)
        self.assertEqual(len(processor.manual_review_tasks), 1)
        self.assertEqual(processor.manual_review_tasks[0].point["id"], "203")
        self.assertTrue(tasks[0].point.get("_manual_review"))
        self.assertIn("验证码", tasks[0].point.get("_manual_review_reason", ""))
        self.assertEqual(tasks[0].result, ChapterResult.SKIPPED)
        self.assertEqual(tasks[1].result, ChapterResult.SUCCESS)
        self.assertEqual(result.completed, [tasks[1]])
        self.assertEqual(result.failed, [])
        self.assertTrue(ch2.documents[0]["passed"])
        # Two-phase settlement re-read cards over real HTTP and escalated to manual_required
        self.assertEqual(len(settled), 1)
        self.assertEqual(settled[0]["status"], "manual_required")
        self.assertEqual(settled[0]["job_id"], "work-5103")

    def test_hidden_answer_icon_only_graded_page_redoes_missed_questions_to_pass(self) -> None:
        work = MockWork(
            work_id="5104",
            jobid="work-5104",
            name="隐藏答案图标批改重做测验",
            questions=[
                {
                    "id": "9401",
                    "type": "single",
                    "title": "HTTP 默认端口是多少？",
                    "options": ["A. 80", "B. 21", "C. 25"],
                },
                {
                    "id": "9402",
                    "type": "single",
                    "title": "HTTPS 默认端口是多少？",
                    "options": ["A. 80", "B. 8080", "C. 443"],
                },
            ],
            answer_key={"9401": "A", "9402": "C"},
            pass_score=60.0,
            hide_correct_answers=True,
            remaining_redos=1,
            uses_retest=True,
        )
        chapter = MockChapter(chapter_id="205", title="隐藏答案重做章", works=[work])
        course = self.mock.register_course(
            MockCourse(course_id="2104", clazz_id="3104", cpi="4104", title="图标重做课", chapters=[chapter])
        )

        # Attempt 1 answers q9401=A (right) and q9402=B (wrong).
        # Retry receives _retry_constraint excluding B (with hidden-answer hint) and picks C!
        def smart_resolver(q: dict):
            if q["id"] == "9401":
                return "A"
            constraint = q.get("_retry_constraint") or {}
            excluded = set(constraint.get("exclude") or ())
            if "B" in excluded:
                return "C"
            return "B"

        tiku = _FakeTiku(smart_resolver)
        tiku.AUTO_RETRY_ON_FAIL = True
        tiku.MAX_RETRY_ATTEMPTS = 2

        with self.mock.route_sessions(), \
             patch("api.base._wait_for_cancel", return_value=False):
            client = self.mock.make_chaoxing(tiku=tiku)
            self.addCleanup(client.close)

            jobs, job_info = client.get_job_list(course.as_dict(), {"id": "205", "title": "隐藏答案重做章"})
            result = client.study_work(course.as_dict(), jobs[0], job_info)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertTrue(work.passed)
        # Verify real /mooc-ans/work/retest + 2 submissions over HTTP
        self.assertEqual(len(self.mock.requests_for("/mooc-ans/work/retest")), 1)
        self.assertEqual(len(work.submissions), 2)
        self.assertEqual((work.submissions[0]["answer9401"], work.submissions[0]["answer9402"]), ("A", "B"))
        self.assertEqual((work.submissions[1]["answer9401"], work.submissions[1]["answer9402"]), ("A", "C"))

        # Verify locked-right q9401 was NOT re-queried on retry, while q9402 got hidden-answer constraint
        q1_queries = [q for q in tiku.queries if q["id"] == "9401"]
        q2_queries = [q for q in tiku.queries if q["id"] == "9402"]
        self.assertEqual(len(q1_queries), 1, "marking_dui question must stay locked without re-querying")
        self.assertEqual(len(q2_queries), 2)
        retry_constraint = q2_queries[1].get("_retry_constraint") or {}
        self.assertIn("B", retry_constraint.get("exclude", []))
        self.assertIn("正确答案未公布", retry_constraint.get("hint", ""))

        # Final work_result confirms 100 score after 1 retry
        final_res = jobs[0]["work_result"]
        self.assertEqual(final_res["score"], 100.0)
        self.assertTrue(final_res["passed"])
        self.assertEqual(final_res["retry_attempt"], 1)


class LockedCheckpointChaptersE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        self.mock = ChaoxingMockServer(expected_uid="10086", expected_fid="1024")
        self.mock.start()
        self.addCleanup(self.mock.stop)

    def test_concurrent_locked_chapter_holds_then_releases_after_prerequisite_completes(self) -> None:
        ch1 = MockChapter(
            chapter_id="301",
            title="前置章节",
            documents=[{"jobid": "doc-301", "title": "前置文档"}],
        )
        # need_unlock_flag=False keeps JobProcessor in concurrent mode; server still returns
        # "章节未开放" on knowledge/cards until ch1 completes!
        ch2 = MockChapter(
            chapter_id="302",
            title="闯关解锁章节",
            documents=[{"jobid": "doc-302", "title": "解锁后文档"}],
            unlocked_by="301",
            need_unlock_flag=False,
        )
        course = self.mock.register_course(
            MockCourse(course_id="2201", clazz_id="3201", cpi="4201", title="并发闯关课", chapters=[ch1, ch2])
        )

        # Ensure ch2 has actually entered processor._held_locked before ch1 finishes,
        # making concurrent hold-and-release 100% deterministic with zero scheduling races.
        ch2_held = threading.Event()

        def gate_ch1_doc(rec):
            if rec.param("jobid") == "doc-301":
                ch2_held.wait(timeout=3.0)
            return None

        self.mock.add_handler("/ananas/job/document", gate_ch1_doc)

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)

            point_list = client.get_course_point(course.course_id, course.clazz_id, course.cpi)
            tasks = [ChapterTask(index=i, point=pt) for i, pt in enumerate(point_list["points"])]
            processor = JobProcessor(client, course.as_dict(), tasks, _fast_cfg(jobs=2))
            self.assertFalse(processor.serial_mode)

            orig_hold = processor._try_hold_not_open

            def _wrapped_hold(task):
                held = orig_hold(task)
                if held and task.point.get("id") == "302":
                    ch2_held.set()
                return held

            with patch.object(processor, "_try_hold_not_open", side_effect=_wrapped_hold):
                result = processor.run()

        self.assertTrue(result.success)
        self.assertEqual([t.result for t in tasks], [ChapterResult.SUCCESS, ChapterResult.SUCCESS])
        self.assertEqual(tasks[1].tries, 0, "held NOT_OPEN chapter must not burn retry count")
        ch2_card_reqs = [r for r in self.mock.requests_for("/mooc-ans/knowledge/cards") if r.param("knowledgeid") == "302"]
        self.assertGreaterEqual(len(ch2_card_reqs), 2)

    def test_serial_need_unlock_chapter_refreshes_and_unlocks_end_to_end(self) -> None:
        ch1 = MockChapter(
            chapter_id="311",
            title="闯关第一章",
            documents=[{"jobid": "doc-311", "title": "文档1"}],
            reads=[{"jobid": "read-311", "id": "r311", "title": "阅读1"}],
        )
        ch2 = MockChapter(
            chapter_id="312",
            title="闯关第二章",
            documents=[{"jobid": "doc-312", "title": "文档2"}],
            unlocked_by="311",
            need_unlock_flag=True,
        )
        course = self.mock.register_course(
            MockCourse(course_id="2202", clazz_id="3202", cpi="4202", title="顺序闯关课", chapters=[ch1, ch2])
        )

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)
            course_result = process_course(client, course.as_dict(), _fast_cfg(jobs=2))

        self.assertTrue(course_result.success)
        self.assertEqual([t.result for t in course_result.tasks], [ChapterResult.SUCCESS, ChapterResult.SUCCESS])
        self.assertTrue(ch1.documents[0]["passed"] and ch1.reads[0]["passed"])
        self.assertTrue(ch2.documents[0]["passed"])
        # verify_course ran over real HTTP against studentcourse + knowledge/cards and confirmed 3/3!
        self.assertIsNotNone(course_result.verification)
        self.assertEqual(course_result.verification["status"], "confirmed")
        self.assertEqual(course_result.verification["progress"], {"done": 3, "total": 3})

    def test_locked_chapters_cascade_skip_when_prerequisite_cannot_finish(self) -> None:
        # Subtest A: serial mode (need_unlock=True on dependent chapters)
        ch1 = MockChapter(chapter_id="321", title="永久未开放章", permanently_not_open=True)
        ch2 = MockChapter(chapter_id="322", title="依赖章2", unlocked_by="321", need_unlock_flag=True)
        ch3 = MockChapter(chapter_id="323", title="依赖章3", unlocked_by="322", need_unlock_flag=True)
        serial_course = self.mock.register_course(
            MockCourse(
                course_id="2203",
                clazz_id="3203",
                cpi="4203",
                title="串行级联跳过课",
                chapters=[ch1, ch2, ch3],
            )
        )

        with self.mock.route_sessions():
            client = self.mock.make_chaoxing()
            self.addCleanup(client.close)
            point_list = client.get_course_point(serial_course.course_id, serial_course.clazz_id, serial_course.cpi)
            tasks = [ChapterTask(index=i, point=pt) for i, pt in enumerate(point_list["points"])]
            processor = JobProcessor(
                client,
                serial_course.as_dict(),
                tasks,
                _fast_cfg(jobs=2, notopen_action="continue"),
            )
            self.assertTrue(processor.serial_mode)
            result = processor.run()

        self.assertEqual([t.result for t in tasks], [ChapterResult.SKIPPED] * 3)
        self.assertEqual(result.failed, [])
        self.assertEqual({t.point["id"] for t in processor.blocked_tasks}, {"322", "323"})
        # Dependent chapters 322 & 323 were cascade-skipped without ever requesting knowledge/cards!
        queried_kds = {r.param("knowledgeid") for r in self.mock.requests_for("/mooc-ans/knowledge/cards")}
        self.assertEqual(queried_kds, {"321"})

        # Subtest B: concurrent mode cascade skip of held dependent chapters
        self.mock.clear_requests()
        c_ch1 = MockChapter(chapter_id="331", title="并发阻塞章", permanently_not_open=True)
        c_ch2 = MockChapter(chapter_id="332", title="并发依赖章2", unlocked_by="331", need_unlock_flag=False)
        c_ch3 = MockChapter(chapter_id="333", title="并发依赖章3", unlocked_by="332", need_unlock_flag=False)
        concurrent_course = self.mock.register_course(
            MockCourse(
                course_id="2204",
                clazz_id="3204",
                cpi="4204",
                title="并发级联跳过课",
                chapters=[c_ch1, c_ch2, c_ch3],
            )
        )
        both_dependents_held = threading.Event()
        held_dep_ids: set[str] = set()
        held_lock = threading.Lock()

        def hold_c_ch1_until_deps_held(rec):
            if rec.param("knowledgeid") == "331":
                both_dependents_held.wait(timeout=3.0)
            return None

        self.mock.add_handler("/mooc-ans/knowledge/cards", hold_c_ch1_until_deps_held)

        with self.mock.route_sessions():
            client2 = self.mock.make_chaoxing()
            self.addCleanup(client2.close)
            point_list2 = client2.get_course_point(
                concurrent_course.course_id, concurrent_course.clazz_id, concurrent_course.cpi
            )
            tasks2 = [ChapterTask(index=i, point=pt) for i, pt in enumerate(point_list2["points"])]
            proc2 = JobProcessor(
                client2,
                concurrent_course.as_dict(),
                tasks2,
                _fast_cfg(jobs=3, notopen_action="continue"),
            )
            self.assertFalse(proc2.serial_mode)

            orig_hold2 = proc2._try_hold_not_open

            def _wrapped_hold2(task):
                held = orig_hold2(task)
                if held and task.point.get("id") in ("332", "333"):
                    with held_lock:
                        held_dep_ids.add(str(task.point["id"]))
                        if held_dep_ids == {"332", "333"}:
                            both_dependents_held.set()
                return held

            with patch.object(proc2, "_try_hold_not_open", side_effect=_wrapped_hold2):
                res2 = proc2.run()

        self.assertEqual([t.result for t in tasks2], [ChapterResult.SKIPPED] * 3)
        self.assertEqual(res2.failed, [])
        self.assertEqual({t.point["id"] for t in proc2.blocked_tasks}, {"332", "333"})
        # Each dependent chapter hit knowledge/cards exactly once before cascade-skip
        for dep_id in ("332", "333"):
            hits = [r for r in self.mock.requests_for("/mooc-ans/knowledge/cards") if r.param("knowledgeid") == dep_id]
            self.assertEqual(len(hits), 1)


class SessionResilienceAndResetE2ETests(unittest.TestCase):
    def setUp(self) -> None:
        self.mock = ChaoxingMockServer(expected_uid="10086", expected_fid="1024")
        self.mock.start()
        self.addCleanup(self.mock.stop)

    def test_abrupt_socket_reset_and_5xx_then_reset_connections_preserves_session_cookies(self) -> None:
        ch1 = MockChapter(
            chapter_id="401",
            title="重连恢复章",
            documents=[{"jobid": "doc-401", "title": "重连文档"}],
        )
        course = self.mock.register_course(
            MockCourse(course_id="2301", clazz_id="3301", cpi="4301", title="网络恢复课", chapters=[ch1])
        )
        self.mock.set_login_cookies(
            [
                "_uid=10086; Domain=.chaoxing.com; Path=/",
                "fid=1024; Domain=.chaoxing.com; Path=/",
                "JSESSIONID=session-no-exp-999; Domain=.chaoxing.com; Path=/; Secure",
            ]
        )
        self.mock.require_cookies(
            {"JSESSIONID": "session-no-exp-999"},
            paths=("/mooc-ans/", "/mooc2-ans/", "/ananas/"),
        )

        with self.mock.route_sessions(), patch("api.base.save_cookies"):
            client = self.mock.make_chaoxing(cookies={})
            self.addCleanup(client.close)

            # 1. Real HTTP login receives Set-Cookie with expires=None (JSESSIONID)
            login_res = client.login(login_with_cookies=False)
            self.assertTrue(login_res["status"])
            old_session = client.session_manager.get_session()
            jsess_before = next(c for c in old_session.cookies if c.name == "JSESSIONID")
            self.assertEqual(jsess_before.value, "session-no-exp-999")
            self.assertIsNone(jsess_before.expires)
            self.assertTrue(jsess_before.discard)
            self.assertTrue(jsess_before.secure)

            # 2. Abrupt socket reset raises real ConnectionError
            self.mock.inject_faults("/mooc-ans/knowledge/cards", ["reset"])
            with self.assertRaises(requests.exceptions.ConnectionError):
                client.get_job_list(course.as_dict(), {"id": "401", "title": "重连恢复章"})

            # 3. 503 on POST /mooc2-ans/visit/courselistdata is classified as transient (not expired!)
            self.mock.inject_faults("/mooc2-ans/visit/courselistdata", [503])
            validation = validate_cookie_session(old_session)
            self.assertEqual(validation.status, CookieValidationStatus.HTTP_ERROR)
            self.assertTrue(validation.transient)
            self.assertFalse(validation.expired)

            # 4. SessionManager.reset_connections() drops old session pool while keeping expires=None cookie
            with client.session_manager.context():
                dropped = reset_current_connections()
            self.assertGreaterEqual(dropped, 1)
            self.assertTrue(getattr(old_session, "_sm_closed", False))

            fresh_session = client.session_manager.get_session()
            self.assertIsNot(fresh_session, old_session)
            jsess_after = next(c for c in fresh_session.cookies if c.name == "JSESSIONID")
            self.assertEqual(jsess_after.value, "session-no-exp-999")
            self.assertIsNone(jsess_after.expires)
            self.assertTrue(jsess_after.discard)
            self.assertTrue(jsess_after.secure)

            # 5. Follow-up real HTTP requests succeed over the fresh connection and transmit JSESSIONID
            self.mock.clear_requests()
            ok_validation = validate_cookie_session(fresh_session)
            self.assertTrue(ok_validation.ok)
            jobs, _ = client.get_job_list(course.as_dict(), {"id": "401", "title": "重连恢复章"})
            self.assertEqual(len(jobs), 1)
            doc_res = client.study_document(course.as_dict(), jobs[0])
            self.assertEqual(doc_res, StudyResult.SUCCESS)

        card_reqs = self.mock.requests_for("/mooc-ans/knowledge/cards")
        self.assertEqual(len(card_reqs), 1)
        self.assertEqual(card_reqs[0].status, 200)
        self.assertEqual(card_reqs[0].cookies.get("JSESSIONID"), "session-no-exp-999")
        self.assertEqual(card_reqs[0].cookies.get("_uid"), "10086")

    def test_job_processor_recovers_from_abrupt_disconnect_and_5xx_preserving_session_cookies(self) -> None:
        ch1 = MockChapter(
            chapter_id="411",
            title="断网重连第一章",
            documents=[{"jobid": "doc-411", "title": "文档411"}],
        )
        ch2 = MockChapter(
            chapter_id="412",
            title="断网重连第二章",
            documents=[{"jobid": "doc-412", "title": "文档412"}],
        )
        course = self.mock.register_course(
            MockCourse(course_id="2302", clazz_id="3302", cpi="4302", title="自动重置连接池课", chapters=[ch1, ch2])
        )
        self.mock.set_login_cookies(
            [
                "_uid=10086; Domain=.chaoxing.com; Path=/",
                "fid=1024; Domain=.chaoxing.com; Path=/",
                "JSESSIONID=runner-session-no-exp; Domain=.chaoxing.com; Path=/; Secure",
            ]
        )
        self.mock.require_cookies(
            {"JSESSIONID": "runner-session-no-exp"},
            paths=("/mooc-ans/", "/mooc2-ans/", "/ananas/"),
        )

        with self.mock.route_sessions(), patch("api.base.save_cookies"):
            client = self.mock.make_chaoxing(cookies={})
            self.addCleanup(client.close)
            self.assertTrue(client.login(login_with_cookies=False)["status"])

            # 1st knowledge/cards drops socket (ConnectionError -> _record_network_failure),
            # next returns 502 then 200 (urllib3 GET retry -> _record_network_success -> reset_connections()).
            self.mock.inject_faults("/mooc-ans/knowledge/cards", ["reset", 502])

            reset_spy = Mock(wraps=client.session_manager.reset_connections)
            with patch.object(client.session_manager, "reset_connections", side_effect=reset_spy):
                point_list = client.get_course_point(course.course_id, course.clazz_id, course.cpi)
                tasks = [ChapterTask(index=i, point=pt) for i, pt in enumerate(point_list["points"])]
                processor = JobProcessor(
                    client,
                    course.as_dict(),
                    tasks,
                    _fast_cfg(
                        jobs=1,
                        network_backoff_threshold=5,
                        network_backoff_schedule=(0.0,),
                        network_failure_limit=10,
                    ),
                )
                result = processor.run()

            # Verify fresh session still carries expires=None JSESSIONID after automatic pool reset
            jsess = next(c for c in client.session_manager.get_session().cookies if c.name == "JSESSIONID")
            self.assertEqual(jsess.value, "runner-session-no-exp")
            self.assertIsNone(jsess.expires)
            self.assertTrue(jsess.discard)

        self.assertTrue(result.success)
        self.assertEqual([t.result for t in tasks], [ChapterResult.SUCCESS, ChapterResult.SUCCESS])
        self.assertGreaterEqual(reset_spy.call_count, 1, "recovery must invoke SessionManager.reset_connections()")
        self.assertTrue(ch1.documents[0]["passed"] and ch2.documents[0]["passed"])
        doc_reqs = self.mock.requests_for("/ananas/job/document")
        self.assertEqual(len(doc_reqs), 2)
        self.assertTrue(all(r.cookies.get("JSESSIONID") == "runner-session-no-exp" for r in doc_reqs))


class MockServerLifecycleTests(unittest.TestCase):
    def test_context_manager_binds_ephemeral_port_and_releases_threads_cleanly(self) -> None:
        before_mock_threads = {
            t.name for t in threading.enumerate() if t.name.startswith("chaoxing-mock-")
        }
        with ChaoxingMockServer() as srv:
            self.assertGreater(srv.port, 0)
            self.assertTrue(srv.base_url.startswith("http://127.0.0.1:"))
            thread = srv._thread
            self.assertIsNotNone(thread)
            self.assertTrue(thread.is_alive())
            resp = requests.get(
                f"{srv.base_url}/mooc2-ans/visit/interaction",
                proxies={"http": None, "https": None},
                timeout=3.0,
            )
            self.assertEqual(resp.status_code, 200)
            resp.close()

        self.assertFalse(thread.is_alive(), "mock server thread must stop cleanly on exit")
        after_mock_threads = {
            t.name for t in threading.enumerate() if t.name.startswith("chaoxing-mock-")
        }
        self.assertEqual(after_mock_threads, before_mock_threads)


if __name__ == "__main__":
    unittest.main()
