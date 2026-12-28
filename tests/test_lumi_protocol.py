"""Comprehensive tests for Chaoxing protocol & decoding improvements adopted from Kerxs/Lumi."""
from __future__ import annotations

import base64
import io
import json
import re
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from fontTools.ttLib import TTFont

import api.cxsecret_font as cxfont
from api.base import (
    VIDEO_END_CONFIRM_WAITS,
    VIDEO_END_FINAL_WAIT,
    VIDEO_SUSPEND_GUARD_SECONDS,
    Account,
    Chaoxing,
    StudyResult,
    _fill_answers_into_form,
    clamp_watch_elapsed,
    same_card,
)
from api.decode import (
    build_completion_answer_fields,
    decode_course_card,
    decode_homework_page,
    decode_questions_info,
    split_blanks,
)
from api.exceptions import CaptchaNotPassed
from api.homework import (
    HomeworkService,
    apply_solved_answers_to_homework,
)
from api.live import Live, _is_live_finish_success
from api.logger import logger
from api.quiz_retry import QuizRetryState, build_feedback_lines, format_hidden_answer_feedback
from api.work_result import (
    classify_empty_work_page,
    is_captcha_page,
    is_graded_work_page,
    parse_detail,
    refusal_kind,
    status_kind,
)


COURSE = {"courseId": "1001", "clazzId": "2002", "cpi": "3003", "title": "协议测试课程"}
QUIZ_FIXTURES = Path(__file__).resolve().parent / "fixtures" / "quiz"


def _card_page(attachments, **defaults):
    data = {"attachments": attachments, "defaults": defaults}
    return "<script>mArg=" + json.dumps(data, separators=(",", ":")) + ";</script>"


def _response(status=200, text="", url="https://mooc1.chaoxing.com/mooc-ans/api/work", headers=None):
    resp = Mock()
    resp.status_code = status
    resp.text = text
    resp.url = url
    resp.headers = dict(headers or {})
    resp.close = Mock()
    try:
        parsed = json.loads(text) if text else None
    except ValueError:
        parsed = None
    if parsed is not None:
        resp.json.return_value = parsed
    else:
        resp.json.side_effect = ValueError("not json")
    return resp


