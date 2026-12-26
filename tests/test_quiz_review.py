"""Tests for 3-way quiz submit mode (save/review/auto), pending_quiz_review, and quiz-review API."""
from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import app as web_app
from api.answer import Tiku, normalize_submit_mode
from api.ai.db import AIDB
from api.base import Account, Chaoxing, StudyResult
from api.task_state import TaskNotFound, TaskStore


class TestSubmitModeCompatibility(unittest.TestCase):
    def test_normalize_submit_mode_supports_new_and_legacy_values(self):
        self.assertEqual(normalize_submit_mode("save"), "save")
        self.assertEqual(normalize_submit_mode("false"), "save")
        self.assertEqual(normalize_submit_mode(False), "save")
        self.assertEqual(normalize_submit_mode(""), "save")
        self.assertEqual(normalize_submit_mode(None), "save")

        self.assertEqual(normalize_submit_mode("review"), "review")
        self.assertEqual(normalize_submit_mode(" REVIEW "), "review")

        self.assertEqual(normalize_submit_mode("auto"), "auto")
        self.assertEqual(normalize_submit_mode("true"), "auto")
        self.assertEqual(normalize_submit_mode(True), "auto")

    def test_tiku_init_never_auto_submits_in_review_mode(self):
        for raw, expected_mode, expected_submit, expected_param in (
            ("false", "save", False, "1"),
            (False, "save", False, "1"),
            ("save", "save", False, "1"),
            ("review", "review", False, "1"),
            ("true", "auto", True, ""),
            (True, "auto", True, ""),
            ("auto", "auto", True, ""),
        ):
            with self.subTest(raw=raw):
                t = Tiku()
                t.config_set({"submit": raw})
                t.init_tiku()
                self.assertEqual(t.get_submit_mode(), expected_mode)
                self.assertEqual(t.SUBMIT, expected_submit)
                self.assertEqual(t.get_submit_params(), expected_param)


class TestTaskStoreQuizReview(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)
        self.task_id = self.store.create("alice", {"progress": 0}, {"courses": []})

    def test_wait_and_submit_quiz_review_roundtrip(self):
        received = {}

        def worker():
            received["decision"] = self.store.wait_for_quiz_review(
                self.task_id,
                {"course_name": "高数", "chapter_name": "第一章", "cover_rate": 80.0, "questions": []},
                poll_interval=0.02,
            )

        thread = threading.Thread(target=worker)
        thread.start()

        deadline = time.monotonic() + 2.0
        pending = None
        while time.monotonic() < deadline:
            pending = self.store.get_status(self.task_id).get("pending_quiz_review")
            if pending:
                break
            time.sleep(0.01)

        self.assertIsNotNone(pending)
        self.assertEqual(pending["course_name"], "高数")
        self.assertTrue(pending["review_id"])

        # Wrong account cannot submit
        with self.assertRaises(TaskNotFound):
            self.store.submit_quiz_review(self.task_id, "bob", {"action": "submit"})

        # Stale review_id rejected
        with self.assertRaises(ValueError):
            self.store.submit_quiz_review(self.task_id, "alice", {"action": "submit", "review_id": "stale"})

        # Valid decision unblocks worker and clears pending_quiz_review
        res = self.store.submit_quiz_review(
            self.task_id,
            "alice",
            {
                "action": "submit",
                "review_id": pending["review_id"],
                "editedAnswers": {"q1": "B"},
                "saveCorrections": True,
            },
        )
        self.assertEqual(res["action"], "submit")
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(received["decision"]["action"], "submit")
        self.assertEqual(received["decision"]["editedAnswers"], {"q1": "B"})
        self.assertNotIn("pending_quiz_review", self.store.get_status(self.task_id))

    def test_cancel_unblocks_pending_quiz_review_immediately(self):
        received = {"done": False}

        def worker():
            received["decision"] = self.store.wait_for_quiz_review(
                self.task_id,
                {"course_name": "英语", "questions": []},
                poll_interval=0.05,
            )
            received["done"] = True

        thread = threading.Thread(target=worker)
        thread.start()

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if self.store.get_status(self.task_id).get("pending_quiz_review"):
                break
            time.sleep(0.01)

        self.store.request_cancel(self.task_id, "alice")
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertTrue(received["done"])
        self.assertIsNone(received["decision"])
        self.assertNotIn("pending_quiz_review", self.store.get_status(self.task_id))


