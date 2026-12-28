"""Cross-track integration tests for the Lumi adoption seams."""

import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import requests

from api.ai.tiku_adapter import TikuHybrid
from api.answer_check import (
    completion_blank_keys,
    expected_blank_count,
    match_answer,
    split_answers,
    split_blanks,
)
from api.base import Account, Chaoxing, StudyResult
from api.cookies import (
    SSL_LOGIN_HINT,
    invalidate_cookie_verify_cache,
    is_cookie_verified,
    record_cookie_verified,
    save_cookies,
)
from api.decode import decode_homework_page, split_blanks as decode_split_blanks
from api.homework import apply_solved_answers_to_homework
from api.ocs_tiku import _select_result
from api.study_runner import (
    CAPTCHA_PAGE_REASON,
    ChapterResult,
    ChapterTask,
    JobProcessor,
)
from api.tiku_base import CacheDAO, Tiku


COURSE = {"courseId": "1001", "clazzId": "2002", "cpi": "3003", "title": "测试课程"}


def _resp(status_code=200, text="", url="https://mooc1.chaoxing.com/mooc-ans/api/work"):
    r = Mock()
    r.status_code = status_code
    r.text = text
    r.url = url
    r.headers = {}
    r.close = Mock()
    try:
        payload = json.loads(text)
    except ValueError:
        r.json.side_effect = ValueError("not json")
    else:
        r.json.return_value = payload
    return r


def _point(pid: int, *, jobCount: int = 1) -> dict:
    return {
        "id": str(pid),
        "title": f"第 {pid} 章",
        "jobCount": jobCount,
        "has_finished": False,
        "need_unlock": False,
    }


def _cfg(**overrides) -> dict:
    base = {
        "jobs": 2,
        "speed": 1.0,
        "notopen_action": "continue",
        "retry_interval": 0.01,
    }
    base.update(overrides)
    return base


