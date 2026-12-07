"""Tests for failed-quiz feedback-driven auto-retry (default off, right lock, wrong exclusion, half superset, no-feedback dedup, cancel)."""
from __future__ import annotations

import copy
import os
import tempfile
import unittest
from unittest.mock import Mock, patch

from api.answer import Tiku
from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import AIEngine, validate_question_answer
from api.ai.llm import ModelCallResult
from api.base import Account, Chaoxing, StudyResult
from api.quiz_retry import QuizRetryState


def _sample_questions():
    return [
        {
            "id": "q1",
            "title": "单选1",
            "type": "single",
            "options": "A. 选项1\nB. 选项2\nC. 选项3",
            "answerField": {"answerq1": "", "answertypeq1": "0"},
        },
        {
            "id": "q2",
            "title": "单选2",
            "type": "single",
            "options": "A. 甲\nB. 乙\nC. 丙",
            "answerField": {"answerq2": "", "answertypeq2": "0"},
        },
        {
            "id": "q3",
            "title": "多选3",
            "type": "multiple",
            "options": "A. 一\nB. 二\nC. 三\nD. 四",
            "answerField": {"answerq3": "", "answertypeq3": "1"},
        },
    ]


class TestQuizRetryStateUnit(unittest.TestCase):
    def test_feedback_locks_right_excludes_wrong_and_constrains_half_to_superset(self):
        qs = _sample_questions()
        qs[0]["answerField"]["answerq1"] = "A"
        qs[1]["answerField"]["answerq2"] = "B"
        qs[2]["answerField"]["answerq3"] = "AB"

        state = QuizRetryState()
        state.record_submission(qs)
        counts = state.apply_feedback(
            qs,
            [
                {"id": "q1", "status": "right", "my_answer": "A"},
                {"id": "q2", "status": "wrong", "my_answer": "B"},
                {"id": "q3", "status": "half", "my_answer": "AB"},
            ],
        )
        self.assertEqual(counts, {"right": 1, "wrong": 1, "half": 1, "unknown": 0})
        self.assertEqual(state.locked_right, {"q1": "A"})
        self.assertEqual(state.valid_candidates_for(qs[0]), ["A"])
        self.assertIsNone(state.build_constraint_for(qs[0]))

        # Wrong single choice excludes B
        self.assertEqual(state.valid_candidates_for(qs[1]), ["A", "C"])
        c_wrong = state.build_constraint_for(qs[1])
        self.assertIn("B", c_wrong["exclude"])

        # Half multiple choice requires strict superset of AB (only ABC, ABD, ABCD)
        self.assertEqual(state.valid_candidates_for(qs[2]), ["ABC", "ABD", "ABCD"])
        c_half = state.build_constraint_for(qs[2])
        self.assertEqual(c_half["superset_of"], "AB")
        self.assertIn("AB", c_half["exclude"])

        # Validate AI constraint checking enforces exclusion and superset
        q2_with_constraint = {**qs[1], "_retry_constraint": c_wrong}
        ok_bad, reason_bad = validate_question_answer("乙", q2_with_constraint)
        self.assertFalse(ok_bad)
        self.assertIn("已判错", reason_bad)
        ok_good, _ = validate_question_answer("甲", q2_with_constraint)
        self.assertTrue(ok_good)

        q3_with_constraint = {**qs[2], "_retry_constraint": c_half}
        ok_half_bad, reason_half = validate_question_answer("一###二", q3_with_constraint)
        self.assertFalse(ok_half_bad)
        ok_half_non_sup, _ = validate_question_answer("一###三", q3_with_constraint)
        self.assertFalse(ok_half_non_sup)
        ok_half_good, _ = validate_question_answer("一###二###三", q3_with_constraint)
        self.assertTrue(ok_half_good)

    def test_no_feedback_deduplicates_combinations_and_guards_large_or_subjective_quizzes(self):
        small_qs = [
            {"id": "1", "title": "判断1", "type": "judgement", "options": "", "answerField": {"answer1": "true"}},
            {"id": "2", "title": "判断2", "type": "judgement", "options": "", "answerField": {"answer2": "true"}},
        ]
        state = QuizRetryState()
        state.record_submission(small_qs)

        seen_combos = {("true", "true")}
        for _ in range(3):
            combo, err = state.next_no_feedback_combination(small_qs)
            self.assertIsNotNone(combo, err)
            tup = (combo["1"], combo["2"])
            self.assertNotIn(tup, seen_combos)
            seen_combos.add(tup)
            small_qs[0]["answerField"]["answer1"] = combo["1"]
            small_qs[1]["answerField"]["answer2"] = combo["2"]
            state.record_submission(small_qs)

        # 4th attempt exhausted (all 4 combinations tried)
        exhausted, reason = state.next_no_feedback_combination(small_qs)
        self.assertIsNone(exhausted)
        self.assertIn("用尽", reason)

        # >5 questions refused in no-feedback mode
        large_qs = [
            {"id": str(i), "title": f"题{i}", "type": "judgement", "options": "", "answerField": {f"answer{i}": "true"}}
            for i in range(6)
        ]
        state_large = QuizRetryState()
        state_large.record_submission(large_qs)
        combo_large, reason_large = state_large.next_no_feedback_combination(large_qs)
        self.assertIsNone(combo_large)
        self.assertIn("超过小规模上限", reason_large)

        # Subjective question refused in no-feedback mode
        subj_qs = [
            {"id": "1", "title": "简答", "type": "shortanswer", "options": "", "answerField": {"answer1": "abc"}},
        ]
        state_subj = QuizRetryState()
        state_subj.record_submission(subj_qs)
        combo_subj, reason_subj = state_subj.next_no_feedback_combination(subj_qs)
        self.assertIsNone(combo_subj)
        self.assertIn("非客观题", reason_subj)

    def test_ai_engine_correction_retry_respects_retry_constraint(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            with AIDB(os.path.join(tmpdir, "ai.db")) as db:
                cfg_store = AIConfigStore(os.path.join(tmpdir, "ai_config.json"))
                cfg = cfg_store.load()
                cfg["platforms"][0]["apiKey"] = "sk-test"
                cfg["selectedTextModels"] = ["deepseek/deepseek-chat"]
                cfg["engine"]["enabled"] = True
                cfg_store.save(cfg)
                engine = AIEngine(db, cfg_store)

                # First model reply picks excluded B ("乙"), second picks valid C ("丙")
                replies = iter([
                    ModelCallResult(content='{"answer":"乙"}', model_name="DeepSeek"),
                    ModelCallResult(content='{"answer":"丙"}', model_name="DeepSeek"),
                ])
                q = {
                    "id": "q2",
                    "title": "单选2",
                    "type": "single",
                    "options": "A. 甲\nB. 乙\nC. 丙",
                    "_retry_constraint": {"exclude": ["B"], "hint": "以下答案已判错，严禁再次选择：B。"},
                }
                with patch("api.ai.engine.call_model", side_effect=lambda *a, **kw: next(replies)):
                    res = engine.answer_question(q, allow_local=False, auto_save=False)
                self.assertTrue(res["ok"])
                self.assertEqual(res["answer"], "丙")
                self.assertEqual(res["modelResponses"][0]["correctionRetries"], 1)


class TestStudyWorkAutoRetryFlow(unittest.TestCase):
    def _make_tiku(self, *, auto_retry=False, max_retry=1, answers_fn=None):
        tiku = Tiku()
        tiku.config_set({
            "submit": "auto",
            "cover_rate": "0.0",
            "auto_retry_on_fail": auto_retry,
            "max_retry_attempts": max_retry,
        })
        tiku.init_tiku()
        tiku.query = Mock(side_effect=answers_fn)
        tiku._query = Mock(side_effect=answers_fn)
        return tiku

    def test_auto_retry_is_disabled_by_default(self):
        tiku = self._make_tiku(auto_retry=False, answers_fn=lambda q: "A")
        self.assertFalse(tiku.AUTO_RETRY_ON_FAIL)
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)

        session = Mock()
        session.get.return_value = Mock(text="<form>quiz</form>", status_code=200)
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {"status": True, "msg": "ok"}

        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch("api.base.decode_questions_info", side_effect=lambda _: {"workId": "w1", "workAnswerId": "wa1", "questions": _sample_questions()}), \
             patch("api.base.WorkResultReader") as mock_reader:
            mock_reader.return_value.check.return_value = {
                "submitted": True, "result_status": "confirmed", "score": 30.0,
                "passed": False, "can_redo": True, "remaining_redos": 2,
                "has_question_feedback": True,
                "questions": [{"id": "q1", "status": "wrong", "my_answer": "A"}],
            }
            res = client.study_work({"courseId": "1", "clazzId": "2", "cpi": "3"}, {"jobid": "work-1", "enc": "e"}, {"knowledgeid": "k", "ktoken": "t", "cpi": "3"})

        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(session.post.call_count, 1)

    def test_feedback_retry_locks_right_excludes_wrong_and_applies_half_superset(self):
        retry_queries = []

        def initial_query(q):
            return {"q1": "A", "q2": "B", "q3": "AB"}[q["id"]]

        def retry_query(q):
            retry_queries.append(copy.deepcopy(q))
            if q["id"] == "q2":
                return "C"
            if q["id"] == "q3":
                return "ABC"
            return "A"

        tiku = self._make_tiku(auto_retry=True, max_retry=2)
        tiku.query = Mock(side_effect=initial_query)
        tiku._query = Mock(side_effect=retry_query)

        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)

        session = Mock()
        session.get.return_value = Mock(text="<form>quiz</form>", status_code=200)
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {"status": True, "msg": "ok"}

        check_results = iter([
            {
                "submitted": True, "result_status": "confirmed", "score": 40.0,
                "passed": False, "can_redo": True, "remaining_redos": 2, "redo_url": None,
                "has_question_feedback": True,
                "questions": [
                    {"id": "q1", "status": "right", "my_answer": "A"},
                    {"id": "q2", "status": "wrong", "my_answer": "B"},
                    {"id": "q3", "status": "half", "my_answer": "AB"},
                ],
            },
            {
                "submitted": True, "result_status": "confirmed", "score": 100.0,
                "passed": True, "can_redo": True, "remaining_redos": 1, "redo_url": None,
                "has_question_feedback": True,
                "questions": [
                    {"id": "q1", "status": "right", "my_answer": "A"},
                    {"id": "q2", "status": "right", "my_answer": "C"},
                    {"id": "q3", "status": "right", "my_answer": "ABC"},
                ],
            },
        ])

        job = {"jobid": "work-1", "enc": "e"}
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch("api.base.decode_questions_info", side_effect=lambda _: {"workId": "w1", "workAnswerId": "wa1", "questions": _sample_questions()}), \
             patch("api.base.WorkResultReader") as mock_reader:
            mock_reader.return_value.check.side_effect = lambda: next(check_results)
            res = client.study_work({"courseId": "1", "clazzId": "2", "cpi": "3"}, job, {"knowledgeid": "k", "ktoken": "t", "cpi": "3"})

        self.assertEqual(res, StudyResult.SUCCESS)
        # Initial submission + 1 retry (stops because retry passed!)
        self.assertEqual(session.post.call_count, 2)
        # q1 was locked as right -> MUST NOT be re-queried
        self.assertEqual([q["id"] for q in retry_queries], ["q2", "q3"])
        self.assertIn("B", retry_queries[0]["_retry_constraint"]["exclude"])
        self.assertEqual(retry_queries[1]["_retry_constraint"]["superset_of"], "AB")

        second_form = session.post.call_args_list[1].kwargs["data"]
        self.assertEqual(second_form["answerq1"], "A")
        self.assertEqual(second_form["answerq2"], "C")
        self.assertEqual(second_form["answerq3"], "ABC")
        self.assertEqual(job["work_result"]["score"], 100.0)
        self.assertEqual(job["work_result"]["retry_attempt"], 1)

    def test_retry_stops_immediately_when_cancelled(self):
        cancelled = {"flag": False}
        tiku = self._make_tiku(auto_retry=True, max_retry=2, answers_fn=lambda q: "A")
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)

        session = Mock()
        session.get.return_value = Mock(text="<form>quiz</form>", status_code=200)
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {"status": True, "msg": "ok"}

        def check_and_cancel():
            cancelled["flag"] = True
            return {
                "submitted": True, "result_status": "confirmed", "score": 30.0,
                "passed": False, "can_redo": True, "remaining_redos": 2, "redo_url": None,
                "has_question_feedback": True,
                "questions": [{"id": "q1", "status": "wrong", "my_answer": "A"}],
            }

        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch("api.base.decode_questions_info", side_effect=lambda _: {"workId": "w1", "workAnswerId": "wa1", "questions": _sample_questions()[:1]}), \
             patch("api.base.WorkResultReader") as mock_reader:
            mock_reader.return_value.check.side_effect = check_and_cancel
            client.study_work(
                {"courseId": "1", "clazzId": "2", "cpi": "3"},
                {"jobid": "work-1", "enc": "e"},
                {"knowledgeid": "k", "ktoken": "t", "cpi": "3"},
                cancel_check=lambda: cancelled["flag"],
            )

        # Must NOT submit a retry once cancelled
        self.assertEqual(session.post.call_count, 1)


if __name__ == "__main__":
    unittest.main()
