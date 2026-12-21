"""Regression tests for ported upstream Samueli924/chaoxing fixes (#657, #643/#614, #604/#642, #589/#598)."""
from __future__ import annotations

import io
import json
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

import requests

import main
from api.ai import llm as ai_llm
from api.ai.batch_solver import solve_text_batch
from api.ai.engine import AIEngine
from api.ai.llm import ModelCallResult, effective_answer_text
from api.ai.prompts import extract_batch_answers_from_output
from api.ai.voting import call_model_with_correction
from api.answer_check import match_answer
from api.base import Account, Chaoxing, StudyResult
from api.decode import decode_course_card
from api.exceptions import InputFormatError
from api.study_runner import ChapterResult, filter_courses, process_chapter


def _card_page(attachments, **defaults):
    data = {"attachments": attachments, "defaults": defaults}
    return "<script>mArg=" + json.dumps(data, separators=(",", ":")) + ";</script>"


class WorkCardFalseFinishedTests(unittest.TestCase):
    """#657: workid without job field & unreliable chapter has_finished flag."""

    def test_workid_card_without_job_field_extracts_property_jobid_or_workid(self):
        cards = [
            {
                "type": "workid",
                "otherInfo": "nodeId_1&courseId=99",
                "mid": "m1",
                "enc": "e1",
                "aid": "a1",
                "property": {"_jobid": "work-123", "workid": "123"},
            },
            {
                "type": "workid",
                "property": {"workid": "456"},
            },
            {
                "type": "workid",
                "property": {},
            },
        ]
        pending, info = decode_course_card(_card_page(cards))
        self.assertEqual([j["jobid"] for j in pending], ["work-123", "456"])
        self.assertEqual(pending[0]["otherinfo"], "nodeId_1")
        self.assertEqual(info["passed_jobs"], [])

    def test_passed_workid_card_without_top_level_jobid_preserves_identity(self):
        card = {
            "type": "workid",
            "property": {"_jobid": "work-789", "workid": "789"},
            "isPassed": True,
        }
        pending, info = decode_course_card(_card_page([card]))
        self.assertEqual(pending, [])
        self.assertEqual(info["passed_jobs"], [{"type": "workid", "jobid": "work-789"}])

    def test_process_chapter_runs_pending_work_even_when_has_finished_is_true(self):
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1", "title": "Course"}
        chapter = {"id": "ch1", "title": "Ch 1", "has_finished": True, "jobCount": 1}
        work_job = {"type": "workid", "jobid": "work-123"}
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=([work_job], {})),
        )
        done = Mock()
        with patch("api.study_runner.process_job", return_value=StudyResult.SUCCESS) as run_job:
            res = process_chapter(client, course, chapter, 1.0, {"chapter_done_callback": done})
        self.assertEqual(res, ChapterResult.SUCCESS)
        client.get_job_list.assert_called_once()
        run_job.assert_called_once()
        done.assert_called_once_with(course, chapter)

    def test_process_chapter_with_has_finished_and_no_jobs_returns_success(self):
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1", "title": "Course"}
        chapter = {"id": "ch1", "title": "Ch 1", "has_finished": True, "jobCount": 1}
        client = SimpleNamespace(
            rate_limiter=Mock(),
            get_job_list=Mock(return_value=([], {})),
        )
        res = process_chapter(client, course, chapter, 1.0, {})
        self.assertEqual(res, ChapterResult.SUCCESS)
        self.assertEqual(chapter["_task_stats"]["completed"], 1)