class WorkErrPropagationSeamTests(unittest.TestCase):
    """Defect #1: Chaoxing.study_work -> study_runner.JobProcessor.same_work_failure."""

    def test_fetch_failures_populate_work_err_and_isolate_chapter_end_to_end(self):
        client = Chaoxing(account=Account("alice", "secret"), tiku=Mock(DISABLE=False))
        self.addCleanup(client.close)

        fetch_responses = iter([
            # Attempt 1 (3 retries inside _fetch_work_page) -> HTTP 403
            _resp(403, "forbidden"),
            _resp(403, "forbidden"),
            _resp(403, "forbidden"),
            # Attempt 2 -> captcha page
            _resp(200, "<html>verify</html>", url="https://mooc1.chaoxing.com/antispiderShowVerify.ac"),
            _resp(200, "<html>verify</html>", url="https://mooc1.chaoxing.com/antispiderShowVerify.ac"),
            _resp(200, "<html>verify</html>", url="https://mooc1.chaoxing.com/antispiderShowVerify.ac"),
            # Attempt 3 -> HTTP 502
            _resp(502, "bad gateway"),
            _resp(502, "bad gateway"),
            _resp(502, "bad gateway"),
        ])

        work_job_template = {
            "type": "workid",
            "jobid": "w-100",
            "workid": "w-100",
            "enc": "enc-token",
            "name": "第一章测验",
        }
        ch1 = _point(1, jobCount=1)
        ch2 = _point(2, jobCount=1)

        def get_jobs(_course, pt, cancel_check=None):
            if pt["id"] == "1":
                return (
                    [dict(work_job_template)],
                    {"knowledgeid": "1", "ktoken": "kt-1", "cpi": "3003", "chapter_title": "第 1 章"},
                )
            return (
                [{"type": "read", "jobid": "r-ok"}],
                {"knowledgeid": "2", "ktoken": "kt-2", "cpi": "3003", "chapter_title": "第 2 章"},
            )

        session = Mock()
        session.get.side_effect = lambda *a, **kw: next(fetch_responses)

        tasks = [ChapterTask(0, ch1), ChapterTask(1, ch2)]
        processor = JobProcessor(client, COURSE, tasks, _cfg(jobs=2))
        processor.max_tries = 3
        processor.retry_interval = 0.0

        with patch.object(client, "get_job_list", side_effect=get_jobs), \
             patch.object(client.session_manager, "get_session", return_value=session), \
             patch.object(client, "study_read", return_value=StudyResult.SUCCESS), \
             patch("api.base._wait_for_cancel", return_value=False):
            result = processor.run()

        self.assertFalse(processor.network_circuit_open)
        self.assertEqual(len(processor.manual_review_tasks), 1)
        self.assertEqual(processor.manual_review_tasks[0].point["id"], "1")
        self.assertTrue(ch1.get("_manual_review"))
        self.assertEqual(tasks[0].result, ChapterResult.SKIPPED)
        self.assertEqual(tasks[1].result, ChapterResult.SUCCESS)
        self.assertEqual(result.completed, [tasks[1]])
        self.assertEqual(result.failed, [])
        self.assertEqual(
            ch1["_attempts"],
            [
                ["workid|w-100|fetch:HTTP 403"],
                [f"workid|w-100|fetch:{CAPTCHA_PAGE_REASON}"],
                ["workid|w-100|fetch:HTTP 502"],
            ],
        )

    def test_post_work_form_populates_normalized_submit_err_and_clears_on_success(self):
        # 1. Non-JSON 200 -> submit:not-json
        job = {"jobid": "w1"}
        sess = Mock()
        sess.post.return_value = _resp(200, "<html>unexpected</html>")
        ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""}, job=job)
        self.assertFalse(ok)
        self.assertEqual(terminal, StudyResult.ERROR)
        self.assertEqual(job["_work_err"], "submit:not-json")

        # 2. Captcha 200 -> submit:超星要求输入图片验证码 (normalizes to same key as not-json)
        sess.post.return_value = _resp(
            200,
            '<form action="/html/processVerify.ac"></form>',
            url="https://mooc1.chaoxing.com/antispiderShowVerify.ac",
        )
        ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""}, job=job)
        self.assertFalse(ok)
        self.assertEqual(terminal, StudyResult.ERROR)
        self.assertEqual(job["_work_err"], f"submit:{CAPTCHA_PAGE_REASON}")
        self.assertTrue(
            JobProcessor.same_work_failure(
                {
                    "_attempts": [
                        ["workid|w1|submit:not-json"],
                        [f"workid|w1|{job['_work_err']}"],
                    ]
                },
                threshold=2,
            )
        )

        # 3. JSON refusal -> submit:<msg>
        sess.post.return_value = _resp(200, json.dumps({"status": False, "msg": "您不在班级内，无权限"}))
        ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""}, job=job)
        self.assertFalse(ok)
        self.assertEqual(terminal, StudyResult.ERROR)
        self.assertEqual(job["_work_err"], "submit:您不在班级内，无权限")

        # 4. Non-200 HTTP -> submit:HTTP 403
        sess.post.return_value = _resp(403, "denied")
        ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""}, job=job)
        self.assertFalse(ok)
        self.assertEqual(terminal, StudyResult.ERROR)
        self.assertEqual(job["_work_err"], "submit:HTTP 403")

        # 5. Success clears stale _work_err
        sess.post.return_value = _resp(200, json.dumps({"status": True, "msg": "ok"}))
        ok, terminal = Chaoxing._post_work_form(sess, {"pyFlag": ""}, job=job)
        self.assertTrue(ok)
        self.assertIsNone(terminal)
        self.assertNotIn("_work_err", job)

    def test_study_work_clears_stale_work_err_on_readonly_success_and_skip(self):
        client = Chaoxing(account=Account("alice", "secret"), tiku=Mock(DISABLE=False))
        self.addCleanup(client.close)

        job = {
            "type": "workid",
            "jobid": "w2",
            "workid": "w2",
            "enc": "enc",
            "_work_err": "fetch:HTTP 500",
        }
        job_info = {"knowledgeid": "1", "ktoken": "kt-1", "cpi": "3003"}
        with patch.object(
            client,
            "_fetch_work_page",
            return_value=(_resp(200, "<html>graded</html>"), {"submitted_status": "已批阅", "questions": []}),
        ):
            res = client.study_work(COURSE, job, job_info)
        self.assertEqual(res, StudyResult.SUCCESS)
        self.assertNotIn("_work_err", job)

        job["_work_err"] = "submit:not-json"
        with patch.object(client, "_fetch_work_page", side_effect=PermissionError("章节测验已截止")):
            res = client.study_work(COURSE, job, job_info)
        self.assertEqual(res, StudyResult.SKIPPED)
        self.assertNotIn("_work_err", job)