class VideoProtocolHardeningTests(unittest.TestCase):
    def setUp(self):
        self.client = Chaoxing(account=Account("offline", "secret"), tiku=None)
        self.client.rate_limiter = Mock()
        self.addCleanup(self.client.close)

    def _status_session(self, duration=100, dtoken="tok", card_pages=None):
        status_resp = Mock(
            status_code=200,
            json=Mock(return_value={"status": "success", "duration": duration, "dtoken": dtoken}),
            headers={},
            text="",
            url="https://mooc1.chaoxing.com/ananas/status/obj",
        )
        replies = [status_resp]
        for page in card_pages or []:
            replies.append(
                _response(
                    200,
                    page,
                    url="https://mooc1.chaoxing.com/mooc-ans/knowledge/cards",
                    headers={"Content-Type": "text/html"},
                )
            )
        return SimpleNamespace(get=Mock(side_effect=replies), cookies=[])

    def test_suspend_guard_drops_ticks_over_45_seconds(self):
        self.assertEqual(VIDEO_SUSPEND_GUARD_SECONDS, 45.0)
        self.assertEqual(clamp_watch_elapsed(1.0), 1.0)
        self.assertEqual(clamp_watch_elapsed(20.0), 20.0)
        self.assertEqual(clamp_watch_elapsed(45.0), 45.0)
        self.assertEqual(clamp_watch_elapsed(45.1), 0.0)
        self.assertEqual(clamp_watch_elapsed(600.0), 0.0)
        self.assertEqual(clamp_watch_elapsed(-5.0), 0.0)

    def test_study_video_suspend_tick_does_not_jump_playing_time(self):
        session = self._status_session(duration=100, dtoken="tok")
        job = {
            "name": "lid-close-video",
            "playTime": 10000,
            "objectid": "obj",
            "jobid": "j-lid",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        # Initial last_iter=1000, then OS sleeps 600s (ignored -> play_time stays 10),
        # then normal 10s tick (play_time -> 20), then cancel.
        times = iter([1000.0, 1600.0, 1610.0])
        observed = []
        cancel_count = {"n": 0}

        def progress_cb(_c, _j, cur, total):
            observed.append((cur, total))

        def wait_cancel(sec, _cc):
            cancel_count["n"] += 1
            return cancel_count["n"] >= 2

        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "video_progress_log", return_value=(False, 200)), \
             patch("api.base.time.time", side_effect=lambda: next(times, 1610.0)), \
             patch("api.base._wait_for_cancel", side_effect=wait_cancel), \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {}, 1.0, progress_callback=progress_cb)

        self.assertEqual(res, StudyResult.SKIPPED)
        # Initial=10.0, after 600s lid-close jump MUST stay 10.0, then after 10s normal tick -> 20.0
        self.assertEqual(observed, [(10.0, 100.0), (10.0, 100.0), (20.0, 100.0)])

    def test_end_confirmation_polls_card_state_before_resending_isdrag4(self):
        unpassed_card = _card_page([{"type": "video", "jobid": "j-end", "objectId": "obj", "isPassed": False}])
        passed_card = _card_page([{"type": "video", "jobid": "j-end", "objectId": "obj", "isPassed": True}])
        session = self._status_session(duration=100, dtoken="tok", card_pages=[unpassed_card, passed_card])
        job = {
            "name": "end-confirm-video",
            "playTime": 90000,
            "objectid": "obj",
            "jobid": "j-end",
            "knowledgeid": "k-1",
            "card_num": "0",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        clock = iter([1000.0, 1010.0])
        waits = []

        def fake_wait(sec, _cc):
            waits.append(sec)
            return False

        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "video_progress_log", return_value=(False, 200)) as log, \
             patch("api.base.time.time", side_effect=lambda: next(clock, 1010.0)), \
             patch("api.base._wait_for_cancel", side_effect=fake_wait), \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {"knowledgeid": "k-1"}, 1.0)

        self.assertEqual(res, StudyResult.SUCCESS)
        # Only ONE isdrag=4 was sent because the 2nd read-only card check confirmed completion!
        finish_calls = [c for c in log.call_args_list if c.kwargs.get("_isdrag") == 4]
        self.assertEqual(len(finish_calls), 1)
        # Escalating waits: 1s loop tick + 3s + 6s
        self.assertIn(VIDEO_END_CONFIRM_WAITS[0], waits)
        self.assertIn(VIDEO_END_CONFIRM_WAITS[1], waits)
        self.assertNotIn(VIDEO_END_CONFIRM_WAITS[2], waits)

    def test_end_confirmation_sends_at_most_one_retry_isdrag4_and_final_card_check(self):
        unpassed_card = _card_page([{"type": "video", "jobid": "j-end2", "isPassed": False}])
        passed_card = _card_page([{"type": "video", "jobid": "j-end2", "isPassed": True}])
        session = self._status_session(
            duration=100,
            dtoken="tok",
            card_pages=[unpassed_card, unpassed_card, unpassed_card, passed_card],
        )
        job = {
            "name": "end-retry-video",
            "playTime": 90000,
            "objectid": "obj",
            "jobid": "j-end2",
            "knowledgeid": "k-1",
            "card_num": "0",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        clock = iter([1000.0, 1010.0])
        waits = []
        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "video_progress_log", return_value=(False, 200)) as log, \
             patch("api.base.time.time", side_effect=lambda: next(clock, 1010.0)), \
             patch("api.base._wait_for_cancel", side_effect=lambda s, _cc: (waits.append(s) or False)), \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {"knowledgeid": "k-1"}, 1.0)

        self.assertEqual(res, StudyResult.SUCCESS)
        finish_calls = [c for c in log.call_args_list if c.kwargs.get("_isdrag") == 4]
        self.assertEqual(len(finish_calls), 2)
        self.assertEqual(waits[1:], list(VIDEO_END_CONFIRM_WAITS) + [VIDEO_END_FINAL_WAIT])

    def test_near_end_already_recorded_video_checks_card_sends_one_isdrag4_then_resets_to_zero(self):
        unpassed_card = _card_page([{"type": "video", "jobid": "j-near", "isPassed": False}])
        session = self._status_session(duration=100, dtoken="tok", card_pages=[unpassed_card])
        job = {
            "name": "near-end-video",
            "playTime": 97000,  # 97s >= 100 - 5
            "objectid": "obj",
            "jobid": "j-near",
            "knowledgeid": "k-1",
            "card_num": "0",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        # 1st call (97s, isdrag=3) -> False; 2nd call (100s, isdrag=4) -> False;
        # reset to 0s: 3rd call (0s, isdrag=3) -> True (exits cleanly to prove reset happened)
        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(
                 self.client,
                 "video_progress_log",
                 side_effect=[(False, 200), (False, 200), (True, 200)],
             ) as log, \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {"knowledgeid": "k-1"}, 1.0)

        self.assertEqual(res, StudyResult.SUCCESS)
        calls = [(c.args[6], c.kwargs.get("_isdrag")) for c in log.call_args_list]
        self.assertEqual(calls, [(97, 3), (100, 4), (0, 3)])

    def test_near_end_already_recorded_video_completes_immediately_when_card_passed(self):
        passed_card = _card_page([{"type": "video", "jobid": "j-near-ok", "isPassed": True}])
        session = self._status_session(duration=100, dtoken="tok", card_pages=[passed_card])
        job = {
            "name": "near-end-passed",
            "playTime": 96000,
            "objectid": "obj",
            "jobid": "j-near-ok",
            "knowledgeid": "k-1",
            "card_num": "0",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "video_progress_log", return_value=(False, 200)) as log, \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {"knowledgeid": "k-1"}, 1.0)

        self.assertEqual(res, StudyResult.SUCCESS)
        # Only initial isdrag=3 was sent; card_passed confirmed completion without extra isdrag=4!
        self.assertEqual(log.call_count, 1)
        self.assertEqual(log.call_args.kwargs.get("_isdrag"), 3)

    def test_403_recovery_rejects_missing_or_invalid_dtoken_and_duration_instead_of_reusing_stale(self):
        bad_metas = [
            None,
            {},
            {"status": "success"},
            {"dtoken": "", "duration": 200},
            {"dtoken": "new-tok", "duration": None},
            {"dtoken": "new-tok", "duration": 0},
            {"dtoken": "new-tok", "duration": "not-a-number"},
        ]
        for bad_meta in bad_metas:
            with self.subTest(bad_meta=bad_meta):
                session = self._status_session(duration=100, dtoken="old-tok")
                job = {
                    "name": "v-403",
                    "playTime": 20000,
                    "objectid": "obj",
                    "jobid": "j-403",
                    "otherinfo": "nodeId_1",
                    "rt": "0.9",
                }
                with patch.object(self.client.session_manager, "get_session", return_value=session), \
                     patch.object(self.client, "video_progress_log", return_value=(False, 403)) as log, \
                     patch.object(self.client, "_recover_after_forbidden", return_value=bad_meta), \
                     patch("api.base._wait_for_cancel", return_value=False), \
                     patch("api.base._open_progress", return_value=Mock()):
                    res = self.client.study_video(COURSE, job, {}, 1.0)
                self.assertEqual(res, StudyResult.ERROR)
                self.assertEqual(log.call_count, 1)

    def test_403_recovery_handles_invalid_playtime_gracefully_without_crashing(self):
        session = self._status_session(duration=100, dtoken="old-tok")
        job = {
            "name": "v-403-pt",
            "playTime": 25000,
            "objectid": "obj",
            "jobid": "j-403-pt",
            "otherinfo": "nodeId_1",
            "rt": "0.9",
        }
        with patch.object(self.client.session_manager, "get_session", return_value=session), \
             patch.object(self.client, "video_progress_log", side_effect=[(False, 403), (True, 200)]) as log, \
             patch.object(
                 self.client,
                 "_recover_after_forbidden",
                 return_value={"dtoken": "fresh-tok", "duration": 200, "playTime": "invalid"},
             ), \
             patch("api.base._wait_for_cancel", return_value=False), \
             patch("api.base._open_progress", return_value=Mock()):
            res = self.client.study_video(COURSE, job, {}, 1.0)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertEqual(log.call_args_list[1].args[4], "fresh-tok")
        self.assertEqual(log.call_args_list[1].args[5], 200)
        self.assertEqual(log.call_args_list[1].args[6], 25)

    def test_same_card_matching_never_matches_empty_ids(self):
        self.assertTrue(same_card({"jobid": "a1"}, {"jobid": "a1"}))
        self.assertFalse(same_card({"jobid": "a2"}, {"jobid": "a1"}))
        self.assertTrue(same_card({"id": 77, "property": {"_jobid": "live-9", "liveId": 555}}, {"jobid": "77"}))
        self.assertTrue(same_card({"property": {"liveId": 555}}, {"jobid": "x", "liveId": "555"}))
        self.assertFalse(same_card({"jobid": ""}, {"jobid": ""}))
        self.assertFalse(same_card({}, {"type": "live"}))