class ThinkingModelFallbackTests(unittest.TestCase):
    """#643 & #614: fallback to reasoning_content when content is empty."""

    def test_effective_answer_text_prefers_content_then_reasoning(self):
        self.assertEqual(
            effective_answer_text(ModelCallResult(content="正答", reasoning="思考")),
            "正答",
        )
        self.assertEqual(
            effective_answer_text(ModelCallResult(content="   ", reasoning='思考...\n{"answer":"A"}')),
            '思考...\n{"answer":"A"}',
        )

    def test_call_model_with_correction_parses_reasoning_when_content_empty(self):
        res_obj = ModelCallResult(
            content="",
            reasoning='先分析选项，最终结论：{"answer":"苹果"}',
            model_id="r1",
            model_name="R1",
        )
        q_info = {"type": "single", "title": "选哪个", "options": "A. 苹果\nB. 香蕉"}
        _, ans, ok, err, retries = call_model_with_correction(
            {"id": "p"},
            {"id": "m"},
            [{"role": "user", "content": "q"}],
            q_info=q_info,
            validator=lambda a, _q: (a == "苹果", ""),
            timeout=10,
            retry_count=0,
            llm_caller=lambda *args, **kwargs: res_obj,
        )
        self.assertTrue(ok, err)
        self.assertEqual(ans, "苹果")
        self.assertEqual(retries, 0)

    def test_extract_batch_answers_handles_reasoning_with_earlier_brackets(self):
        reasoning = (
            "推理过程：[题目1] 分析选项[A]和[B]，结论如下：\n"
            '[{"id": "1", "answer": "苹果"}, {"id": "2", "answer": "正确"}]'
        )
        items, err = extract_batch_answers_from_output(reasoning)
        self.assertEqual(err, "")
        self.assertEqual(items, [{"id": "1", "answer": "苹果"}, {"id": "2", "answer": "正确"}])

    def test_solve_text_batch_parses_reasoning_when_content_empty(self):
        res_obj = ModelCallResult(
            content="",
            reasoning='[分析] 第1题选苹果。\n[{"id":"q1","answer":"苹果"}]',
            model_id="r1",
            model_name="R1",
            platform_name="Test",
        )
        batch = {
            "material": "",
            "items": [{
                "index": 0,
                "q_info": {"type": "single", "title": "题目", "options": "A. 苹果\nB. 香蕉"},
                "title": "题目",
                "options_text": "A. 苹果\nB. 香蕉",
                "qtype": "single",
                "material": "",
                "constraint": None,
            }],
        }
        resolved, _, err = solve_text_batch(
            batch,
            {"id": "p", "displayName": "P"},
            {"id": "m", "displayName": "M"},
            timeout=10,
            retry_count=0,
            max_batch_retries=0,
            llm_caller=lambda *args, **kwargs: res_obj,
        )
        self.assertEqual(err, "")
        self.assertEqual(resolved, {"0": "苹果"})

    def test_same_question_check_falls_back_to_reasoning(self):
        fake_db = Mock()
        fake_db.find_exact_local_match.return_value = None
        fake_db.find_similar_candidates.return_value = [
            {"id": 42, "question": "什么是HTTP", "options": "", "answer": "协议"}
        ]
        fake_cfg_store = Mock()
        fake_cfg_store.resolve_text_models.return_value = [({"id": "p"}, {"id": "m"})]
        engine = AIEngine(db=fake_db, config_store=fake_cfg_store)
        res_obj = ModelCallResult(content="", reasoning='判断一致：{"same":true,"matched_id":42}')
        with patch("api.ai.engine.call_model", return_value=res_obj):
            matched, status = engine.lookup_local(
                {"title": "HTTP是什么", "type": "short"},
                cfg={"engine": {"enableSameQuestionCheck": True, "modelTimeout": 30}},
            )
        self.assertEqual(status, "same_hit")
        self.assertEqual(matched["id"], 42)

    def test_model_connection_accepts_reasoning_only_and_rejects_blank(self):
        platform = {"id": "p", "displayName": "P"}
        model = {"id": "m", "displayName": "M"}
        with patch(
            "api.ai.llm.call_model",
            return_value=ModelCallResult(content="", reasoning="思考完毕：OK", duration_ms=12, model_name="M", platform_name="P"),
        ) as mocked:
            ok_res = ai_llm.test_model_connection(platform, model)
        self.assertTrue(ok_res["ok"])
        self.assertIn("OK", ok_res["reply"])
        self.assertGreaterEqual(mocked.call_args.kwargs["max_tokens"], 256)

        with patch(
            "api.ai.llm.call_model",
            return_value=ModelCallResult(content="", reasoning="", duration_ms=10, model_name="M", platform_name="P"),
        ):
            bad_res = ai_llm.test_model_connection(platform, model)
        self.assertFalse(bad_res["ok"])
        self.assertIn("空响应", bad_res["error"])