class TestQuizReviewEndpoint(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)
        self.patcher = patch.object(web_app, "task_store", self.store)
        self.patcher.start()
        self.addCleanup(self.patcher.stop)
        self.client = web_app.app.test_client()
        self.task_id = self.store.create("alice", {"progress": 0}, {"courses": []})

    def test_quiz_review_endpoint_validation_and_delivery(self):
        # Invalid action -> 400
        resp = self.client.post(
            f"/api/task/{self.task_id}/quiz-review",
            json={"username": "alice", "action": "delete"},
        )
        self.assertEqual(resp.status_code, 400)

        # No pending review -> 400
        resp = self.client.post(
            f"/api/task/{self.task_id}/quiz-review",
            json={"username": "alice", "action": "submit"},
        )
        self.assertEqual(resp.status_code, 400)

        # Wrong account -> 404
        resp = self.client.post(
            f"/api/task/{self.task_id}/quiz-review",
            json={"username": "bob", "action": "submit"},
        )
        self.assertEqual(resp.status_code, 404)

        # Start waiting worker and deliver decision through HTTP endpoint
        out = {}
        worker = threading.Thread(
            target=lambda: out.setdefault(
                "decision",
                self.store.wait_for_quiz_review(self.task_id, {"course_name": "计网", "questions": []}, poll_interval=0.02),
            )
        )
        worker.start()
        deadline = time.monotonic() + 2.0
        pending = None
        while time.monotonic() < deadline:
            pending = self.store.get_status(self.task_id).get("pending_quiz_review")
            if pending:
                break
            time.sleep(0.01)
        self.assertIsNotNone(pending)

        resp = self.client.post(
            f"/api/task/{self.task_id}/quiz-review",
            json={
                "username": "alice",
                "action": "save_only",
                "review_id": pending["review_id"],
                "editedAnswers": {"q1": "B"},
                "saveCorrections": True,
            },
        )
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["status"])
        self.assertEqual(body["data"]["action"], "save_only")

        worker.join(timeout=2.0)
        self.assertEqual(out["decision"]["action"], "save_only")
        self.assertEqual(out["decision"]["editedAnswers"], {"q1": "B"})
        self.assertTrue(out["decision"]["saveCorrections"])