class FontCmapAndDiagnosticsTests(unittest.TestCase):
    def _extract_fixture_ttf_bytes(self) -> bytes:
        html = (QUIZ_FIXTURES / "cxsecret_encrypted.html").read_text(encoding="utf-8")
        match = re.search(r"base64,([A-Za-z0-9+/=\s]+)'", html)
        assert match is not None
        return base64.b64decode(match.group(1))

    def _make_nameless_post_format3_ttf(self, ttf_bytes: bytes) -> bytes:
        with TTFont(io.BytesIO(ttf_bytes)) as font:
            font["post"].formatType = 3.0
            buf = io.BytesIO()
            font.save(buf)
            return buf.getvalue()

    def _make_arbitrary_glyph_names_ttf(self, ttf_bytes: bytes) -> bytes:
        with TTFont(io.BytesIO(ttf_bytes)) as font:
            rename_map = {}
            new_order = []
            for idx, name in enumerate(font.getGlyphOrder()):
                if name == ".notdef":
                    new_order.append(name)
                    continue
                alias = f"glyph_{idx:03d}"
                rename_map[name] = alias
                new_order.append(alias)
            glyf = font["glyf"]
            glyf.glyphs = {rename_map.get(k, k): v for k, v in glyf.glyphs.items()}
            hmtx = font["hmtx"]
            hmtx.metrics = {rename_map.get(k, k): v for k, v in hmtx.metrics.items()}
            for sub in font["cmap"].tables:
                sub.cmap = {cp: rename_map.get(g, g) for cp, g in sub.cmap.items()}
            font.setGlyphOrder(new_order)
            font["post"].formatType = 2.0
            font["post"].extraNames = []
            font["post"].mapping = {}
            buf = io.BytesIO()
            font.save(buf)
            return buf.getvalue()

    def test_font2map_decodes_post_format3_and_non_uni_named_fonts_via_unicode_cmap(self):
        named_ttf = self._extract_fixture_ttf_bytes()
        post3_ttf = self._make_nameless_post_format3_ttf(named_ttf)
        non_uni_ttf = self._make_arbitrary_glyph_names_ttf(named_ttf)

        with TTFont(io.BytesIO(post3_ttf)) as font:
            self.assertEqual(font["post"].formatType, 3.0)
        with TTFont(io.BytesIO(non_uni_ttf)) as font:
            self.assertFalse(any(name.startswith("uni") for name in font.getGlyphOrder()))

        stub_dao = SimpleNamespace(
            find_char=lambda h: {
                "6a32f9b9a15fabadb5925c387aab3103": "uni8BA1",  # 计
                "dfc29a9a224aa2d5810152166bf2abe5": "uni7B97",  # 算
                "be52f79f421f5c7d1d8533223f899455": "uni673A",  # 机
                "c556db7d032fa17828b7cc3fab9d3c8a": "uni2F08",  # ⼈ (Kangxi radical -> 人)
            }.get(h)
        )
        with patch.object(cxfont, "font_hash_dao", return_value=stub_dao):
            named_map = cxfont.font2map(io.BytesIO(named_ttf))
            for variant_name, ttf_data in (("post3", post3_ttf), ("non_uni", non_uni_ttf)):
                with self.subTest(variant=variant_name):
                    variant_map = cxfont.font2map(io.BytesIO(ttf_data))
                    self.assertEqual(variant_map, named_map)
                    self.assertEqual(cxfont.decrypt(variant_map, "一丁丂七"), "计算机人")

    def test_kangxi_radical_translation_helper(self):
        self.assertEqual(cxfont.translate_kx("⼈⼯⽟⻢⺠"), "人工玉马民")

    def test_font_map_diagnostics_warns_only_when_undecoded_cjk_gt_zero(self):
        stub_all_known = SimpleNamespace(find_char=lambda h: "uni4E00" if h in {"h1", "h2"} else None)
        stub_partial = SimpleNamespace(find_char=lambda h: "uni4E00" if h == "h1" else None)

        stream = io.StringIO()
        sink_id = logger.add(stream, level="DEBUG")
        try:
            total, unknown = cxfont.report_font_map_diagnostics({"uni4E00": "h1", "uni4E01": "h2"}, dao=stub_all_known)
            self.assertEqual((total, unknown), (2, 0))
            logger.complete()
            out_ok = stream.getvalue()
            self.assertIn("全部还原", out_ok)
            self.assertNotIn("WARNING", out_ok)

            stream.truncate(0)
            stream.seek(0)
            total2, unknown2 = cxfont.report_font_map_diagnostics({"uni4E00": "h1", "uni4E01": "h2"}, dao=stub_partial)
            self.assertEqual((total2, unknown2), (2, 1))
            logger.complete()
            out_warn = stream.getvalue()
            self.assertIn("WARNING", out_warn)
            self.assertIn("1 个没能还原", out_warn)
        finally:
            logger.remove(sink_id)