class CompletionBlankSplittingSeamTests(unittest.TestCase):
    """Defect #2: unified completion splitting across answer_check, decode, tiku, base, homework."""

    def test_split_answers_matches_split_blanks_and_passes_match_answer(self):
        self.assertIs(split_blanks, decode_split_blanks)
        q = {
            "id": "1",
            "title": "请填写两项",
            "type": "completion",
            "blankFields": ["answerEditor11", "answerEditor12"],
        }
        cases = [
            ("北京、上海", ["北京", "上海"]),
            ("foo|bar", ["foo", "bar"]),
            ("foo, bar", ["foo", "bar"]),
            ("北京 上海", ["北京", "上海"]),
            ("C#, F#", ["C#", "F#"]),
            ("C#，F#", ["C#", "F#"]),
            ("1,000；2,000", ["1,000", "2,000"]),
            ("a, b | c, d", ["a, b", "c, d"]),
            ("New York  Los Angeles", ["New York", "Los Angeles"]),
            ("甲###乙", ["甲", "乙"]),
            ("甲===乙", ["甲", "乙"]),
            ("甲---乙", ["甲", "乙"]),
        ]
        for raw, expected_parts in cases:
            with self.subTest(raw=raw):
                self.assertEqual(split_blanks(raw, 2), expected_parts)
                self.assertEqual(split_answers(raw, "completion", 2), expected_parts)
                matched = match_answer(raw, q)
                self.assertEqual(matched.reason, "completion")
                self.assertEqual(
                    matched.fields,
                    {"answerEditor11": expected_parts[0], "answerEditor12": expected_parts[1]},
                )

        # Under-count and over-count are still rejected cleanly by match_answer
        for bad in ("New York", "北京", "甲, 乙, 丙", "a; b; c"):
            with self.subTest(bad=bad):
                matched = match_answer(bad, q)
                self.assertIsNone(matched.answer)
                self.assertEqual(matched.reason, "blank_count_mismatch")

    def test_expected_blank_count_inspects_blank_fields_editor_underscore_and_count(self):
        q_fields = {"id": "1", "type": "completion", "blankFields": ["answerEditor11", "answerEditor12"]}
        q_editor = {
            "id": "2",
            "type": "completion",
            "answerField": {"answerEditor22": "", "answerEditor21": "", "answer2": ""},
        }
        q_underscore = {
            "id": "3",
            "type": "completion",
            "answerField": {"answer3_1": "", "answer3_0": ""},
        }
        q_count = {"id": "4", "type": "completion", "blankCount": 3}
        q_count_no_id = {"type": "completion", "blankCount": 2}

        self.assertEqual(expected_blank_count(q_fields), 2)
        self.assertEqual(Chaoxing._expected_blank_count(q_fields), 2)

        self.assertEqual(completion_blank_keys(q_editor), ["answerEditor21", "answerEditor22"])
        self.assertEqual(expected_blank_count(q_editor), 2)
        self.assertEqual(Chaoxing._expected_blank_count(q_editor), 2)
        self.assertEqual(
            match_answer("北京、上海", q_editor).fields,
            {"answerEditor21": "北京", "answerEditor22": "上海"},
        )

        self.assertEqual(completion_blank_keys(q_underscore), ["answer3_0", "answer3_1"])
        self.assertEqual(expected_blank_count(q_underscore), 2)
        self.assertEqual(Chaoxing._expected_blank_count(q_underscore), 2)

        self.assertEqual(completion_blank_keys(q_count), ["answerEditor41", "answerEditor42", "answerEditor43"])
        self.assertEqual(expected_blank_count(q_count), 3)
        self.assertEqual(Chaoxing._expected_blank_count(q_count), 3)
        self.assertEqual(
            match_answer("春、夏、秋", q_count).fields,
            {"answerEditor41": "春", "answerEditor42": "夏", "answerEditor43": "秋"},
        )

        self.assertEqual(expected_blank_count(q_count_no_id), 2)
        self.assertEqual(match_answer("C#, F#", q_count_no_id).reason, "completion")
        self.assertIsNone(match_answer("C#", q_count_no_id).answer)

    def test_tiku_ocs_hybrid_and_homework_all_accept_multi_blank_variants(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cache = CacheDAO(file=str(Path(tmpdir) / "cache.json"))
            q = {
                "id": "902",
                "title": "写出两个城市",
                "type": "completion",
                "blankFields": ["answerEditor9021", "answerEditor9022"],
                "answerField": {"answer902": "", "answerEditor9021": "", "answerEditor9022": ""},
            }

            tiku = Tiku()
            tiku.DISABLE = False
            tiku.name = "MockTiku"

            hybrid = TikuHybrid.__new__(TikuHybrid)
            hybrid.true_list = []
            hybrid.false_list = []

            dowork_html = """
            <form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb" method="post">
              <div class="questionLi singleQuesId" data="902" typename="填空题">
                <h3 class="mark_name">1. <span class="colorShallow">(填空题)</span>写出两项</h3>
                <input type="hidden" name="answertype902" value="2">
                <textarea name="answerEditor9021"></textarea>
                <textarea name="answerEditor9022"></textarea>
              </div>
            </form>
            """
            parsed_hw = decode_homework_page(dowork_html)

            with patch.object(CacheDAO, "get_shared", return_value=cache):
                for raw, expected in (
                    ("北京、上海", ("北京", "上海")),
                    ("foo|bar", ("foo", "bar")),
                    ("foo, bar", ("foo", "bar")),
                    ("北京 上海", ("北京", "上海")),
                    ("C#, F#", ("C#", "F#")),
                ):
                    with self.subTest(raw=raw):
                        q_case = dict(q, title=f"题目-{raw}")
                        tiku._query = lambda _q, _ans=raw: _ans
                        self.assertEqual(tiku.query(q_case), raw)

                        selected = _select_result(
                            [{"question": q_case["title"], "answer": raw}],
                            title=q_case["title"],
                            question=q_case,
                        )
                        self.assertIsNotNone(selected)
                        self.assertEqual(selected["answer"], raw)

                        self.assertEqual(hybrid._validate_candidate(raw, q_case), raw)

                        updates, summary = apply_solved_answers_to_homework(
                            parsed_hw, {0: raw}, {0: {"source": "tiku"}}
                        )
                        self.assertEqual(summary["solved_count"], 1)
                        self.assertEqual(updates["answerEditor9021"], expected[0])
                        self.assertEqual(updates["answerEditor9022"], expected[1])
                        self.assertEqual(updates["tiankongsize902"], "2")


class CookieValidationWiringSeamTests(unittest.TestCase):
    """Defect #3: Chaoxing.login / _validate_cookie_session wired to api.cookies.validate_cookie_session."""

    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)
        self.cookie_path = Path(self.tmpdir.name) / "cookies.txt"
        self.patcher = patch("api.cookies.gc.COOKIES_PATH", str(self.cookie_path))
        self.patcher.start()
        self.addCleanup(self.patcher.stop)
        invalidate_cookie_verify_cache()
        self.addCleanup(invalidate_cookie_verify_cache)

        with requests.Session() as s:
            s.cookies.set("_uid", "alice-uid", domain=".chaoxing.com", path="/")
            s.cookies.set("vc3", "tok-1", domain=".chaoxing.com", path="/")
            save_cookies(s, "alice")

    def test_transient_tls_network_and_5xx_errors_preserve_cache_and_surface_clean_hint(self):
        # Record a cached entry for a different cookie digest under alice so we can prove
        # invalidate_cookie_verify_cache("alice") is NOT called on transient failures.
        sentinel_cookies = {"_uid": "alice-uid", "vc3": "prev-digest"}
        record_cookie_verified("alice", sentinel_cookies)
        self.assertTrue(is_cookie_verified("alice", sentinel_cookies))

        scenarios = [
            (
                "tls",
                {"side_effect": requests.exceptions.SSLError("certificate verify failed")},
                "tls_error",
                SSL_LOGIN_HINT,
            ),
            (
                "network",
                {"side_effect": requests.exceptions.ConnectionError("network unreachable")},
                "network_error",
                "网络连接异常",
            ),
            (
                "http_503",
                {"return_value": _resp(503, "Service Unavailable", url="https://mooc2-ans.chaoxing.com/")},
                "http_error",
                "HTTP 503",
            ),
        ]

        for name, post_kwargs, expected_kind, expected_msg_part in scenarios:
            with self.subTest(scenario=name):
                # Even with a password present, transient verification failures must NOT
                # wipe cookies or misreport "cookies 已失效".
                client = Chaoxing(account=Account("alice", "secret"), tiku=None)
                self.addCleanup(client.close)
                session = client.session_manager.get_session()
                with patch.object(session, "post", **post_kwargs):
                    res = client.login(login_with_cookies=True)
                self.assertFalse(res["status"])
                self.assertTrue(res.get("transient"))
                self.assertEqual(res.get("error_kind"), expected_kind)
                self.assertIn(expected_msg_part, res["msg"])
                self.assertNotIn("cookies 已失效", res["msg"])
                self.assertTrue(
                    is_cookie_verified("alice", sentinel_cookies),
                    "transient error must not invalidate cookie verify cache",
                )

    def test_expired_cookies_invalidate_cache_and_keep_password_fallback(self):
        sentinel_cookies = {"_uid": "alice-uid", "vc3": "prev-digest"}
        record_cookie_verified("alice", sentinel_cookies)

        # 1. Without password -> invalidates cache and returns expired message
        c_nopwd = Chaoxing(account=Account("alice", ""), tiku=None)
        self.addCleanup(c_nopwd.close)
        expired_resp = _resp(200, '<form action="fanyalogin"></form>', url="https://passport2.chaoxing.com/fanyalogin")
        with patch.object(c_nopwd.session_manager.get_session(), "post", return_value=expired_resp):
            res = c_nopwd.login(login_with_cookies=True)
        self.assertFalse(res["status"])
        self.assertFalse(res.get("transient", False))
        self.assertIn("cookies 已失效", res["msg"])
        self.assertFalse(is_cookie_verified("alice", sentinel_cookies))

        # 2. With password -> falls back to password login
        c_pwd = Chaoxing(account=Account("alice", "secret"), tiku=None)
        self.addCleanup(c_pwd.close)
        login_ok = _resp(200, json.dumps({"status": True, "msg2": "ok"}))
        login_ok.raise_for_status = Mock()
        with patch.object(c_pwd.session_manager.get_session(), "post", side_effect=[expired_resp, login_ok]) as post_mock:
            res = c_pwd.login(login_with_cookies=True)
        self.assertTrue(res["status"])
        self.assertEqual(post_mock.call_count, 2)


