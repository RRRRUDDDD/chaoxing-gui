"""Tests for Phase 5 pure-Python standalone homework discovery, parsing, solving, and unified submit control."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qsl, urlsplit

import app as web
from api import course_tool_tasks as tasks
from api.homework import (
    DEFAULT_FALSE_LIST,
    DEFAULT_TRUE_LIST,
    FORCED_SAVE_ONLY_PY_FLAG,
    FORCED_SAVE_STATUS,
    SAVE_ONLY_PY_FLAG,
    SAVE_STATUS,
    SUBMIT_PY_FLAG,
    HomeworkService,
    apply_solved_answers_to_homework,
    build_homework_payload,
    build_save_only_payload,
    extract_work_list_target,
    parse_homework_list,
)
from api.decode import decode_homework_page
from api.exceptions import FontDecodeError
from api.task_state import TaskStore


FIXTURES = Path(__file__).parent / "fixtures" / "homework"
QUIZ_FIXTURES = Path(__file__).parent / "fixtures" / "quiz"
COURSE = {"courseId": "200001", "clazzId": "300001", "cpi": "400001", "title": "软件工程测试课"}


class _FakeResponse:
    def __init__(self, text: str, status_code: int = 200, url: str = "https://mooc1.chaoxing.com/"):
        self.text = text
        self.status_code = status_code
        self.url = url
        self.headers = {}

    def close(self):
        pass


class _StubTiku:
    SUPPORTS_BATCH_QUERY = True
    DISABLE = False
    true_list = DEFAULT_TRUE_LIST
    false_list = DEFAULT_FALSE_LIST

    def __init__(self, mapping):
        self.mapping = mapping
        self.last_batch_meta = []
        self.closed = False

    def query_batch(self, questions, *, cancel_check=None):
        answers = []
        self.last_batch_meta = []
        for q in questions:
            num = str(q.get("display_num") or q.get("id"))
            entry = self.mapping.get(num)
            if isinstance(entry, tuple):
                ans, src = entry
            else:
                ans, src = entry, ("ai" if entry else "none")
            answers.append(ans)
            self.last_batch_meta.append({"source": src, "modelName": "mock-model"})
        return answers

    def close(self):
        self.closed = True
        return True


class HomeworkFixtureParsingTests(unittest.TestCase):
    def test_parse_work_list_fixture_classifies_status_and_rejects_untrusted_host(self):
        html = (FIXTURES / "work_list.html").read_text(encoding="utf-8")
        items = parse_homework_list(html, COURSE)
        by_title = {item["title"]: item for item in items}

        self.assertEqual(len(items), 6)
        hw1 = by_title["第一次独立作业：综合测验"]
        self.assertTrue(hw1["doable"])
        self.assertFalse(hw1["expired"])
        self.assertFalse(hw1["submitted"])
        self.assertEqual(hw1["work_id"], "500001")
        self.assertEqual(hw1["work_answer_id"], "600001")
        self.assertIn("剩余 3 天", hw1["deadline"])

        hw2 = by_title["第二次独立作业：阅读与连线"]
        self.assertTrue(hw2["doable"])
        self.assertEqual(hw2["status"], "已保存")

        self.assertFalse(by_title["已完成的历史作业"]["doable"])
        self.assertTrue(by_title["已完成的历史作业"]["submitted"])

        self.assertFalse(by_title["已过期的作业"]["doable"])
        self.assertTrue(by_title["已过期的作业"]["expired"])

        self.assertFalse(by_title["尚未开放的作业"]["doable"])
        self.assertTrue(by_title["尚未开放的作业"]["not_started"])

        # Untrusted host URL must be stripped so the item is never doable
        evil = by_title["非法域名作业链接"]
        self.assertEqual(evil["do_url"], "")
        self.assertFalse(evil["doable"])

    def test_extract_work_list_target_uses_work_enc_or_direct_link(self):
        course_html = """
        <html><body>
          <input type="hidden" id="workEnc" value="workEncToken123456">
        </body></html>
        """
        url, params = extract_work_list_target(course_html, COURSE)
        self.assertEqual(url, "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/list")
        self.assertEqual(params["enc"], "workEncToken123456")
        self.assertEqual(params["courseId"], "200001")
        self.assertEqual(params["classId"], "300001")

    def test_decode_dowork_mixed_fixture(self):
        html = (FIXTURES / "dowork_mixed.html").read_text(encoding="utf-8")
        parsed = decode_homework_page(html)

        self.assertEqual(parsed["top_question_ids"], ["1001", "1002", "1003", "1004", "1005", "1006", "1007"])
        self.assertEqual(parsed["answerwqbid"], "1001,1002,1003,1004,1005,1006,1007,")
        self.assertIn("/mooc-ans/work/addStudentWorkNewWeb", parsed["form_action"])

        by_num = {q["display_num"]: q for q in parsed["questions"]}
        self.assertEqual(list(by_num.keys()), ["1", "2", "3", "4.1", "4.2", "5", "6", "7"])

        # Q1: inline LaTeX + regular image (LaTeX img URL must NOT enter _image_context)
        q1 = by_num["1"]
        self.assertEqual(q1["type"], "single")
        self.assertIn(r"[公式: \frac{1}{2}+\frac{1}{2}]", q1["title"])
        self.assertIn("A. [公式: 0]", q1["options"])
        self.assertEqual(q1["_image_context"]["urls"], ["https://p.ananas.chaoxing.com/fig1.png"])

        # Q3: multi-blank answerEditor fields
        q3 = by_num["3"]
        self.assertEqual(q3["type"], "completion")
        self.assertEqual(q3["blankFields"], ["answerEditor10031", "answerEditor10032"])
        self.assertEqual(q3["blankCount"], 2)

        # Q4.1 / Q4.2: reading comprehension sub-questions share material
        self.assertTrue(by_num["4.1"]["is_reading_sub"])
        self.assertEqual(by_num["4.1"]["parent_id"], "1004")
        self.assertEqual(by_num["4.1"]["item_id"], "sub-item-1")
        self.assertIn("TLS 加密层", by_num["4.1"]["material"])
        self.assertEqual(by_num["4.1"]["material"], by_num["4.2"]["material"])

        # Q5: matching question options and internal value mapping
        q5 = by_num["5"]
        self.assertEqual(q5["type"], "matching")
        self.assertEqual(
            q5["options"].splitlines(),
            ["第1组 1 苹果", "第1组 2 书籍", "第2组 A book", "第2组 B apple"],
        )
        self.assertEqual(q5["matchingMeta"]["group1"][0]["value"], "2")

        # Q6: translation
        self.assertEqual(by_num["6"]["type"], "translation")

        # Q7: unsupported
        q7 = by_num["7"]
        self.assertTrue(q7.get("unsupported"))
        self.assertIn("文件上传题", q7.get("unsupported_reason", ""))

    def test_dowork_cxsecret_font_fails_closed_when_font_table_unavailable(self):
        # Reuse real embedded TTF from quiz fixture inside a dowork container
        quiz_html = (QUIZ_FIXTURES / "cxsecret_encrypted.html").read_text(encoding="utf-8")
        style_start = quiz_html.index("<style")
        style_end = quiz_html.index("</style>") + len("</style>")
        style_block = quiz_html[style_start:style_end]
        dowork_html = f"""
        <html><head>{style_block}</head><body>
        <form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb">
          <div class="questionLi singleQuesId" data="901" typename="单选题">
            <h3 class="mark_name">1. <span class="colorShallow">(单选题)</span><span class="font-cxsecret">加密题干</span></h3>
            <div class="stem_answer">
              <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">选项A</div></div>
            </div>
            <input type="hidden" name="answertype901" value="0">
            <input type="hidden" name="answer901" value="">
          </div>
        </form></body></html>
        """
        with patch("api.cxsecret_font.font_hash_dao", side_effect=FontDecodeError("table missing")):
            parsed = decode_homework_page(dowork_html)
        self.assertEqual(len(parsed["questions"]), 1)
        self.assertTrue(parsed["questions"][0].get("undecodable"))


class HomeworkSolveAndSubmitControlTests(unittest.TestCase):
    def test_partial_success_backfill_and_save_mode_http_post(self):
        dowork_html = (FIXTURES / "dowork_mixed.html").read_text(encoding="utf-8")
        posted_calls = []

        session = MagicMock()
        session.get.return_value = _FakeResponse(dowork_html)

        def fake_post(url, data=None, headers=None, timeout=None, allow_redirects=None):
            posted_calls.append({"url": url, "data": dict(data or {}), "headers": dict(headers or {})})
            return _FakeResponse(json.dumps({"status": True, "msg": "保存成功"}))

        session.post.side_effect = fake_post
        chaoxing = MagicMock()
        chaoxing.session_manager.get_session.return_value = session

        # Q1/Q3/Q4.1/Q5/Q6 solved; Q2 & Q4.2 failed; Q7 unsupported
        stub_tiku = _StubTiku({
            "1": ("1", "local"),
            "2": (None, "none"),
            "3": ("北京###上海", "ocs"),
            "4.1": ("TLS 加密层", "ai_batch"),
            "4.2": (None, "none"),
            "5": ("1:B;2:A", "ai_batch"),
            "6": ("你好，世界。", "ai_batch"),
        })

        # Under save mode (default), HomeworkService saves with pyFlag="1" and does not submit.
        service = HomeworkService(
            chaoxing,
            tiku_config={"submit": "save"},
            tiku_factory=lambda _cfg: stub_tiku,
        )
        homework = {
            "id": "hw1",
            "title": "第一次独立作业：综合测验",
            "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=200001&classId=300001&workId=500001&answerId=600001",
            "doable": True,
            "expired": False,
            "submitted": False,
            "not_started": False,
        }
        result = service.solve_and_save_homework(COURSE, homework)

        self.assertTrue(result["saved"])
        self.assertFalse(result["submitted"])
        self.assertEqual(result["total_questions"], 8)
        self.assertEqual(result["solved_count"], 5)
        self.assertEqual(result["unanswered_numbers"], ["2", "4.2"])
        self.assertEqual(result["unsupported_numbers"], ["7"])
        self.assertEqual(result["sources"], {"local": 1, "ocs": 1, "ai_batch": 3})
        self.assertIn("暂不支持题型（需人工补答）：第 7 题", result["message"])
        self.assertIn("未解答题号（需人工补答）：第 2、4.2 题", result["message"])

        self.assertEqual(len(posted_calls), 1)
        call = posted_calls[0]
        query = dict(parse_qsl(urlsplit(call["url"]).query, keep_blank_values=True))
        self.assertEqual(query.get("pyFlag"), SAVE_ONLY_PY_FLAG)
        self.assertEqual(query.get("saveStatus"), SAVE_STATUS)
        self.assertEqual(call["data"].get("pyFlag"), SAVE_ONLY_PY_FLAG)
        self.assertEqual(call["data"].get("saveStatus"), SAVE_STATUS)

        # Verify filled answers and preservation of previously saved partial answers
        body = call["data"]
        self.assertEqual(body["answer1001"], "B")
        self.assertEqual(body["answer1002"], "A")  # preserved prior save when Q2 failed!
        self.assertEqual(body["answerEditor10031"], "北京")
        self.assertEqual(body["answerEditor10032"], "上海")
        self.assertEqual(body["answer1006"], "你好，世界。")

        # Reading comprehension JSON must contain solved sub-item-1 AND preserve prior sub-item-2!
        reading_json = json.loads(body["answer1004"])
        self.assertEqual(reading_json[0]["sub-item-1"], {"type": 0, "answer": "B"})
        self.assertEqual(reading_json[0]["sub-item-2"], {"type": 3, "answer": True})

        # Matching JSON must map display 1->data=2 with B->data=A, and display 2->data=1 with A->data=B
        matching_json = json.loads(body["answer1005"])
        self.assertEqual(matching_json, [{"name": 1, "content": "B"}, {"name": 2, "content": "A"}])

    def test_auto_submit_respects_cover_rate_threshold(self):
        dowork_html = (FIXTURES / "dowork_mixed.html").read_text(encoding="utf-8")
        posted_calls = []

        session = MagicMock()
        session.get.return_value = _FakeResponse(dowork_html)

        def fake_post(url, data=None, headers=None, timeout=None, allow_redirects=None):
            posted_calls.append({"url": url, "data": dict(data or {})})
            return _FakeResponse(json.dumps({"status": True, "msg": "提交成功"}))

        session.post.side_effect = fake_post
        chaoxing = MagicMock()
        chaoxing.session_manager.get_session.return_value = session

        # 5 / 8 = 62.5% solved
        stub_tiku = _StubTiku({
            "1": ("1", "local"),
            "3": ("北京###上海", "ocs"),
            "4.1": ("TLS 加密层", "ai_batch"),
            "5": ("1:B;2:A", "ai_batch"),
            "6": ("你好，世界。", "ai_batch"),
        })
        homework = {
            "id": "hw1",
            "title": "第一次独立作业",
            "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=200001&classId=300001&workId=500001&answerId=600001",
            "doable": True,
        }

        # Case 1: cover_rate=0.9 (62.5% < 90%) -> degrades to temporary save (pyFlag="1")
        service_low = HomeworkService(
            chaoxing,
            tiku_config={"submit": "auto", "cover_rate": 0.9},
            tiku_factory=lambda _cfg: stub_tiku,
        )
        res_low = service_low.solve_and_save_homework(COURSE, homework)
        self.assertTrue(res_low["saved"])
        self.assertFalse(res_low["submitted"])
        self.assertTrue(res_low.get("below_cover_rate"))
        self.assertEqual(posted_calls[0]["data"]["pyFlag"], SAVE_ONLY_PY_FLAG)
        self.assertEqual(dict(parse_qsl(urlsplit(posted_calls[0]["url"]).query, keep_blank_values=True))["pyFlag"], SAVE_ONLY_PY_FLAG)

        # Case 2: cover_rate=0.6 (62.5% >= 60%) -> formally submits (pyFlag="")
        service_high = HomeworkService(
            chaoxing,
            tiku_config={"submit": "auto", "cover_rate": 0.6},
            tiku_factory=lambda _cfg: stub_tiku,
        )
        res_high = service_high.solve_and_save_homework(COURSE, homework)
        self.assertTrue(res_high["saved"])
        self.assertTrue(res_high["submitted"])
        self.assertIn("已自动提交", res_high["message"])
        self.assertEqual(posted_calls[1]["data"]["pyFlag"], SUBMIT_PY_FLAG)
        self.assertEqual(dict(parse_qsl(urlsplit(posted_calls[1]["url"]).query, keep_blank_values=True))["pyFlag"], SUBMIT_PY_FLAG)

    def test_review_mode_supports_edit_submit_save_skip_and_fallback(self):
        dowork_html = (FIXTURES / "dowork_mixed.html").read_text(encoding="utf-8")
        posted_calls = []

        session = MagicMock()
        session.get.return_value = _FakeResponse(dowork_html)
        session.post.side_effect = lambda url, data=None, **kw: (
            posted_calls.append({"url": url, "data": dict(data or {})})
            or _FakeResponse(json.dumps({"status": True, "msg": "操作成功"}))
        )
        chaoxing = MagicMock()
        chaoxing.kwargs = {}
        chaoxing.session_manager.get_session.return_value = session
        homework = {
            "id": "hw1",
            "title": "第一次独立作业",
            "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?workId=500001",
            "doable": True,
        }

        # 1. review -> submit with edited answer on Q1 (change B -> C)
        seen_payloads = []
        def handler_submit(payload):
            seen_payloads.append(payload)
            return {"action": "submit", "editedAnswers": {"1001": "C"}, "saveCorrections": False}

        svc_submit = HomeworkService(
            chaoxing,
            tiku_config={"submit": "review"},
            tiku_factory=lambda _cfg: _StubTiku({"1": ("1", "local")}),
            review_handler=handler_submit,
        )
        res = svc_submit.solve_and_save_homework(COURSE, homework)
        self.assertTrue(res["submitted"])
        self.assertEqual(seen_payloads[0]["kind"], "homework")
        self.assertEqual(posted_calls[-1]["data"]["pyFlag"], SUBMIT_PY_FLAG)
        self.assertEqual(posted_calls[-1]["data"]["answer1001"], "C")

        # 2. review -> skip posts nothing
        before = len(posted_calls)
        svc_skip = HomeworkService(
            chaoxing,
            tiku_config={"submit": "review"},
            tiku_factory=lambda _cfg: _StubTiku({"1": ("1", "local")}),
            review_handler=lambda _p: {"action": "skip"},
        )
        res_skip = svc_skip.solve_and_save_homework(COURSE, homework)
        self.assertFalse(res_skip["saved"])
        self.assertFalse(res_skip["submitted"])
        self.assertEqual(len(posted_calls), before)

        # 3. review without review_handler -> degrades to save-only
        svc_fallback = HomeworkService(
            chaoxing,
            tiku_config={"submit": "review"},
            tiku_factory=lambda _cfg: _StubTiku({"1": ("1", "local")}),
        )
        res_fb = svc_fallback.solve_and_save_homework(COURSE, homework)
        self.assertTrue(res_fb["saved"])
        self.assertFalse(res_fb["submitted"])
        self.assertEqual(posted_calls[-1]["data"]["pyFlag"], SAVE_ONLY_PY_FLAG)

    def test_build_homework_payload_sets_save_and_submit_flags(self):
        parsed = {
            "form_action": "/mooc-ans/work/addStudentWorkNewWeb?courseid=1&pyFlag=&saveStatus=0",
            "pyFlag": "",
            "saveStatus": "0",
            "courseId": "1",
            "top_question_ids": ["10"],
            "questions": [],
        }
        save_url, save_payload = build_save_only_payload(
            parsed,
            {"pyFlag": "", "saveStatus": "0", "answer10": "A"},
        )
        save_query = dict(parse_qsl(urlsplit(save_url).query, keep_blank_values=True))
        self.assertEqual(save_query["pyFlag"], "1")
        self.assertEqual(save_query["saveStatus"], "1")
        self.assertEqual(save_payload["pyFlag"], "1")
        self.assertEqual(save_payload["saveStatus"], "1")
        self.assertEqual(save_payload["answer10"], "A")

        submit_url, submit_payload = build_homework_payload(
            parsed,
            {"pyFlag": "1", "saveStatus": "0", "answer10": "A"},
            submit=True,
        )
        submit_query = dict(parse_qsl(urlsplit(submit_url).query, keep_blank_values=True))
        self.assertEqual(submit_query["pyFlag"], "")
        self.assertEqual(submit_query["saveStatus"], "1")
        self.assertEqual(submit_payload["pyFlag"], "")
        self.assertEqual(submit_payload["saveStatus"], "1")
        self.assertEqual(submit_payload["answer10"], "A")

    def test_zero_solved_questions_does_not_post_empty_save(self):
        dowork_html = (FIXTURES / "dowork_mixed.html").read_text(encoding="utf-8")
        session = MagicMock()
        session.get.return_value = _FakeResponse(dowork_html)
        chaoxing = MagicMock()
        chaoxing.session_manager.get_session.return_value = session

        service = HomeworkService(chaoxing, tiku_factory=lambda _cfg: _StubTiku({}))
        result = service.solve_and_save_homework(
            COURSE,
            {
                "id": "hw1",
                "title": "作业",
                "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?workId=500001",
                "doable": True,
            },
        )
        self.assertFalse(result["saved"])
        self.assertEqual(result["solved_count"], 0)
        session.post.assert_not_called()


class HomeworkApiAndTaskTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.state_file = self.directory / "study_tasks.json"
        self.now = 1000.0
        self.store = TaskStore(
            state_file=self.state_file,
            ttl_seconds=60,
            clock=lambda: self.now,
            wall_time=lambda: self.now,
        )
        self.addCleanup(self.store.close)
        self.patch("app.task_store", self.store)
        self.patch("app.DATA_DIR", str(self.directory))
        self.patch("requests.sessions.Session.request", side_effect=AssertionError("offline only"))
        self.launch = self.patch("app._launch_tool_task")
        self.login = MagicMock()
        self.login.login.return_value = {"status": True}
        self.patch("app._login_client").return_value.__enter__.return_value = self.login
        self.client = web.app.test_client()

    def patch(self, target, *args, **kwargs):
        patcher = patch(target, *args, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def _completed_homework_list_task(self, username="alice"):
        resp = self.client.post(
            "/api/homework/list",
            json={"username": username, "password": "pw", "course_list": ["200001"]},
        )
        self.assertEqual(resp.status_code, 200, resp.get_json())
        task_id = resp.get_json()["data"]["task_id"]
        with self.store.edit(task_id) as task:
            task.details["tool"]["resources"] = [
                {
                    "id": "hw-doable-1",
                    "course_id": "200001",
                    "course_title": "软件工程测试课",
                    "work_id": "500001",
                    "work_answer_id": "600001",
                    "name": "第一次独立作业",
                    "title": "第一次独立作业",
                    "status": "未交",
                    "deadline": "剩余 3 天",
                    "expired": False,
                    "submitted": False,
                    "not_started": False,
                    "doable": True,
                    "kind": "homework",
                },
                {
                    "id": "hw-expired-2",
                    "course_id": "200001",
                    "course_title": "软件工程测试课",
                    "work_id": "500004",
                    "work_answer_id": "600004",
                    "name": "已过期作业",
                    "title": "已过期作业",
                    "status": "已过期",
                    "deadline": "已截止",
                    "expired": True,
                    "submitted": False,
                    "not_started": False,
                    "doable": False,
                    "kind": "homework",
                },
            ]
        self.store.finish(task_id, "completed")
        return task_id

    def test_homework_list_and_run_routes_honor_tiku_submit_mode_and_selection_rules(self):
        source_id = self._completed_homework_list_task()
        self.launch.reset_mock()

        # Expired / non-doable homework rejected
        expired_resp = self.client.post(
            "/api/homework/run",
            json={
                "username": "alice",
                "password": "pw",
                "course_list": ["200001"],
                "source_task_id": source_id,
                "homework_ids": ["hw-expired-2"],
            },
        )
        self.assertEqual(expired_resp.status_code, 400, expired_resp.get_json())

        # Valid homework run succeeds and preserves tiku_config.submit from unified control
        run_resp = self.client.post(
            "/api/homework/run",
            json={
                "username": "alice",
                "password": "pw",
                "course_list": ["200001"],
                "source_task_id": source_id,
                "homework_ids": ["hw-doable-1"],
                "tiku_config": {"submit": "auto", "cover_rate": 0.9, "ai_enabled": True},
            },
        )
        self.assertEqual(run_resp.status_code, 200, run_resp.get_json())
        self.launch.assert_called_once()
        launched_cfg = self.launch.call_args.args[2]
        self.assertEqual(launched_cfg["task_type"], "homework")
        self.assertEqual(launched_cfg["tiku_config"]["submit"], "auto")
        self.assertEqual(launched_cfg["tiku_config"]["cover_rate"], 0.9)

    def test_run_tool_task_executes_homework_list_and_run_end_to_end(self):
        fake_client = MagicMock()
        fake_client.__enter__.return_value = fake_client
        fake_client.login.return_value = {"status": True}
        fake_client.get_course_list.return_value = [COURSE]

        scanned_hw = {
            "id": "a1b2c3d4",
            "course_id": "200001",
            "course_title": "软件工程测试课",
            "clazz_id": "300001",
            "cpi": "400001",
            "work_id": "500001",
            "work_answer_id": "600001",
            "name": "第一次独立作业",
            "title": "第一次独立作业",
            "status": "未交",
            "deadline": "剩余 3 天",
            "expired": False,
            "submitted": False,
            "not_started": False,
            "doable": True,
            "kind": "homework",
            "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?workId=500001&enc=secretToken1234",
        }

        hw_service = MagicMock()
        hw_service.public_homework.side_effect = HomeworkService.public_homework
        hw_service.list_course_homeworks.return_value = [scanned_hw]
        hw_service.tiku_config = {}
        hw_service.tiku_factory.return_value = _StubTiku({})
        hw_service.solve_and_save_homework.return_value = {
            "saved": True,
            "total_questions": 5,
            "solved_count": 4,
            "unanswered_numbers": [],
            "unsupported_numbers": ["5"],
            "undecodable_numbers": [],
            "sources": {"ai_batch": 4},
            "message": "已暂存 4 / 5 题（未自动提交，请前往学习通核对后交卷）；暂不支持题型（需人工补答）：第 5 题",
        }

        # Step 1: homework_list
        list_cfg = {
            "username": "alice", "password": "pw", "use_cookies": False,
            "task_type": "homework_list", "course_list": ["200001"],
            "tool_options": {}, "shutdown_on_complete": False,
        }
        list_task_id = self.store.create(
            "alice",
            tasks.initial_status(list_cfg),
            tasks.initial_details(list_cfg, []),
            resume_config=tasks.resume_config(list_cfg),
        )
        with patch("api.course_tool_tasks.create_homework_service", return_value=hw_service):
            tasks.run_tool_task(list_task_id, self.store, list_cfg, str(self.directory), lambda u, p: fake_client)

        self.assertEqual(self.store.get_status(list_task_id)["status"], "completed")
        stored_resources = self.store.get_details(list_task_id)["tool"]["resources"]
        self.assertEqual(len(stored_resources), 1)
        # Signed do_url must NEVER be leaked into public task snapshot
        self.assertNotIn("do_url", stored_resources[0])
        self.assertEqual(stored_resources[0]["id"], "a1b2c3d4")

        # Step 2: homework run
        run_cfg = {
            "username": "alice", "password": "pw", "use_cookies": False,
            "task_type": "homework", "course_list": ["200001"],
            "tool_options": {"source_task_id": list_task_id, "resource_ids": ["a1b2c3d4"]},
            "tiku_config": {"submit": "false", "submit_mode": "save"},
            "shutdown_on_complete": False,
        }
        selected = tasks.selected_resources(self.store, "alice", ["200001"], "homework", run_cfg["tool_options"])
        run_task_id = self.store.create(
            "alice",
            tasks.initial_status(run_cfg),
            tasks.initial_details(run_cfg, selected),
            resume_config=tasks.resume_config(run_cfg),
        )
        with patch("api.course_tool_tasks.create_homework_service", return_value=hw_service):
            tasks.run_tool_task(run_task_id, self.store, run_cfg, str(self.directory), lambda u, p: fake_client)

        self.assertEqual(self.store.get_status(run_task_id)["status"], "partial")
        rows = self.store.get_details(run_task_id)["tool"]["results"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["solved_count"], 4)
        self.assertEqual(rows[0]["unsupported_numbers"], ["5"])
        self.assertTrue(rows[0]["saved"])

    def test_interrupted_homework_task_finishes_partial_on_resume_without_replay(self):
        source_id = self._completed_homework_list_task()
        resp = self.client.post(
            "/api/homework/run",
            json={
                "username": "alice",
                "password": "pw",
                "course_list": ["200001"],
                "source_task_id": source_id,
                "homework_ids": ["hw-doable-1"],
            },
        )
        self.assertEqual(resp.status_code, 200, resp.get_json())
        task_id = resp.get_json()["data"]["task_id"]
        self.store.interrupt(task_id, "process exited")
        self.launch.reset_mock()

        resume_resp = self.client.post(
            f"/api/task/{task_id}/resume",
            json={"username": "alice", "use_cookies": True},
        )
        self.assertEqual(resume_resp.status_code, 200, resume_resp.get_json())
        self.assertEqual(resume_resp.get_json()["data"]["status"], "partial")
        self.launch.assert_not_called()

    def test_start_study_accepts_and_validates_include_homework(self):
        with patch.object(web, "_launch_study_task") as launch_study:
            bad = self.client.post(
                "/api/start",
                json={
                    "username": "alice",
                    "password": "pw",
                    "course_list": ["200001"],
                    "include_homework": "yes",
                },
            )
            self.assertEqual(bad.status_code, 400)

            good = self.client.post(
                "/api/start",
                json={
                    "username": "alice",
                    "password": "pw",
                    "course_list": ["200001"],
                    "include_homework": True,
                },
            )
            self.assertEqual(good.status_code, 200, good.get_json())
            task_id = good.get_json()["data"]["task_id"]
            self.assertTrue(self.store.get_status(task_id)["include_homework"])
            launch_study.assert_called_once()
            self.assertTrue(launch_study.call_args.args[2]["include_homework"])

    def test_run_study_task_passes_unified_submit_mode_to_homework_service(self):
        import main as main_module

        fake_tiku = _StubTiku({})
        fake_chaoxing = MagicMock()
        fake_chaoxing.tiku = fake_tiku
        fake_chaoxing.login.return_value = {"status": True}
        fake_chaoxing.get_course_list.return_value = [COURSE]
        fake_chaoxing.get_course_point.return_value = {
            "points": [{"id": "ch-1", "title": "第一章", "has_finished": True, "jobCount": 1}]
        }

        hw_doable = {
            "id": "hw-1",
            "course_id": "200001",
            "course_title": COURSE["title"],
            "name": "第一次独立作业",
            "title": "第一次独立作业",
            "deadline": "剩余 2 天",
            "doable": True,
            "expired": False,
            "submitted": False,
            "not_started": False,
            "do_url": "https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?workId=1",
        }
        hw_expired = {
            "id": "hw-2",
            "course_id": "200001",
            "course_title": COURSE["title"],
            "name": "已过期作业",
            "title": "已过期作业",
            "doable": False,
            "expired": True,
            "submitted": False,
            "not_started": False,
        }

        hw_service_mock = MagicMock()
        hw_service_mock.list_course_homeworks.return_value = [hw_doable, hw_expired]
        hw_service_mock.solve_and_save_homework.return_value = {
            "saved": True,
            "submitted": True,
            "total_questions": 5,
            "solved_count": 5,
            "unanswered_numbers": [],
            "unsupported_numbers": [],
            "undecodable_numbers": [],
            "sources": {"ai_batch": 5},
            "message": "已自动提交 5 / 5 题",
        }

        course_result = main_module.CourseResult(
            tasks=(),
            verification={"status": "confirmed", "reason": "平台确认已完成"},
        )
        common_config = {
            "username": "alice", "password": "pw", "use_cookies": False,
            "course_list": ["200001"], "jobs": 1, "speed": 1.0,
            "retry_interval": 0.0, "notopen_action": "continue", "interactive": False,
            "shutdown_on_complete": False, "include_homework": True,
        }
        # Unified control: HomeworkService receives the user's actual tiku_config submit mode.
        tiku_config = {"submit": "auto", "cover_rate": 0.9, "ai_enabled": True}
        task_id = self.store.create(
            "alice",
            web._initial_status(include_homework=True, homework_submit_mode="auto"),
            {"courses": [], "active_jobs": {}},
        )

        with patch.object(main_module, "init_chaoxing", return_value=fake_chaoxing), \
             patch.object(main_module, "process_course", return_value=course_result), \
             patch("api.homework.HomeworkService", return_value=hw_service_mock) as hw_cls:
            web._run_study_task(task_id, self.store, common_config, tiku_config, {"provider": ""})

        passed_tiku_cfg = hw_cls.call_args.kwargs["tiku_config"]
        self.assertEqual(passed_tiku_cfg["submit"], "auto")
        self.assertEqual(passed_tiku_cfg["cover_rate"], 0.9)

        # Expired homework was NOT solved
        hw_service_mock.solve_and_save_homework.assert_called_once_with(COURSE, hw_doable, tiku=fake_tiku)

        status = self.store.get_status(task_id)
        self.assertEqual(status["status"], "completed")
        self.assertEqual(status["homework_submit_mode"], "auto")
        self.assertEqual(status["stats"]["total_homeworks"], 1)
        self.assertEqual(status["stats"]["saved_homeworks"], 1)
        self.assertEqual(status["stats"]["submitted_homeworks"], 1)
        details = self.store.get_details(task_id)
        hw_entries = details["courses"][0]["homeworks"]
        self.assertEqual(len(hw_entries), 1)
        self.assertEqual(hw_entries[0]["name"], "第一次独立作业")
        self.assertTrue(hw_entries[0]["saved"])
        self.assertTrue(hw_entries[0]["submitted"])

    def test_run_study_task_skips_homework_gracefully_when_tiku_disabled(self):
        import main as main_module

        disabled_tiku = MagicMock()
        disabled_tiku.DISABLE = True
        fake_chaoxing = MagicMock()
        fake_chaoxing.tiku = disabled_tiku
        fake_chaoxing.login.return_value = {"status": True}
        fake_chaoxing.get_course_list.return_value = [COURSE]
        fake_chaoxing.get_course_point.return_value = {
            "points": [{"id": "ch-1", "title": "第一章", "has_finished": True, "jobCount": 1}]
        }
        course_result = main_module.CourseResult(
            tasks=(),
            verification={"status": "confirmed", "reason": "平台确认已完成"},
        )
        common_config = {
            "username": "alice", "password": "pw", "use_cookies": False,
            "course_list": ["200001"], "jobs": 1, "speed": 1.0,
            "retry_interval": 0.0, "notopen_action": "continue", "interactive": False,
            "shutdown_on_complete": False, "include_homework": True,
        }
        task_id = self.store.create(
            "alice",
            web._initial_status(include_homework=True),
            {"courses": [], "active_jobs": {}},
        )

        with patch.object(main_module, "init_chaoxing", return_value=fake_chaoxing), \
             patch.object(main_module, "process_course", return_value=course_result), \
             patch("api.homework.HomeworkService") as hw_cls:
            web._run_study_task(task_id, self.store, common_config, {}, {"provider": ""})

        hw_cls.assert_not_called()
        status = self.store.get_status(task_id)
        self.assertEqual(status["status"], "partial")
        details = self.store.get_details(task_id)
        self.assertIn("未启用 AI 答题或外部 OCS 题库", details["courses"][0]["homework_notice"])


if __name__ == "__main__":
    unittest.main()