class MultiBlankAndCardDecodeTests(unittest.TestCase):
    def test_split_blanks_separator_strength_hierarchy(self):
        # Single blank keeps everything intact
        self.assertEqual(split_blanks("1,000; C#, F#", 1), ["1,000; C#, F#"])
        # Semicolon beats comma ("1,000；2,000")
        self.assertEqual(split_blanks("1,000；2,000", 2), ["1,000", "2,000"])
        self.assertEqual(split_blanks("1,000\n2,000", 2), ["1,000", "2,000"])
        # Pipe beats comma
        self.assertEqual(split_blanks("a, b | c, d", 2), ["a, b", "c, d"])
        # Wide gap (2+ spaces) beats single space
        self.assertEqual(split_blanks("New York  Los Angeles", 2), ["New York", "Los Angeles"])
        # "C#, F#" does not split on '#' because '#' belongs to the word
        self.assertEqual(split_blanks("C#, F#", 2), ["C#", "F#"])
        self.assertEqual(split_blanks("C#，F#", 2), ["C#", "F#"])
        # "New York" is NOT mangled on a single space
        self.assertEqual(split_blanks("New York", 2), ["New York", ""])
        # Chinese words separated by single space split cleanly
        self.assertEqual(split_blanks("北京 上海", 2), ["北京", "上海"])
        # Hash delimiter works when it is a separator
        self.assertEqual(split_blanks("甲###乙", 2), ["甲", "乙"])
        self.assertEqual(split_blanks("甲#乙", 2), ["甲", "乙"])
        # Enumeration comma '、' works as weakest fallback
        self.assertEqual(split_blanks("春、夏、秋", 3), ["春", "夏", "秋"])

    def test_completion_submission_populates_answer_editor_and_tiankongsize(self):
        html = """
        <form id="submitForm">
          <input type="hidden" name="tiankongsize701" value="2">
          <div class="singleQuesId" data="701">
            <div class="TiMu" data="2"></div>
            <div class="Zy_TItle">请填写两种数字：___ 和 ___</div>
            <input type="hidden" name="answer701" value="">
            <input type="hidden" name="answertype701" value="2">
          </div>
        </form>
        """
        parsed = decode_questions_info(html)
        self.assertEqual(len(parsed["questions"]), 1)
        q = parsed["questions"][0]
        self.assertEqual(q["blankCount"], 2)

        client = Chaoxing(account=Account("u", "p"), tiku=Mock(true_list=(), false_list=()))
        self.addCleanup(client.close)
        found = client._apply_work_answer(q, "1,000；2,000", html)
        self.assertTrue(found)

        _fill_answers_into_form(parsed, is_save=False)
        self.assertEqual(parsed["answerEditor7011"], "1,000")
        self.assertEqual(parsed["answerEditor7012"], "2,000")
        self.assertEqual(parsed["tiankongsize701"], "2")

        # Also check helper directly for single blank
        self.assertEqual(
            build_completion_answer_fields({"id": "801", "type": "completion"}, "only one"),
            {"answerEditor8011": "only one", "tiankongsize801": "1"},
        )

    def test_decode_course_card_tags_no_job_workid_cards_with_flag(self):
        cards = [
            {"type": "workid", "job": True, "jobid": "work-with-job"},
            {"type": "workid", "property": {"_jobid": "work-no-job", "workid": "999"}},
            {"type": "workid", "property": {"workid": "888"}},
        ]
        pending, _ = decode_course_card(_card_page(cards))
        self.assertEqual(len(pending), 3)
        self.assertEqual(pending[0]["jobid"], "work-with-job")
        self.assertNotIn("_no_job", pending[0])
        self.assertEqual(pending[1]["jobid"], "work-no-job")
        self.assertTrue(pending[1]["_no_job"])
        self.assertEqual(pending[2]["jobid"], "888")
        self.assertTrue(pending[2]["_no_job"])


