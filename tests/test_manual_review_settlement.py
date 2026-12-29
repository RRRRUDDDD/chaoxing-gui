"""Unit tests for Task 1.4 & 1.5: two-phase manual review settlement & 4-tuple resolution."""

from __future__ import annotations

from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from api.base import CookieSessionExpiredError, StudyResult
from api.study_runner import (
    ChapterResult,
    ChapterTask,
    JobProcessor,
    MANUAL_REVIEW_RELOGIN_COOLDOWN_SECONDS,
    make_manual_review_entry,
    process_course,
    resolve_manual_review,
    settle_manual_reviews,
)
from api.task_state import TaskStore


COURSE = {"courseId": "1001", "clazzId": "cls-1", "cpi": "cpi-1", "title": "高等数学"}


def _point(point_id: str = "ch-1", title: str = "第一章", **extra):
    return {
        "id": point_id,
        "title": title,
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


class ManualReviewSettlementTests(unittest.TestCase):
    def test_two_phase_settlement_upgrades_still_unfinished_and_notifies(self):
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", {"progress": 0}, {"courses": []})

        ch1 = _point("ch-1", "第一章")
        work_job = {"type": "workid", "jobid": "w-101", "name": "章节测验"}

        # During run: work fails consistently; during settlement re-check: still unfinished.
        client = SimpleNamespace(
            session_manager=None,
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=([work_job], {})),
        )
        notified = []
        observed_statuses = []

        def fake_job(_cx, _course, job, *_args, **_kwargs):
            job["_work_err"] = "fetch:HTTP 403"
            return StudyResult.ERROR

        cfg = _cfg(
            task_store=store,
            task_id=task_id,
            manual_review_callback=lambda item: observed_statuses.append(item["status"]),
            manual_review_notify_callback=lambda items: notified.append(items),
        )
        tasks = [ChapterTask(0, ch1)]
        processor = JobProcessor(client, COURSE, tasks, cfg)
        processor.max_tries = 2

        with patch("api.study_runner.process_job", side_effect=fake_job):
            processor.run()

        # Phase 1: must be pending_confirm, not yet escalated or notified.
        self.assertEqual(len(processor.manual_review_entries), 1)
        self.assertEqual(processor.manual_review_entries[0]["status"], "pending_confirm")
        self.assertEqual(store.get_status(task_id)["manual_review_tasks"][0]["status"], "pending_confirm")
        self.assertEqual(notified, [])

        # Phase 2: settle_manual_reviews re-reads cards -> still unfinished -> manual_required + notify.
        settled = processor.settle_manual_reviews()
        self.assertEqual(len(settled), 1)
        self.assertEqual(settled[0]["status"], "manual_required")
        self.assertEqual(settled[0]["course_id"], "1001")
        self.assertEqual(settled[0]["chapter_id"], "ch-1")
        self.assertEqual(settled[0]["job_id"], "w-101")
        self.assertEqual(settled[0]["type"], "workid")
        self.assertEqual(settled[0]["title"], "章节测验")
        self.assertEqual(settled[0]["course_title"], "高等数学")
        self.assertIn("403", settled[0]["reason"])
        self.assertEqual(len(notified), 1)
        self.assertEqual(notified[0][0]["job_id"], "w-101")

        # Both /status and /details snapshots reflect upgraded status.
        self.assertEqual(store.get_status(task_id)["manual_review_tasks"][0]["status"], "manual_required")
        self.assertEqual(store.get_details(task_id)["manual_review_tasks"][0]["status"], "manual_required")
        self.assertIn("pending_confirm", observed_statuses)
        self.assertEqual(observed_statuses[-1], "manual_required")

    def test_two_phase_settlement_resolves_when_recheck_shows_passed_without_notification(self):
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", {"progress": 0}, {"courses": []})

        ch1 = _point("ch-1", "第一章")
        work_job = {"type": "workid", "jobid": "w-202", "name": "章节测验"}
        call_count = {"n": 0}

        def get_jobs(_course, _point, cancel_check=None):
            call_count["n"] += 1
            if call_count["n"] <= 3:
                return ([dict(work_job)], {})
            # On settlement re-check, card is now passed!
            return ([], {"passed_jobs": [dict(work_job)]})

        def fake_job(_cx, _course, job, *_args, **_kwargs):
            job["_work_err"] = "submit:not-json"
            return StudyResult.ERROR

        notified = []
        client = SimpleNamespace(
            session_manager=None,
            rate_limiter=Mock(),
            get_job_list=Mock(side_effect=get_jobs),
        )
        cfg = _cfg(
            task_store=store,
            task_id=task_id,
            manual_review_notify_callback=lambda items: notified.append(items),
        )

        orig_init = JobProcessor.__init__

        def init_with_short_tries(self_proc, *args, **kwargs):
            orig_init(self_proc, *args, **kwargs)
            self_proc.max_tries = 3

        with patch.object(JobProcessor, "__init__", init_with_short_tries), \
             patch("api.study_runner.process_job", side_effect=fake_job), \
             patch("api.study_runner.verify_course", return_value={"status": "confirmed"}):
            result = process_course(client, COURSE, cfg, point_list={"points": [ch1]})

        self.assertEqual(notified, [], "resolved quiz must not emit manual review notification")
        self.assertEqual(len(result.manual_reviews), 1)
        self.assertEqual(result.manual_reviews[0]["status"], "resolved")
        self.assertEqual(result.tasks[0].result, ChapterResult.SUCCESS)
        self.assertEqual(
            result.completion_stat,
            {
                "course_id": "1001",
                "clazz_id": "cls-1",
                "title": "高等数学",
                "done_chapters": 1,
                "total_chapters": 1,
                "percent": 100,
            },
        )
        snap = store.get_snapshot(task_id)
        self.assertEqual(snap["manual_review_tasks"][0]["status"], "resolved")
        self.assertEqual(snap["completion_stats"], [result.completion_stat])

    def test_settlement_relogin_throttle_allows_at_most_once_per_10_minutes(self):
        now = [1000.0]
        relogin_state: dict = {}
        entry_ch1 = make_manual_review_entry(
            COURSE, _point("ch-1", "第一章"), {"type": "workid", "jobid": "w-1", "name": "测验1"},
            reason="submit failed", status="pending_confirm",
        )
        entry_ch2 = make_manual_review_entry(
            COURSE, _point("ch-2", "第二章"), {"type": "workid", "jobid": "w-2", "name": "测验2"},
            reason="submit failed", status="pending_confirm",
        )
        entry_ch3 = make_manual_review_entry(
            COURSE, _point("ch-3", "第三章"), {"type": "workid", "jobid": "w-3", "name": "测验3"},
            reason="submit failed", status="pending_confirm",
        )

        # First chapter: expired -> relogin succeeds -> retry succeeds and resolves w-1.
        # Second chapter (still within 10 min): expired -> relogin throttled -> escalates w-2.
        calls_by_chapter = {"ch-1": 0, "ch-2": 0, "ch-3": 0}

        def get_jobs(_course, pt, cancel_check=None):
            cid = pt["id"]
            calls_by_chapter[cid] += 1
            if cid == "ch-1" and calls_by_chapter[cid] == 1:
                raise CookieSessionExpiredError("cookies 已失效")
            if cid == "ch-1":
                return ([], {"passed_jobs": [{"type": "workid", "jobid": "w-1"}]})
            if cid == "ch-2":
                raise CookieSessionExpiredError("cookies 已失效")
            if cid == "ch-3" and calls_by_chapter[cid] == 1:
                raise CookieSessionExpiredError("cookies 已失效")
            return ([], {"passed_jobs": [{"type": "workid", "jobid": "w-3"}]})

        login_mock = Mock(return_value={"status": True})
        client = SimpleNamespace(
            session_manager=None,
            account=SimpleNamespace(username="alice", password="pw"),
            login=login_mock,
            get_job_list=Mock(side_effect=get_jobs),
        )
        notified = []

        settled_first = settle_manual_reviews(
            client,
            COURSE,
            [entry_ch1, entry_ch2],
            relogin_state=relogin_state,
            relogin_cooldown=MANUAL_REVIEW_RELOGIN_COOLDOWN_SECONDS,
            clock=lambda: now[0],
            notify_callback=lambda items: notified.append(items),
        )
        self.assertEqual(login_mock.call_count, 1, "at most 1 supplemental relogin within 10 minutes")
        self.assertEqual(relogin_state["relogin_count"], 1)
        by_job = {item["job_id"]: item["status"] for item in settled_first}
        self.assertEqual(by_job, {"w-1": "resolved", "w-2": "manual_required"})
        self.assertEqual(len(notified), 1)
        self.assertEqual([item["job_id"] for item in notified[0]], ["w-2"])

        # 5 minutes later (300s < 600s): still throttled.
        now[0] += 300.0
        settled_throttled = settle_manual_reviews(
            client,
            COURSE,
            [dict(entry_ch3)],
            relogin_state=relogin_state,
            relogin_cooldown=MANUAL_REVIEW_RELOGIN_COOLDOWN_SECONDS,
            clock=lambda: now[0],
        )
        self.assertEqual(login_mock.call_count, 1)
        self.assertEqual(settled_throttled[0]["status"], "manual_required")

        # Advance past 10 minutes (>= 600s from first relogin): relogin allowed again.
        now[0] += 301.0
        calls_by_chapter["ch-3"] = 0
        settled_after_cooldown = settle_manual_reviews(
            client,
            COURSE,
            [dict(entry_ch3)],
            relogin_state=relogin_state,
            relogin_cooldown=MANUAL_REVIEW_RELOGIN_COOLDOWN_SECONDS,
            clock=lambda: now[0],
        )
        self.assertEqual(login_mock.call_count, 2)
        self.assertEqual(relogin_state["relogin_count"], 2)
        self.assertEqual(settled_after_cooldown[0]["status"], "resolved")

    def test_four_tuple_resolution_never_falsely_clears_same_title_quizzes(self):
        # Four identically-titled quizzes differing on each component of the 4-tuple:
        # (course_id, chapter_id, job_id, type)
        records = [
            {
                "course_id": "c1", "chapter_id": "ch1", "job_id": "j1", "type": "workid",
                "title": "章节测验", "course_title": "高等数学", "reason": "r1", "status": "manual_required",
            },
            {
                "course_id": "c1", "chapter_id": "ch1", "job_id": "j2", "type": "workid",
                "title": "章节测验", "course_title": "高等数学", "reason": "r2", "status": "manual_required",
            },
            {
                "course_id": "c1", "chapter_id": "ch2", "job_id": "j1", "type": "workid",
                "title": "章节测验", "course_title": "高等数学", "reason": "r3", "status": "manual_required",
            },
            {
                "course_id": "c2", "chapter_id": "ch1", "job_id": "j1", "type": "workid",
                "title": "章节测验", "course_title": "大学物理", "reason": "r4", "status": "manual_required",
            },
            {
                "course_id": "c1", "chapter_id": "ch1", "job_id": "j1", "type": "homework",
                "title": "章节测验", "course_title": "高等数学", "reason": "r5", "status": "manual_required",
            },
        ]

        # Resolve ONLY ("c1", "ch1", "j1", "workid")
        self.assertTrue(resolve_manual_review(records, "c1", "ch1", "j1", "workid"))
        # Calling again on already-resolved returns False
        self.assertFalse(resolve_manual_review(records, "c1", "ch1", "j1", "workid"))
        # Non-matching 4-tuple returns False
        self.assertFalse(resolve_manual_review(records, "c1", "ch1", "j999", "workid"))

        self.assertEqual(records[0]["status"], "resolved")
        for other in records[1:]:
            self.assertEqual(
                other["status"],
                "manual_required",
                f"same-title entry {other} must not be cleared",
            )

    def test_settlement_same_chapter_two_same_title_quizzes_resolves_only_passed_one(self):
        ch1 = _point("ch-1", "第一章", jobCount=2)
        q1 = {"type": "workid", "jobid": "w-a", "name": "随堂测验"}
        q2 = {"type": "workid", "jobid": "w-b", "name": "随堂测验"}

        entry_a = make_manual_review_entry(COURSE, ch1, q1, reason="403", status="pending_confirm")
        entry_b = make_manual_review_entry(COURSE, ch1, q2, reason="403", status="pending_confirm")

        client = SimpleNamespace(
            session_manager=None,
            get_job_list=Mock(return_value=([q2], {"passed_jobs": [q1]})),
        )
        settled = settle_manual_reviews(client, COURSE, [entry_a, entry_b], points_by_id={"ch-1": ch1})
        by_id = {item["job_id"]: item["status"] for item in settled}
        self.assertEqual(by_id, {"w-a": "resolved", "w-b": "manual_required"})
        # One single card read for both quizzes in the same chapter.
        client.get_job_list.assert_called_once()

    def test_transient_work_failure_resolved_on_retry_leaves_no_manual_required(self):
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create("alice", {"progress": 0}, {"courses": []})

        ch1 = _point("ch-1", "第一章")
        work_job = {"type": "workid", "jobid": "w-transient", "name": "测验"}
        attempts = {"n": 0}

        def fake_job(_cx, _course, job, *_args, **_kwargs):
            attempts["n"] += 1
            if attempts["n"] == 1:
                job["_work_err"] = "submit:not-json"
                return StudyResult.ERROR
            return StudyResult.SUCCESS

        notified = []
        client = SimpleNamespace(
            session_manager=None,
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=([dict(work_job)], {})),
        )
        cfg = _cfg(
            task_store=store,
            task_id=task_id,
            manual_review_notify_callback=lambda items: notified.append(items),
        )

        with patch("api.study_runner.process_job", side_effect=fake_job), \
             patch("api.study_runner.verify_course", return_value={"status": "confirmed"}):
            result = process_course(client, COURSE, cfg, point_list={"points": [ch1]})

        self.assertTrue(result.success)
        self.assertEqual(notified, [])
        self.assertEqual(len(result.manual_reviews), 1)
        self.assertEqual(result.manual_reviews[0]["status"], "resolved")
        self.assertEqual(store.get_status(task_id)["manual_review_tasks"][0]["status"], "resolved")


if __name__ == "__main__":
    unittest.main()
