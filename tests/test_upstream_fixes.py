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
from api.decode import decode_course_card, decode_questions_info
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
        resolved, failed, _, err = solve_text_batch(
            batch,
            {"id": "p", "displayName": "P"},
            {"id": "m", "displayName": "M"},
            timeout=10,
            retry_count=0,
            max_batch_retries=0,
            llm_caller=lambda *args, **kwargs: res_obj,
        )
        self.assertEqual(err, "")
        self.assertEqual(failed, [])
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

    def test_study_video_reports_current_play_time_first_and_isdrag_4_at_duration(self):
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
        job = {"name": "v", "playTime": 50000, "objectid": "o", "jobid": "j", "otherinfo": "n", "rt": "0.9"}
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        now = iter([100.0, 115.0, 115.0, 120.0, 120.0])
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "video_progress_log", side_effect=[(False, 200), (True, 200)]) as log, \
             patch("api.base.time.time", side_effect=lambda: next(now)), \
             patch("api.base._wait_for_cancel", return_value=False), \
             patch("api.base._open_progress", return_value=Mock()):
            res = client.study_video(course, job, {}, 1.0)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(log.call_count, 2)
        # First report sends current play_time (50s) with _isdrag=3, not duration with _isdrag=4.
        self.assertEqual(log.call_args_list[0].args[6], 50)
        self.assertEqual(log.call_args_list[0].kwargs.get("_isdrag"), 3)
        # Completion report at duration (60s) uses _isdrag=4.
        self.assertEqual(log.call_args_list[1].args[6], 60)
        self.assertEqual(log.call_args_list[1].kwargs.get("_isdrag"), 4)

    def test_video_resume_time_resets_at_end_or_negative_and_keeps_middle(self):
        self.assertEqual(Chaoxing._get_video_resume_time_seconds(0, 120), 0)
        self.assertEqual(Chaoxing._get_video_resume_time_seconds(45500, 120), 45)
        self.assertEqual(Chaoxing._get_video_resume_time_seconds(120000, 120), 0)
        self.assertEqual(Chaoxing._get_video_resume_time_seconds(150000, 120), 0)
        self.assertEqual(Chaoxing._get_video_resume_time_seconds(-5000, 120), 0)

    def test_study_video_resets_play_time_to_zero_when_at_or_past_duration(self):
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
        job = {"name": "v", "playTime": 60000, "objectid": "o", "jobid": "j", "otherinfo": "n", "rt": "0.9"}
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "video_progress_log", return_value=(True, 200)) as log, \
             patch("api.base._open_progress", return_value=Mock()):
            res = client.study_video(course, job, {}, 1.0)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(log.call_count, 1)
        self.assertEqual(log.call_args_list[0].args[6], 0)
        self.assertEqual(log.call_args_list[0].kwargs.get("_isdrag"), 3)

    def test_study_video_403_recovery_normalizes_refreshed_playtime(self):
        client = Chaoxing(account=Account("u", "p"), tiku=None)
        self.addCleanup(client.close)
        client.rate_limiter = Mock()
        session = SimpleNamespace(
            get=Mock(
                return_value=Mock(
                    status_code=200,
                    json=Mock(return_value={"status": "success", "duration": 100, "dtoken": "old"}),
                )
            ),
            cookies=[],
        )
        job = {"name": "v", "playTime": 20000, "objectid": "o", "jobid": "j", "otherinfo": "n", "rt": "0.9"}
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "video_progress_log", side_effect=[(False, 403), (True, 200)]) as log, \
             patch.object(
                 client,
                 "_recover_after_forbidden",
                 return_value={"dtoken": "new", "duration": 100, "playTime": 100000},
             ), \
             patch("api.base._wait_for_cancel", return_value=False), \
             patch("api.base._open_progress", return_value=Mock()):
            res = client.study_video(course, job, {}, 1.0)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(log.call_count, 2)
        self.assertEqual(log.call_args_list[1].args[6], 0)
        self.assertEqual(log.call_args_list[1].kwargs.get("_isdrag"), 3)

    def test_video_progress_log_handles_missing_is_passed_and_non_json(self):
        client = Chaoxing(account=Account("u", "p"), tiku=None)
        self.addCleanup(client.close)
        client.video_log_limiter = Mock()
        client.session_manager.set_cookies({"_uid": "uid1"})

        for rt_val, body in (("0.9", b"{}"), ("", b"{}"), ("0.9", b"<html>not-json</html>")):
            with self.subTest(rt=rt_val, body=body):
                resp = requests.Response()
                resp.status_code = 200
                resp._content = body
                resp.url = "https://mooc1.chaoxing.com/log"
                session = Mock()
                session.headers = {}
                session.get.return_value = resp
                job = {
                    "jobid": "j1",
                    "objectid": "o1",
                    "otherinfo": "nodeId_1",
                    "videoFaceCaptureEnc": "",
                    "attDuration": "",
                    "attDurationEnc": "",
                    "rt": rt_val,
                }
                course = {"clazzId": "c1", "courseId": "k1", "cpi": "p1"}
                passed, code = client.video_progress_log(session, course, job, {}, "tok", 120, 10, headers={})
                self.assertEqual((passed, code), (False, 200))

    def test_cjk_radical_variants_match_regular_characters(self):
        question = {"type": "single", "options": "A. ⻛景如画\nB. ⻔庭若市\nC. ⻋水⻢龙"}
        self.assertEqual(match_answer("风景如画", question).answer, "A")
        self.assertEqual(match_answer("门庭若市", question).answer, "B")
        self.assertEqual(match_answer("车水马龙", question).answer, "C")