class CourseFilterEnhancementTests(unittest.TestCase):
    """#604 & #642: multi-class deduplication and explicit all/* support."""

    def setUp(self):
        self.courses = [
            {"courseId": "1001", "clazzId": "cA", "cpi": "p1", "title": "高数(1班)"},
            {"courseId": "1001", "clazzId": "cB", "cpi": "p2", "title": "高数(2班)"},
            {"courseId": "1001", "clazzId": "cA", "cpi": "p1", "title": "高数(1班重复)"},
            {"courseId": "2002", "clazzId": "cC", "cpi": "p3", "title": "线代"},
        ]

    def test_same_course_id_different_classes_are_both_kept(self):
        selected = filter_courses(self.courses, ["1001"])
        self.assertEqual([(c["courseId"], c["clazzId"]) for c in selected], [("1001", "cA"), ("1001", "cB")])

    def test_explicit_all_and_star_select_all_deduped_courses(self):
        for token in ("all", "ALL", "*"):
            with self.subTest(token=token):
                selected = filter_courses(self.courses, [token])
                self.assertEqual(
                    [(c["courseId"], c["clazzId"]) for c in selected],
                    [("1001", "cA"), ("1001", "cB"), ("2002", "cC")],
                )

    def test_mixing_all_with_course_id_raises(self):
        for bad in (["all", "1001"], ["*", "2002"], ["all", "*"]):
            with self.subTest(bad=bad), self.assertRaises(InputFormatError):
                filter_courses(self.courses, bad)

    def test_unknown_id_error_lists_available_course_ids(self):
        with self.assertRaises(InputFormatError) as ctx:
            filter_courses(self.courses, ["9999"])
        self.assertIn("1001", str(ctx.exception))
        self.assertIn("2002", str(ctx.exception))

    def test_interactive_prints_clazz_id(self):
        buf = io.StringIO()
        with patch("builtins.input", return_value="1001"), redirect_stdout(buf):
            selected = filter_courses(self.courses, None, interactive=True)
        self.assertEqual(len(selected), 2)
        self.assertIn("班级ID: cA", buf.getvalue())
        self.assertIn("班级ID: cB", buf.getvalue())


class VideoAndVariantNormalizationTests(unittest.TestCase):
    """#589 & #598: get_fid fallback, rt cache, isdrag=4 probe, and CJK radical variants."""

    def test_get_fid_defaults_to_1024_when_cookie_missing(self):
        client = Chaoxing(account=Account("u", "p"), tiku=None)
        self.addCleanup(client.close)
        self.assertEqual(client.get_fid(), "1024")
        client.session_manager.set_cookies({"fid": "5555"})
        self.assertEqual(client.get_fid(), "5555")

    def test_video_progress_log_passes_isdrag_and_caches_rt(self):
        client = Chaoxing(account=Account("u", "p"), tiku=None)
        self.addCleanup(client.close)
        client.video_log_limiter = Mock()
        client.session_manager.set_cookies({"_uid": "uid1"})

        resp_403 = requests.Response()
        resp_403.status_code = 403
        resp_403._content = b"forbidden"
        resp_403.url = "https://mooc1.chaoxing.com/log"

        resp_200 = requests.Response()
        resp_200.status_code = 200
        resp_200._content = b'{"isPassed": true}'
        resp_200.url = "https://mooc1.chaoxing.com/log"

        session = Mock()
        session.headers = {}
        session.get.side_effect = [resp_403, resp_200]

        job = {
            "jobid": "j1",
            "objectid": "o1",
            "otherinfo": "nodeId_1",
            "videoFaceCaptureEnc": "",
            "attDuration": "",
            "attDurationEnc": "",
            "rt": "",
        }
        course = {"clazzId": "c1", "courseId": "k1", "cpi": "p1"}
        passed, code = client.video_progress_log(
            session, course, job, {}, "tok", 120, 120, headers={}, _isdrag=4
        )
        self.assertEqual((passed, code), (True, 200))
        self.assertEqual(job["rt"], "1")
        self.assertEqual(session.get.call_args.kwargs["params"]["isdrag"], "4")

    def test_study_video_initial_duration_probe_uses_isdrag_4(self):
        client = Chaoxing(account=Account("u", "p"), tiku=None)
        self.addCleanup(client.close)
        client.rate_limiter = Mock()
        session = SimpleNamespace(
            get=Mock(
                return_value=Mock(
                    status_code=200,
                    json=Mock(return_value={"status": "success", "duration": 60, "dtoken": "dt"}),
                )
            ),
            cookies=[],
        )
        job = {"name": "v", "playTime": 0, "objectid": "o", "jobid": "j", "otherinfo": "n", "rt": "0.9"}
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "video_progress_log", side_effect=[(False, 200), (True, 200)]) as log, \
             patch("api.base._open_progress", return_value=Mock()):
            res = client.study_video(course, job, {}, 1.0)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(log.call_count, 2)
        self.assertEqual(log.call_args_list[1].kwargs.get("_isdrag"), 4)

    def test_cjk_radical_variants_match_regular_characters(self):
        question = {"type": "single", "options": "A. ⻛景如画\nB. ⻔庭若市\nC. ⻋水⻢龙"}
        self.assertEqual(match_answer("风景如画", question).answer, "A")
        self.assertEqual(match_answer("门庭若市", question).answer, "B")
        self.assertEqual(match_answer("车水马龙", question).answer, "C")


if __name__ == "__main__":
    unittest.main()