class TikuLiteralNoneOptionGuardSeamTests(unittest.TestCase):
    """Defect #4: Tiku.query allows literal 'None'/'null' iff it matches a real option."""

    def test_tiku_query_allows_literal_none_and_null_when_option_matches_and_rejects_otherwise(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cache = CacheDAO(file=str(Path(tmpdir) / "cache.json"))
            tiku = Tiku()
            tiku.DISABLE = False
            tiku.name = "MockTiku"

            with patch.object(CacheDAO, "get_shared", return_value=cache):
                # 1. Literal "None" matching an actual option is accepted
                tiku._query = lambda _q: "None"
                q_none_opt = {
                    "title": "Choose one",
                    "type": "single",
                    "options": "A. None\nB. All",
                }
                self.assertEqual(tiku.query(q_none_opt), "None")

                # 2. Literal "null" matching an actual option (case-insensitive) is accepted
                tiku._query = lambda _q: "null"
                q_null_opt = {
                    "title": "Default JSON literal",
                    "type": "single",
                    "options": "A. Null\nB. Undefined",
                }
                self.assertEqual(tiku.query(q_null_opt), "null")

                # 3. Literal "None" / "null" NOT matching any option is rejected
                q_other_opts = {
                    "title": "Pick language",
                    "type": "single",
                    "options": "A. Python\nB. Rust",
                }
                for sentinel in ("None", "null", "NULL", "  none  "):
                    with self.subTest(sentinel=sentinel, mode="with_options"):
                        tiku._query = lambda _q, _s=sentinel: _s
                        self.assertIsNone(tiku.query(q_other_opts))

                # 4. Literal "None" / "null" for optionless question is still rejected
                q_no_opts = {"title": "Fill in", "type": "completion"}
                for sentinel in ("None", "null"):
                    with self.subTest(sentinel=sentinel, mode="no_options"):
                        tiku._query = lambda _q, _s=sentinel: _s
                        self.assertIsNone(tiku.query(q_no_opts))


if __name__ == "__main__":
    unittest.main()