class ReadOnlySubmittedWorkTests(unittest.TestCase):
    """#664: detect and skip read-only submitted quiz pages instead of retrying."""

    def test_decode_identifies_scored_graded_and_submitted_readonly_pages(self):
        cases = [
            (
                "已出成绩",
                "<html><body><div>第 1 次作答</div><div>本次成绩： 92.5 分</div></body></html>",
            ),
            (
                "已批阅",
                "<html><body><div class='mark'>我的答案：A</div><div>正确答案：A</div></body></html>",
            ),
            (
                "已提交",
                "<html><body><h3>章节测验</h3><span>已提交，\n  待批阅</span></body></html>",
            ),
        ]
        for expected_status, html in cases:
            with self.subTest(expected_status=expected_status):
                parsed = decode_questions_info(html)
                self.assertEqual(parsed, {"submitted_status": expected_status, "questions": []})

    def test_readonly_and_disabled_controls_still_detected_as_submitted(self):
        html = """
        <html><body>
          <form>
            <div class="singleQuesId" data="1">
              <input type="text" name="answer1" value="A" disabled>
              <textarea name="answer2" readonly>文本</textarea>
              <input type="hidden" name="answer3" value="B">
            </div>
            <div>我的答案：A</div>
            <div>正确答案：A</div>
          </form>
        </body></html>
        """
        parsed = decode_questions_info(html)
        self.assertEqual(parsed, {"submitted_status": "已批阅", "questions": []})

    def test_editable_controls_or_answerwqbid_prevent_false_positive(self):
        editable_with_input = """
        <form>
          <div class="singleQuesId" data="101">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">下列关于“我的答案”与“正确答案”的说法正确的是？</div>
            <ul><li aria-label="A. 选项A选择"></li></ul>
            <input type="radio" name="answer101" value="A">
          </div>
        </form>
        """
        parsed_input = decode_questions_info(editable_with_input)
        self.assertNotIn("submitted_status", parsed_input)
        self.assertEqual(len(parsed_input["questions"]), 1)

        editable_with_wqbid = """
        <form>
          <input type="hidden" name="answerwqbid" value="102,">
          <div class="singleQuesId" data="102">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">本次成绩：100分，我的答案是什么？</div>
            <ul><li aria-label="A. 选项A选择"></li></ul>
          </div>
        </form>
        """
        parsed_wqbid = decode_questions_info(editable_with_wqbid)
        self.assertNotIn("submitted_status", parsed_wqbid)
        self.assertEqual(len(parsed_wqbid["questions"]), 1)

    def test_non_form_non_submitted_page_returns_empty_questions(self):
        parsed = decode_questions_info("<html><body><div>页面加载中</div></body></html>")
        self.assertEqual(parsed, {"questions": []})

    def test_fetch_work_page_and_study_work_skip_readonly_without_retry(self):
        readonly_html = "<html><body><div>第2次作答</div><div>本次成绩:100分</div></body></html>"
        fake_tiku = Mock()
        fake_tiku.DISABLE = False
        client = Chaoxing(account=Account("u", "p"), tiku=fake_tiku)
        self.addCleanup(client.close)

        resp = requests.Response()
        resp.status_code = 200
        resp._content = readonly_html.encode("utf-8")
        resp.url = "https://mooc1.chaoxing.com/mooc-ans/api/work"

        session = Mock()
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        job = {"jobid": "work-123", "enc": "e1"}
        job_info = {"knowledgeid": "k1", "ktoken": "kt1", "cpi": "p1"}

        with patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "_get_past_captcha", return_value=resp) as get_page, \
             patch.object(client, "_post_work_form") as post_form:
            res = client.study_work(course, job, job_info)

        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(get_page.call_count, 1)
        fake_tiku.query.assert_not_called()
        post_form.assert_not_called()

    def test_failed_quiz_retry_stops_when_redo_fetches_readonly_page(self):
        fake_tiku = Mock()
        fake_tiku.AUTO_RETRY_ON_FAIL = True
        fake_tiku.MAX_RETRY_ATTEMPTS = 2
        client = Chaoxing(account=Account("u", "p"), tiku=fake_tiku)
        self.addCleanup(client.close)

        resp = requests.Response()
        resp.status_code = 200
        resp._content = "<html><body><div>我的答案</div><div>正确答案</div></body></html>".encode("utf-8")
        initial_result = {
            "result_status": "confirmed",
            "passed": False,
            "score": 40.0,
            "can_redo": True,
            "remaining_redos": 2,
            "has_question_feedback": True,
            "questions": [{"id": "q1", "is_right": False}],
        }
        submitted_questions = [
            {"id": "q1", "type": "single", "title": "Q1", "options": "A. 1\nB. 2", "answerField": {"answerq1": "A"}}
        ]
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"}
        job = {"jobid": "work-1"}

        with patch.object(
            client,
            "_fetch_work_page",
            return_value=(resp, {"submitted_status": "已批阅", "questions": []}),
        ) as fetch_page, patch.object(client, "_post_work_form") as post_form:
            out = client._run_failed_quiz_retries(
                Mock(),
                course,
                job,
                "https://mooc1.chaoxing.com/mooc-ans/api/work",
                {},
                submitted_questions,
                initial_result,
                None,
            )

        self.assertIs(out, initial_result)
        fetch_page.assert_called_once()
        post_form.assert_not_called()


if __name__ == "__main__":
    unittest.main()