class WorkClassificationAndIconRetryTests(unittest.TestCase):
    def test_page_and_refusal_classifiers(self):
        self.assertTrue(is_captcha_page("https://mooc1.chaoxing.com/antispiderShowVerify.ac", ""))
        self.assertTrue(is_captcha_page("https://mooc1.chaoxing.com/work", '<form action="/html/processVerify.ac">'))
        self.assertFalse(is_captcha_page("https://mooc1.chaoxing.com/work", "<form>ok</form>"))

        graded_html = '<div class="myAnswerBx"><span class="marking_dui"></span></div>'
        fillable_html = '<div class="myAnswerBx"><input name="answer101" value=""></div>'
        self.assertTrue(is_graded_work_page("https://mooc1.chaoxing.com/work/selectWorkQuestionYiPiYue?id=1", ""))
        self.assertTrue(is_graded_work_page("https://mooc1.chaoxing.com/work/view", graded_html))
        self.assertFalse(is_graded_work_page("https://mooc1.chaoxing.com/work/do", fillable_html))

        self.assertEqual(classify_empty_work_page(200, "<div>已提交，待批阅</div>"), "submitted")
        self.assertEqual(classify_empty_work_page(200, "<div>该作业已截止</div>"), "closed")
        self.assertEqual(classify_empty_work_page(200, "<div>空白页面</div>"), "empty")
        self.assertEqual(classify_empty_work_page(500, "<div>已提交</div>"), "")

        self.assertEqual(refusal_kind("登录已过期，请重新登录"), "login")
        self.assertEqual(refusal_kind("请求太频繁，请稍后再试"), "busy")
        self.assertEqual(refusal_kind("作业已过期，无法提交"), "closed")
        self.assertEqual(refusal_kind("没有作答机会"), "closed")
        self.assertEqual(refusal_kind("重做次数已用完"), "closed")
        self.assertEqual(refusal_kind("请勿重复提交"), "submitted")
        self.assertEqual(refusal_kind("需要进行人脸识别验证"), "verify")
        self.assertEqual(refusal_kind("您不在班级内，无权限"), "access")
        self.assertEqual(refusal_kind("参数无效"), "param")
        self.assertEqual(refusal_kind("未知服务端异常"), "other")

        self.assertEqual(status_kind(401), "http401")
        self.assertEqual(status_kind(403), "http403")
        self.assertEqual(status_kind(429), "http429")
        self.assertEqual(status_kind(503), "http5xx")

    def test_fetch_work_page_skips_graded_closed_and_backs_off_captcha(self):
        client = Chaoxing(account=Account("offline", "secret"), tiku=Mock(DISABLE=False))
        self.addCleanup(client.close)

        # 1. Graded page returns immediately without retrying
        session = Mock()
        session.get.return_value = _response(
            200,
            '<div class="myAnswerBx"><span class="marking_dui"></span></div>',
            url="https://mooc1.chaoxing.com/mooc-ans/work/selectWorkQuestionYiPiYue?id=1",
        )
        _, parsed = client._fetch_work_page(session, "https://mooc1.chaoxing.com/mooc-ans/api/work", {}, None)
        self.assertEqual(parsed["submitted_status"], "已批阅")
        self.assertEqual(session.get.call_count, 1)

        # 2. Closed empty work page raises PermissionError immediately (no 3x retries)
        session2 = Mock()
        session2.get.return_value = _response(200, "<div>该章节测验已截止</div>")
        with self.assertRaises(PermissionError):
            client._fetch_work_page(session2, "https://mooc1.chaoxing.com/mooc-ans/api/work", {}, None)
        self.assertEqual(session2.get.call_count, 1)

        # 3. Captcha URL backs off cleanly and raises CaptchaNotPassed
        session3 = Mock()
        session3.get.return_value = _response(
            200,
            "<html>verify</html>",
            url="https://mooc1.chaoxing.com/antispiderShowVerify.ac",
        )
        waits = []
        with patch("api.base._wait_for_cancel", side_effect=lambda s, _cc: (waits.append(s) or False)):
            with self.assertRaises(CaptchaNotPassed):
                client._fetch_work_page(session3, "https://mooc1.chaoxing.com/mooc-ans/api/work", {}, None, max_retries=2)
        self.assertEqual(session3.get.call_count, 2)
        self.assertEqual(waits, [3.0])

    def test_post_work_form_classifies_closed_and_submitted_as_skipped(self):
        for msg in ("作业已截止", "作答次数已用完", "没有作答机会", "请勿重复提交"):
            with self.subTest(msg=msg):
                sess = Mock()
                sess.post.return_value = _response(200, json.dumps({"status": False, "msg": msg}))
                ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""})
                self.assertFalse(ok)
                self.assertEqual(terminal, StudyResult.SKIPPED)

    def test_icon_only_graded_detail_and_quiz_retry_hidden_answer_feedback(self):
        # Chaoxing hides "正确答案" and only shows marking_dui / marking_cuo / marking_bandui icons.
        detail_html = """
        <div class="TiMu singleQuesId" data="q1">
            <div class="newAnswerBx"><span class="marking_dui"></span><div class="answerCon">我的答案：A</div></div>
        </div>
        <div class="TiMu singleQuesId" data="q2">
            <div class="newAnswerBx"><span class="marking_cuo"></span><div class="answerCon">我的答案：B</div></div>
        </div>
        <div class="TiMu singleQuesId" data="q3">
            <div class="newAnswerBx"><span class="marking_bandui"></span><div class="answerCon">我的答案：AB</div></div>
        </div>
        <div class="TiMu singleQuesId" data="q4">
            <div class="newAnswerBx"><span class="marking_cuo"></span><div class="answerCon">我的答案：旧答案</div></div>
        </div>
        """
        rows = parse_detail(detail_html)
        self.assertEqual([r["parse_ok"] for r in rows], [True, True, True, True])
        self.assertEqual([r["status"] for r in rows], ["right", "wrong", "half", "wrong"])
        self.assertEqual([r["correct"] for r in rows], [True, False, False, False])
        self.assertTrue(all(r["correct_answer"] is None for r in rows))

        questions = [
            {"id": "q1", "title": "单选1", "type": "single", "options": "A. 1\nB. 2", "answerField": {"answerq1": "A"}},
            {"id": "q2", "title": "单选2", "type": "single", "options": "A. 1\nB. 2\nC. 3", "answerField": {"answerq2": "B"}},
            {"id": "q3", "title": "多选3", "type": "multiple", "options": "A. 1\nB. 2\nC. 3", "answerField": {"answerq3": "AB"}},
            {"id": "q4", "title": "填空4", "type": "completion", "options": "", "answerField": {"answerq4": "旧答案"}},
        ]
        state = QuizRetryState()
        state.record_submission(questions)
        state.apply_feedback(questions, rows)

        self.assertEqual(state.locked_right, {"q1": "A"})
        c_q2 = state.build_constraint_for(questions[1])
        self.assertIn("上次答案 B（判为错误，正确答案未公布，请换一个答案）", c_q2["hint"])
        self.assertIn("B", c_q2["exclude"])

        c_q4 = state.build_constraint_for(questions[3])
        self.assertIsNotNone(c_q4)
        self.assertEqual(c_q4["hint"], "上次答案 旧答案（判为错误，正确答案未公布，请换一个答案）")

        lines = build_feedback_lines(questions, rows)
        self.assertEqual(len(lines), 3)
        self.assertIn("上次答案 B（判为错误，正确答案未公布，请换一个答案）", lines[0])
        self.assertIn("上次答案 旧答案（判为错误，正确答案未公布，请换一个答案）", lines[2])
        self.assertEqual(
            format_hidden_answer_feedback("X", "wrong"),
            "上次答案 X（判为错误，正确答案未公布，请换一个答案）",
        )