class TestStudyWorkReviewFlow(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.addCleanup(self.db.close)

    def _make_client(self, review_handler=None):
        tiku = Tiku()
        tiku.config_set({"submit": "review", "cover_rate": "0.8"})
        tiku.init_tiku()
        tiku.query = Mock(return_value="A")
        client = Chaoxing(
            account=Account("offline", "secret"),
            tiku=tiku,
            quiz_review_handler=review_handler,
            ai_db=self.db,
        )
        client.rate_limiter = Mock()
        self.addCleanup(client.close)
        return client

    def _run_work(self, client, *, cancel_check=None):
        question = {
            "id": "q1",
            "title": "凸轮机构从动件运动规律取决于？",
            "type": "single",
            "options": "A. 压力角\nB. 传动角",
            "answerField": {"answerq1": "", "answertypeq1": "0"},
        }
        questions = {"workId": "w1", "workAnswerId": "wa1", "questions": [question]}
        session = Mock()
        session.get.return_value = Mock(text="<form>quiz</form>", status_code=200)
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {"status": True, "msg": "ok"}
        course = {"courseId": "1", "clazzId": "2", "cpi": "3", "title": "机械原理"}
        job = {"jobid": "work-1", "enc": "tok", "title": "第一章测验"}
        info = {"knowledgeid": "k1", "ktoken": "kt", "cpi": "3", "chapter_title": "1.1 绪论"}

        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch("api.base.decode_questions_info", return_value=questions), \
             patch("api.base.WorkResultReader") as mock_reader:
            mock_reader.return_value.check.return_value = {
                "submitted": True, "result_status": "confirmed", "score": 100.0,
                "passed": True, "can_redo": False, "questions": [],
            }
            result = client.study_work(course, job, info, cancel_check=cancel_check)
        return result, session

    def test_review_submit_applies_edited_answers_and_writes_sqlite_correction(self):
        seen_payload = {}

        def handler(payload):
            seen_payload.update(payload)
            return {
                "action": "submit",
                "editedAnswers": {"q1": "B"},
                "saveCorrections": True,
            }

        client = self._make_client(review_handler=handler)
        result, session = self._run_work(client)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertEqual(seen_payload["course_name"], "机械原理")
        self.assertEqual(seen_payload["chapter_name"], "1.1 绪论")
        self.assertEqual(seen_payload["cover_rate"], 100.0)
        self.assertEqual(seen_payload["questions"][0]["answer"], "A")

        posted = session.post.call_args.kwargs["data"]
        self.assertEqual(posted["pyFlag"], "")
        self.assertEqual(posted["answerq1"], "B")

        # Verify SQLite correction writeback stored option text
        saved = self.db.find_exact_local_match("凸轮机构从动件运动规律取决于？", "A. 压力角\nB. 传动角", "single")
        self.assertIsNotNone(saved)
        self.assertEqual(saved["answer"], "传动角")
        self.assertEqual(saved["modelName"], "人工核验纠错")

    def test_review_save_only_and_skip_and_cli_fallback(self):
        # save_only -> pyFlag == "1", returns SKIPPED
        client_save = self._make_client(review_handler=lambda p: {"action": "save_only", "editedAnswers": {"q1": "B"}, "saveCorrections": False})
        res_save, sess_save = self._run_work(client_save)
        self.assertEqual(res_save, StudyResult.SKIPPED)
        self.assertEqual(sess_save.post.call_args.kwargs["data"]["pyFlag"], "1")
        self.assertEqual(sess_save.post.call_args.kwargs["data"]["answerq1"], "B")

        # skip -> does NOT post, returns SKIPPED
        client_skip = self._make_client(review_handler=lambda p: {"action": "skip"})
        res_skip, sess_skip = self._run_work(client_skip)
        self.assertEqual(res_skip, StudyResult.SKIPPED)
        sess_skip.post.assert_not_called()

        # No handler (CLI mode) -> degrades safely to save only
        client_cli = self._make_client(review_handler=None)
        res_cli, sess_cli = self._run_work(client_cli)
        self.assertEqual(res_cli, StudyResult.SKIPPED)
        self.assertEqual(sess_cli.post.call_args.kwargs["data"]["pyFlag"], "1")

    def test_review_zero_coverage_save_only_skips_without_edits_and_saves_with_edits(self):
        # 0% coverage + save_only without manual edits -> skip empty POST
        client_empty = self._make_client(review_handler=lambda p: {"action": "save_only", "editedAnswers": {}})
        client_empty.tiku.query = Mock(return_value=None)
        res_empty, sess_empty = self._run_work(client_empty)
        self.assertEqual(res_empty, StudyResult.SKIPPED)
        sess_empty.post.assert_not_called()

        # 0% coverage + save_only WITH manual edit -> still saves edited answer
        client_edited = self._make_client(
            review_handler=lambda p: {"action": "save_only", "editedAnswers": {"q1": "B"}, "saveCorrections": False}
        )
        client_edited.tiku.query = Mock(return_value=None)
        res_edited, sess_edited = self._run_work(client_edited)
        self.assertEqual(res_edited, StudyResult.SKIPPED)
        sess_edited.post.assert_called_once()
        self.assertEqual(sess_edited.post.call_args.kwargs["data"]["pyFlag"], "1")
        self.assertEqual(sess_edited.post.call_args.kwargs["data"]["answerq1"], "B")


if __name__ == "__main__":
    unittest.main()
