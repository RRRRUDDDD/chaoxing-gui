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
                cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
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

    def test_retry_calls_retest_endpoint_when_no_direct_redo_url(self):
        tiku = self._make_tiku(auto_retry=True, max_retry=1)
        tiku.query = Mock(side_effect=lambda q: {"q1": "A", "q2": "B", "q3": "AB"}[q["id"]])
        tiku._query = Mock(side_effect=lambda q: {"q1": "A", "q2": "C", "q3": "ABC"}[q["id"]])

        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)

        retest_resp = Mock(status_code=200, text='{"status": true, "url": "/mooc-ans/work/doHomeWorkNew?redo=1"}')
        retest_resp.json.return_value = {"status": True, "url": "/mooc-ans/work/doHomeWorkNew?redo=1"}
        quiz_resp = Mock(text="<form>quiz</form>", status_code=200)

        get_calls = []

        def fake_get_past_captcha(session, url, cancel_check=None, **kwargs):
            get_calls.append((url, kwargs))
            if url.endswith("/mooc-ans/work/retest"):
                return retest_resp
            return quiz_resp

        session = Mock()
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {"status": True, "msg": "ok"}

        check_results = iter([
            {
                "submitted": True, "result_status": "confirmed", "score": 40.0,
                "passed": False, "can_redo": True, "remaining_redos": 2,
                "redo_url": None, "uses_retest": True,
                "retest_params": {
                    "courseId": "1", "classId": "2", "cpi": "3",
                    "workId": "w1", "workAnswerId": "wa1", "knowledgeid": "k", "enc": "e",
                },
                "has_question_feedback": True,
                "questions": [
                    {"id": "q1", "status": "right", "my_answer": "A"},
                    {"id": "q2", "status": "wrong", "my_answer": "B"},
                    {"id": "q3", "status": "half", "my_answer": "AB"},
                ],
            },
            {
                "submitted": True, "result_status": "confirmed", "score": 100.0,
                "passed": True, "can_redo": False, "remaining_redos": 1,
                "redo_url": None, "uses_retest": False, "retest_params": {},
                "has_question_feedback": True,
                "questions": [],
            },
        ])

        job = {"jobid": "work-1", "enc": "e"}
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "_get_past_captcha", side_effect=fake_get_past_captcha), \
             patch("api.base.decode_questions_info", side_effect=lambda _: {"workId": "w1", "workAnswerId": "wa1", "questions": _sample_questions()}), \
             patch("api.base.WorkResultReader") as mock_reader:
            mock_reader.return_value.check.side_effect = lambda: next(check_results)
            res = client.study_work({"courseId": "1", "clazzId": "2", "cpi": "3"}, job, {"knowledgeid": "k", "ktoken": "t", "cpi": "3"})

        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(session.post.call_count, 2)
        self.assertEqual(len(get_calls), 3)
        self.assertEqual(get_calls[1][0], "https://mooc1.chaoxing.com/mooc-ans/work/retest")
        self.assertEqual(get_calls[1][1]["params"]["workId"], "w1")
        self.assertEqual(get_calls[1][1]["params"]["workAnswerId"], "wa1")
        self.assertEqual(get_calls[1][1]["timeout"], 20)
        self.assertEqual(get_calls[2][0], "https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1")
        self.assertEqual(job["work_result"]["score"], 100.0)

    def test_retry_stops_gracefully_when_retest_rejected_or_missing_ids(self):
        tiku = self._make_tiku(auto_retry=True, max_retry=2, answers_fn=lambda q: "A")
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)

        rejected_resp = Mock(status_code=200, text='{"status": false, "msg": "重做次数已用完"}')
        rejected_resp.json.return_value = {"status": False, "msg": "重做次数已用完"}
        initial_result = {
            "submitted": True, "result_status": "confirmed", "score": 30.0,
            "passed": False, "can_redo": True, "remaining_redos": 1,
            "redo_url": None, "uses_retest": True,
            "retest_params": {"courseId": "1", "classId": "2", "workId": "w1", "workAnswerId": "wa1"},
            "has_question_feedback": True,
            "questions": [{"id": "q1", "status": "wrong", "my_answer": "A"}],
        }
        submitted_questions = _sample_questions()[:1]
        submitted_questions[0]["answerField"]["answerq1"] = "A"

        with patch.object(client, "_get_past_captcha", return_value=rejected_resp) as get_past, \
             patch.object(client, "_fetch_work_page") as fetch_work, \
             patch.object(client, "_post_work_form") as post_form:
            out = client._run_failed_quiz_retries(
                Mock(),
                {"courseId": "1", "clazzId": "2", "cpi": "3"},
                {"jobid": "work-1"},
                "https://mooc1.chaoxing.com/mooc-ans/api/work",
                {"workId": "w1"},
                submitted_questions,
                initial_result,
                None,
            )

        self.assertIs(out, initial_result)
        get_past.assert_called_once()
        fetch_work.assert_not_called()
        post_form.assert_not_called()

        # Missing required workAnswerId must not even call the endpoint.
        with patch.object(client, "_get_past_captcha") as get_past_missing:
            self.assertIsNone(client._retest_work(Mock(), {"workId": "w1"}))
        get_past_missing.assert_not_called()

    def test_retest_work_upgrades_trusted_http_and_rejects_untrusted_urls(self):
        tiku = self._make_tiku(auto_retry=True, max_retry=1, answers_fn=lambda q: "A")
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        self.addCleanup(client.close)

        params = {"workId": "w1", "workAnswerId": "wa1"}

        # Trusted http:// URL returned by /retest is force-upgraded to https://
        http_resp = Mock(status_code=200, text='{"status": true, "url": "http://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1"}')
        http_resp.json.return_value = {
            "status": True,
            "url": "http://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1",
        }
        with patch.object(client, "_get_past_captcha", return_value=http_resp) as get_past:
            url = client._retest_work(Mock(), params)
        self.assertEqual(url, "https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1")
        self.assertIs(get_past.call_args.kwargs["allow_redirects"], False)

        # Untrusted external hosts / lookalikes / non-work paths are rejected.
        for bad_url in (
            "http://evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "https://evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "https://mooc1.chaoxing.com.evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "//evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "https://mooc1.chaoxing.com/other/evil?redo=1",
            "http://mooc1.chaoxing.com:80/mooc-ans/work/doHomeWorkNew?redo=1",
        ):
            with self.subTest(bad_url=bad_url):
                bad_resp = Mock(status_code=200, text="{}")
                bad_resp.json.return_value = {"status": True, "url": bad_url}
                with patch.object(client, "_get_past_captcha", return_value=bad_resp):
                    self.assertIsNone(client._retest_work(Mock(), params))

    def test_run_failed_quiz_retries_enforces_url_policy_on_redo_url(self):
        tiku = self._make_tiku(auto_retry=True, max_retry=1, answers_fn=lambda q: "A")
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        self.addCleanup(client.close)

        submitted_questions = _sample_questions()[:1]
        submitted_questions[0]["answerField"]["answerq1"] = "A"

        # External / untrusted redo_url is blocked before _fetch_work_page or _post_work_form.
        for bad_redo in (
            "http://evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "https://evil.example/mooc-ans/work/doHomeWorkNew?redo=1",
            "https://mooc1.chaoxing.com/evil/path",
            "http://mooc1.chaoxing.com:80/mooc-ans/work/doHomeWorkNew?redo=1",
        ):
            with self.subTest(bad_redo=bad_redo):
                initial_result = {
                    "submitted": True, "result_status": "confirmed", "score": 30.0,
                    "passed": False, "can_redo": True, "remaining_redos": 1,
                    "redo_url": bad_redo, "has_question_feedback": True,
                    "questions": [{"id": "q1", "status": "wrong", "my_answer": "A"}],
                }
                with patch.object(client, "_fetch_work_page") as fetch_work, \
                        patch.object(client, "_post_work_form") as post_form:
                    out = client._run_failed_quiz_retries(
                        Mock(),
                        {"courseId": "1", "clazzId": "2", "cpi": "3"},
                        {"jobid": "work-1"},
                        "https://mooc1.chaoxing.com/mooc-ans/api/work",
                        {"workId": "w1"},
                        submitted_questions,
                        initial_result,
                        None,
                    )
                self.assertIs(out, initial_result)
                fetch_work.assert_not_called()
                post_form.assert_not_called()

        # Trusted http:// redo_url is upgraded to https:// before calling _fetch_work_page.
        http_result = {
            "submitted": True, "result_status": "confirmed", "score": 30.0,
            "passed": False, "can_redo": True, "remaining_redos": 1,
            "redo_url": "http://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1",
            "has_question_feedback": True,
            "questions": [{"id": "q1", "status": "wrong", "my_answer": "A"}],
        }
        with patch.object(client, "_fetch_work_page", return_value=(None, None)) as fetch_work:
            client._run_failed_quiz_retries(
                Mock(),
                {"courseId": "1", "clazzId": "2", "cpi": "3"},
                {"jobid": "work-1"},
                "https://mooc1.chaoxing.com/mooc-ans/api/work",
                {"workId": "w1"},
                submitted_questions,
                http_result,
                None,
            )
        fetch_work.assert_called_once()
        self.assertEqual(
            fetch_work.call_args.args[1],
            "https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1",
        )

    def test_fetch_work_page_rejects_cross_site_302_and_upgrades_trusted_302(self):
        tiku = self._make_tiku(auto_retry=False, answers_fn=lambda q: "A")
        client = Chaoxing(account=Account("offline", "secret"), tiku=tiku)
        self.addCleanup(client.close)

        # Cross-site / untrusted 302 Location must raise ValueError immediately without following.
        for bad_location in (
            "https://evil.example/steal",
            "http://evil.example/mooc-ans/work/doHomeWorkNew",
            "//evil.example/mooc-ans/work/doHomeWorkNew",
            "https://mooc1.chaoxing.com/evil/path",
            "https://passport2.chaoxing.com/login",
        ):
            with self.subTest(bad_location=bad_location):
                redir = Mock(
                    status_code=302,
                    headers={"Location": bad_location},
                    text="",
                    url="https://mooc1.chaoxing.com/mooc-ans/api/work",
                )
                session = Mock()
                session.get.return_value = redir
                with self.assertRaises(ValueError):
                    client._fetch_work_page(
                        session,
                        "https://mooc1.chaoxing.com/mooc-ans/api/work",
                        {"workId": "w1"},
                        None,
                    )
                session.get.assert_called_once()
                self.assertIs(session.get.call_args.kwargs["allow_redirects"], False)
                redir.close.assert_called_once()

        # Trusted http:// 302 Location is upgraded to https:// and followed hop-by-hop.
        trusted_redir = Mock(
            status_code=302,
            headers={"Location": "http://mooc1-2.chaoxing.com/mooc-ans/workHandle/handle?workId=w1"},
            text="",
            url="https://mooc1.chaoxing.com/mooc-ans/api/work",
        )
        ok_page = Mock(
            status_code=200,
            headers={},
            text="<form>quiz</form>",
            url="https://mooc1-2.chaoxing.com/mooc-ans/workHandle/handle?workId=w1",
        )
        session = Mock()
        session.get.side_effect = [trusted_redir, ok_page]
        with patch("api.base.decode_questions_info", return_value={"questions": _sample_questions()[:1]}):
            resp, questions = client._fetch_work_page(
                session,
                "https://mooc1.chaoxing.com/mooc-ans/api/work",
                {"workId": "w1"},
                None,
            )
        self.assertIs(resp, ok_page)
        self.assertEqual(len(questions["questions"]), 1)
        self.assertEqual(session.get.call_count, 2)
        self.assertEqual(
            session.get.call_args_list[1].args[0],
            "https://mooc1-2.chaoxing.com/mooc-ans/workHandle/handle?workId=w1",
        )
        self.assertTrue(all(call.kwargs["allow_redirects"] is False for call in session.get.call_args_list))
        trusted_redir.close.assert_called_once()

        # Unbounded redirect loops on trusted paths are rejected after _MAX_WORK_REDIRECTS hops.
        loop_resps = [
            Mock(
                status_code=302,
                headers={"Location": "/mooc-ans/work/doHomeWorkNew?redo=1"},
                text="",
                url="https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1",
            )
            for _ in range(client._MAX_WORK_REDIRECTS + 1)
        ]
        loop_session = Mock()
        loop_session.get.side_effect = loop_resps
        with self.assertRaisesRegex(ValueError, "重定向次数过多"):
            client._fetch_work_page(
                loop_session,
                "https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1",
                {},
                None,
            )
        self.assertTrue(all(r.close.call_count == 1 for r in loop_resps))


if __name__ == "__main__":
    unittest.main()