class LiveAndHomeworkSafetyTests(unittest.TestCase):
    def test_live_heartbeat_accepted_both_plain_and_json_and_rejects_accepted_false(self):
        self.assertTrue(_is_live_finish_success("@success"))
        self.assertTrue(_is_live_finish_success('{"result":1,"legacy":"@success","data":{"accepted":true}}'))
        self.assertFalse(_is_live_finish_success('{"result":1,"legacy":"@success","data":{"accepted":false}}'))
        self.assertFalse(_is_live_finish_success('{"result":1,"data":{"accepted":false}}'))
        self.assertFalse(_is_live_finish_success("error"))

        live = Live(
            {"property": {"streamName": "S1", "vdoid": "V1", "liveId": "L1", "_jobid": "J1"}},
            {"userid": "U1", "clazzId": "C1", "knowledgeid": "K1"},
            "CO1",
            Mock(),
        )
        live.session.get.return_value = _response(
            200,
            '{"result":1,"legacy":"@success","data":{"accepted":true}}',
        )
        self.assertTrue(live.do_finish())

        live.session.get.return_value = _response(
            200,
            '{"result":1,"legacy":"@success","data":{"accepted":false}}',
        )
        self.assertFalse(live.do_finish())

    def test_homework_never_guesses_and_never_overwrites_draft_when_found_is_zero(self):
        dowork_html = """
        <form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb" method="post">
          <input type="hidden" name="courseId" value="1001">
          <div class="questionLi singleQuesId" data="901" typename="单选题">
            <h3 class="mark_name">1. <span class="colorShallow">(单选题)</span>测试单选题</h3>
            <div class="stem_answer">
              <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">甲</div></div>
              <div class="answerBg"><span class="num_option" data="B">B</span><div class="answer_p">乙</div></div>
            </div>
            <input type="hidden" name="answertype901" value="0">
            <input type="hidden" name="answer901" value="A">
          </div>
        </form>
        """
        session = MagicMock()
        session.get.return_value = _response(
            200,
            dowork_html,
            url="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=1001&classId=2002&workId=501",
        )
        chaoxing = MagicMock()
        chaoxing.session_manager.get_session.return_value = session

        empty_tiku = MagicMock()
        empty_tiku.DISABLE = False
        empty_tiku.SUPPORTS_BATCH_QUERY = False
        empty_tiku.query.return_value = None
        empty_tiku.SUBMIT_MODE = "auto"
        empty_tiku.COVER_RATE = 0.0

        svc = HomeworkService(
            chaoxing,
            tiku_config={"submit": "auto", "cover_rate": 0.0},
            tiku_factory=lambda _cfg: empty_tiku,
        )
        result = svc.solve_and_save_homework(
            COURSE,
            {
                "id": "hw-zero",
                "title": "零命中作业",
                "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=1001&classId=2002&workId=501",
                "doable": True,
            },
        )
        self.assertFalse(result["saved"])
        self.assertFalse(result["submitted"])
        self.assertEqual(result["solved_count"], 0)
        # MUST NOT POST anything when found == 0 (preserves existing draft "A" and never submits random guesses!)
        session.post.assert_not_called()

    def test_homework_completion_uses_split_blanks_and_sets_tiankongsize(self):
        dowork_html = """
        <form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb" method="post">
          <div class="questionLi singleQuesId" data="902" typename="填空题">
            <h3 class="mark_name">1. <span class="colorShallow">(填空题)</span>写出两种语言</h3>
            <input type="hidden" name="answertype902" value="2">
            <textarea name="answerEditor9021"></textarea>
            <textarea name="answerEditor9022"></textarea>
          </div>
        </form>
        """
        parsed = decode_homework_page(dowork_html)
        updates, summary = apply_solved_answers_to_homework(parsed, {0: "C#, F#"}, {0: {"source": "ai"}})
        self.assertEqual(summary["solved_count"], 1)
        self.assertEqual(updates["answerEditor9021"], "C#")
        self.assertEqual(updates["answerEditor9022"], "F#")
        self.assertEqual(updates["tiankongsize902"], "2")


if __name__ == "__main__":
    unittest.main()
