import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

import requests

import app as web_app
import main
from api import privacy
from api.base import Chaoxing, StudyResult
from api.faceqr import (
    fill_tokens_from_job,
    has_face_demand,
    parse_hidden,
    parse_study_tokens,
    parse_tree_enc,
    poll_face_status,
    produce_face_qr,
)
from api.session import HTTP_TIMEOUT
from api.study_runner import ChapterResult, process_chapter, process_job
from api.task_state import TaskNotFound, TaskStore


class FaceQrParserTests(unittest.TestCase):
    def setUp(self):
        self._secrets_patch = patch.object(privacy, "_secrets", {})
        self._secrets_patch.start()
        self.addCleanup(self._secrets_patch.stop)

    def test_parse_tree_enc(self):
        html = '<script>var enc = "60f046f94cbf2eb5fc76ba2d0aedd470";</script>'
        self.assertEqual(parse_tree_enc(html), "60f046f94cbf2eb5fc76ba2d0aedd470")
        self.assertIsNone(parse_tree_enc("<html></html>"))

    def test_parse_hidden_accepts_either_attribute_order(self):
        self.assertEqual(parse_hidden('<input id="field" value="alpha"/>', "field"), "alpha")
        self.assertEqual(parse_hidden('<input value="beta" id="field"/>', "field"), "beta")
        self.assertEqual(parse_hidden('<input id="empty" value=""/>', "empty"), "")
        self.assertEqual(parse_hidden("<html></html>", "missing"), "")

    def test_face_demand_requires_exact_one(self):
        self.assertTrue(has_face_demand('<input id="videoCaptureGetQrStatuse" value="1"/>'))
        self.assertTrue(has_face_demand('<input value="1" id="videoCaptureGetQrStatuse"/>'))
        self.assertFalse(has_face_demand('<input id="videoCaptureGetQrStatuse" value="0"/>'))
        self.assertFalse(has_face_demand("<html></html>"))

    def test_parse_study_tokens_extracts_and_registers_secrets(self):
        html = (
            '<input id="fcclazzIdQr" value="106478659"/>'
            '<input value="course-1" id="fccourseIdQr"/>'
            '<script>var qr = "/qr/produce?uuid=secret-uuid-99&enc=secret-enc-99&clazzid=7";</script>'
        )
        tokens = parse_study_tokens(html)
        self.assertEqual(tokens["produceUuid"], "secret-uuid-99")
        self.assertEqual(tokens["produceEnc"], "secret-enc-99")
        self.assertEqual(tokens["fcclazzIdQr"], "106478659")
        self.assertEqual(tokens["fccourseIdQr"], "course-1")
        self.assertNotIn("secret-uuid-99", privacy.redact("failed uuid=secret-uuid-99"))
        self.assertNotIn("secret-enc-99", privacy.redact("failed enc=secret-enc-99"))
        self.assertIsNone(parse_study_tokens("<html>no token</html>"))


class FaceQrProtocolTests(unittest.TestCase):
    def setUp(self):
        self._secrets_patch = patch.object(privacy, "_secrets", {})
        self._secrets_patch.start()
        self.addCleanup(self._secrets_patch.stop)
        self.tokens = {
            "produceUuid": "produce-uuid-1234",
            "produceEnc": "produce-enc-5678",
            "fcclazzIdQr": "class-1",
            "videoJobId": "job-1",
            "chapterVideoObjectId": "object-1",
            "collectionTime": "0",
            "videoRandomCollectTime": "0",
            "mid": "mid-1",
            "chapterIdid": "chapter-1",
            "fccourseIdQr": "course-1",
            "fccpiQr": "cpi-1",
        }

    def test_fill_tokens_from_job_supplies_runtime_video_context(self):
        result = fill_tokens_from_job(
            self.tokens, {"jobid": "job-2", "objectid": "object-2", "mid": "mid-2"}, "chapter-2"
        )
        self.assertEqual(result["videoJobId"], "job-2")
        self.assertEqual(result["chapterVideoObjectId"], "object-2")
        self.assertEqual(result["mid"], "mid-2")
        self.assertEqual(result["chapterIdid"], "chapter-2")
        self.assertEqual(self.tokens["videoJobId"], "job-1")

    def test_produce_qr_sets_timeout_no_redirect_and_returns_status_context(self):
        session = Mock()
        session.get.side_effect = [
            Mock(
                status_code=200,
                json=lambda: {
                    "url": "encoded-url",
                    "qrcContentEnc": "qr-enc-secret",
                    "newUuid": "new-uuid-secret",
                    "newEnc": "new-enc-secret",
                },
            ),
            Mock(status_code=200, content=b"\x89PNG\r\n\x1a\nimage-data"),
        ]
        result = produce_face_qr(session, self.tokens)

        first_call = session.get.call_args_list[0]
        self.assertEqual(first_call.kwargs["timeout"], HTTP_TIMEOUT)
        self.assertIs(first_call.kwargs["allow_redirects"], False)
        self.assertEqual(first_call.kwargs["params"]["videojobid"], "job-1")

        second_call = session.get.call_args_list[1]
        self.assertEqual(second_call.kwargs["timeout"], HTTP_TIMEOUT)
        self.assertIs(second_call.kwargs["allow_redirects"], False)
        parsed = urlparse(second_call.args[0])
        self.assertEqual((parsed.scheme, parsed.netloc, parsed.path), ("https", "mooc1.chaoxing.com", "/mooc-ans/phone/course/qrc"))
        query = parse_qs(parsed.query)
        self.assertEqual(query["content"], ["encoded-url"])
        self.assertEqual(query["enc"], ["qr-enc-secret"])

        self.assertEqual(result["qr_base64"], "iVBORw0KGgppbWFnZS1kYXRh")
        self.assertEqual(result["status_tokens"]["uuid"], "new-uuid-secret")
        self.assertEqual(result["status_tokens"]["enc"], "new-enc-secret")
        self.assertEqual(result["status_tokens"]["chapterId"], "chapter-1")

        # 确认新凭据已注册脱敏
        self.assertNotIn("new-uuid-secret", privacy.redact("leaked new-uuid-secret"))
        self.assertNotIn("new-enc-secret", privacy.redact("leaked new-enc-secret"))

    def test_produce_qr_encodes_reserved_query_values(self):
        session = Mock()
        content_url = "https://qr.example/path?a=1&b=two+three#fragment"
        session.get.side_effect = [
            Mock(
                status_code=200,
                json=lambda: {"url": content_url, "qrcContentEnc": "enc+value&x", "newUuid": "u1234", "newEnc": "e1234"},
            ),
            Mock(status_code=200, content=b"\x89PNG\r\n\x1a\nimage-data"),
        ]
        produce_face_qr(session, self.tokens)
        image_url = session.get.call_args_list[1].args[0]
        query = parse_qs(urlparse(image_url).query)
        self.assertEqual(query["content"], [content_url])
        self.assertEqual(query["enc"], ["enc+value&x"])

    def test_produce_qr_rejects_redirect_invalid_json_missing_creds_and_non_png(self):
        # 302 redirect on /qr/produce
        session = Mock()
        session.get.return_value = Mock(status_code=302)
        with self.assertRaisesRegex(RuntimeError, "HTTP 302"):
            produce_face_qr(session, self.tokens)

        # Missing credentials
        session = Mock()
        session.get.return_value = Mock(status_code=200, json=lambda: {"url": "encoded-url", "qrcContentEnc": "qr-enc"})
        with self.assertRaisesRegex(RuntimeError, "状态凭据"):
            produce_face_qr(session, self.tokens)

        # Non-PNG image bytes
        session = Mock()
        session.get.side_effect = [
            Mock(status_code=200, json=lambda: {"url": "encoded-url", "qrcContentEnc": "qr-enc", "newUuid": "u1234", "newEnc": "e1234"}),
            Mock(status_code=200, content=b"<html>not a png</html>"),
        ]
        with self.assertRaisesRegex(RuntimeError, "PNG"):
            produce_face_qr(session, self.tokens)

        # Redirect on image fetch
        session = Mock()
        session.get.side_effect = [
            Mock(status_code=200, json=lambda: {"url": "encoded-url", "qrcContentEnc": "qr-enc", "newUuid": "u1234", "newEnc": "e1234"}),
            Mock(status_code=302, content=b"\x89PNG\r\n\x1a\n"),
        ]
        with self.assertRaisesRegex(RuntimeError, "HTTP 302"):
            produce_face_qr(session, self.tokens)

    def test_produce_qr_redacts_secrets_in_network_error(self):
        session = Mock()
        session.get.side_effect = requests.ConnectionError(
            "failed GET https://mooc1.chaoxing.com/mooc-ans/qr/produce?uuid=produce-uuid-1234&enc=produce-enc-5678"
        )
        with self.assertRaises(RuntimeError) as ctx:
            produce_face_qr(session, self.tokens)
        msg = str(ctx.exception)
        self.assertNotIn("produce-uuid-1234", msg)
        self.assertNotIn("produce-enc-5678", msg)

    def test_poll_status_protocol_values_and_request_options(self):
        session = Mock()
        session.get.return_value = Mock(status_code=202)
        res = poll_face_status(session, {"uuid": "poll-uuid-1234", "enc": "poll-enc-5678"})
        self.assertTrue(res["done"])
        self.assertFalse(res["failed"])
        self.assertEqual(session.get.call_args.kwargs["timeout"], HTTP_TIMEOUT)
        self.assertIs(session.get.call_args.kwargs["allow_redirects"], False)

        session.get.return_value = Mock(status_code=200, json=lambda: {"status": 1, "code": 0})
        self.assertEqual(poll_face_status(session, {})["done"], True)

        session.get.return_value = Mock(status_code=200, json=lambda: {"status": 0, "code": None})
        state = poll_face_status(session, {})
        self.assertFalse(state["done"])
        self.assertFalse(state["failed"])

        for status in (-1, 2, None):
            session.get.return_value = Mock(status_code=200, json=lambda s=status: {"status": s})
            with self.subTest(status=status):
                self.assertTrue(poll_face_status(session, {})["failed"])

        for bad_http in (302, 500):
            session.get.return_value = Mock(status_code=bad_http)
            with self.subTest(http=bad_http):
                self.assertTrue(poll_face_status(session, {})["failed"])

        session.get.return_value = Mock(status_code=200, json=Mock(side_effect=ValueError("bad json")))
        self.assertTrue(poll_face_status(session, {})["failed"])

    def test_poll_status_redacts_network_error(self):
        session = Mock()
        session.get.side_effect = requests.Timeout("uuid=poll-uuid-9999&enc=poll-enc-9999")
        res = poll_face_status(session, {"uuid": "poll-uuid-9999", "enc": "poll-enc-9999"})
        self.assertTrue(res["failed"])
        self.assertNotIn("poll-uuid-9999", res["error"])
        self.assertNotIn("poll-enc-9999", res["error"])


class ChaoxingFaceQrTests(unittest.TestCase):
    def setUp(self):
        self.course = {"courseId": "course-1", "clazzId": "class-1", "cpi": "cpi-1", "title": "测试课程"}
        self.points = [{"id": str(index), "title": f"chapter-{index}"} for index in range(6)]
        self.tree_html = '<script>var enc = "60f046f94cbf2eb5fc76ba2d0aedd470";</script>'
        self.tokens_html = (
            '<input id="videoCaptureGetQrStatuse" value="1"/>'
            '<input id="videoJobId" value=""/>'
            '<input id="chapterVideoObjectId" value=""/>'
            '<input id="fcclazzIdQr" value="class-1"/>'
            '<input id="fccourseIdQr" value="course-1"/>'
            '<input id="fccpiQr" value="cpi-1"/>'
            '<script>"/qr/produce?uuid=u-1234&enc=e-1234"</script>'
        )
        self.payload = {"qr_base64": "cG5n", "status_tokens": {"uuid": "u-1234"}}
        self.session = Mock()
        self.session.get.side_effect = lambda url, **kwargs: Mock(
            status_code=200,
            text=self.tree_html if "studentcourse" in url else self.tokens_html,
        )
        self.chaoxing = Chaoxing()
        self.chaoxing.session_manager = Mock()
        self.chaoxing.session_manager.get_session.return_value = self.session

    @patch("api.base.produce_face_qr")
    def test_face_qr_uses_instance_session_manager_and_passed_job(self, produce):
        produce.side_effect = lambda session, tokens: {"qr_base64": "cG5n", "status_tokens": tokens}
        blocked_job = {"jobid": "j5", "objectid": "o5"}

        result = self.chaoxing.get_face_qr(self.course, self.points[5], blocked_job)

        self.assertEqual(result[0], "chapter-5")
        self.assertEqual(result[1]["qr_base64"], "cG5n")
        self.assertIs(result[2], self.session)
        self.chaoxing.session_manager.get_session.assert_called_once()
        self.assertEqual(self.session.get.call_count, 2)
        for call in self.session.get.call_args_list:
            self.assertEqual(call.kwargs["timeout"], HTTP_TIMEOUT)
            self.assertIs(call.kwargs["allow_redirects"], False)
        tokens = produce.call_args.args[1]
        self.assertEqual(tokens["videoJobId"], "j5")
        self.assertEqual(tokens["chapterVideoObjectId"], "o5")
        self.assertEqual(tokens["chapterIdid"], "5")

    @patch("api.base.produce_face_qr")
    def test_face_qr_matches_page_video_ids_when_job_omitted(self, produce):
        self.tokens_html = self.tokens_html.replace('id="videoJobId" value=""', 'id="videoJobId" value="j2"')
        self.tokens_html = self.tokens_html.replace('id="chapterVideoObjectId" value=""', 'id="chapterVideoObjectId" value="o2"')
        self.chaoxing.get_job_list = Mock(return_value=([
            {"type": "video", "jobid": "j1", "objectid": "o1"},
            {"type": "video", "jobid": "j2", "objectid": "o2"},
        ], {}))
        produce.return_value = self.payload

        result = self.chaoxing.get_face_qr(self.course, self.points[3])

        self.assertEqual(result[:2], ("chapter-3", self.payload))
        self.chaoxing.get_job_list.assert_called_once()
        self.assertEqual(produce.call_args.args[1]["videoJobId"], "j2")
        self.assertEqual(produce.call_args.args[1]["chapterVideoObjectId"], "o2")

    def test_face_qr_returns_none_when_cancelled_or_missing_tokens(self):
        self.assertIsNone(self.chaoxing.get_face_qr(self.course, self.points[0], cancel_check=lambda: True))
        self.session.get.assert_not_called()

        self.session.get.side_effect = lambda url, **kwargs: Mock(status_code=200, text="<html></html>")
        self.assertIsNone(self.chaoxing.get_face_qr(self.course, self.points[0], {"jobid": "j0"}))
        self.assertEqual(self.session.get.call_count, 1)

    def test_forbidden_video_is_preserved_without_audio_fallback(self):
        chaoxing = Mock()
        chaoxing.study_video.return_value = StudyResult.FORBIDDEN
        result = process_job(
            chaoxing,
            {"title": "课程"},
            {"type": "video", "jobid": "job-1"},
            {},
            1.0,
        )
        self.assertIs(result, StudyResult.FORBIDDEN)
        self.assertTrue(result.is_failure())
        chaoxing.study_video.assert_called_once()


class FaceVerifyRunnerAndCliTests(unittest.TestCase):
    def test_process_job_retries_video_once_after_face_verify_success(self):
        chaoxing = Mock()
        chaoxing.study_video.side_effect = [StudyResult.FORBIDDEN, StudyResult.SUCCESS]
        session = object()
        chaoxing.get_face_qr.return_value = (
            "第一章",
            {"qr_base64": "cG5n", "status_tokens": {"uuid": "u-1234", "enc": "e-1234"}},
            session,
        )
        seen_payloads = []

        def handler(payload):
            seen_payloads.append(payload)
            return {"status": "verified"}

        result = process_job(
            chaoxing,
            {"courseId": "c1", "title": "测试课"},
            {"type": "video", "jobid": "job-1", "name": "视频1"},
            {},
            1.0,
            point={"id": "p1", "title": "第一章"},
            face_verify_handler=handler,
        )
        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertEqual(chaoxing.study_video.call_count, 2)
        self.assertEqual(len(seen_payloads), 1)
        self.assertEqual(seen_payloads[0]["chapter_name"], "第一章")
        self.assertEqual(seen_payloads[0]["qr_data_uri"], "data:image/png;base64,cG5n")
        self.assertIs(seen_payloads[0]["session"], session)

    def test_process_chapter_skips_video_when_face_verify_skipped(self):
        chaoxing = Mock(session_manager=None)
        chaoxing.rate_limiter = Mock()
        chaoxing.get_job_list.return_value = ([{"type": "video", "jobid": "j1", "name": "v1"}], {})
        chaoxing.study_video.return_value = StudyResult.FORBIDDEN
        chaoxing.get_face_qr.return_value = (
            "第一章",
            {"qr_base64": "cG5n", "status_tokens": {"uuid": "u1"}},
            object(),
        )
        result = process_chapter(
            chaoxing,
            {"courseId": "c1", "title": "测试课"},
            {"id": "p1", "title": "第一章", "has_finished": False},
            1.0,
            {"face_verify_handler": lambda _payload: {"status": "skipped"}},
        )
        self.assertEqual(result, ChapterResult.SKIPPED)
        chaoxing.study_video.assert_called_once()

    def test_cli_wait_for_face_verification_writes_polls_and_cleans_file(self):
        with patch("main.poll_face_status", side_effect=[{"done": False, "failed": False}, {"done": True, "failed": False}]) as poll, \
             patch("main.time.sleep") as sleep, \
             patch("main.tempfile.NamedTemporaryFile") as named_file, \
             patch("main.os.unlink") as unlink, \
             patch("builtins.print") as output:
            handle = Mock()
            handle.name = "face_qr_tmp.png"
            named_file.return_value.__enter__.return_value = handle
            named_file.return_value.__exit__.return_value = False

            result = main.wait_for_face_verification(
                {
                    "chapter_name": "第一章",
                    "qr_base64": "data:image/png;base64,cG5n",
                    "status_tokens": {"uuid": "u-1"},
                    "session": object(),
                }
            )
        self.assertEqual(result, {"status": "verified"})
        self.assertEqual(poll.call_count, 2)
        handle.write.assert_called_once_with(b"png")
        sleep.assert_called_once_with(3.0)
        unlink.assert_called_once_with("face_qr_tmp.png")
        self.assertTrue(any("face_qr_tmp.png" in str(call) for call in output.call_args_list))

    def test_cli_wait_for_face_verification_cleans_file_on_cancel_and_interrupt(self):
        with patch("main.poll_face_status") as poll, \
             patch("main.tempfile.NamedTemporaryFile") as named_file, \
             patch("main.os.unlink") as unlink, \
             patch("builtins.print"):
            handle = Mock()
            handle.name = "cancel_qr.png"
            named_file.return_value.__enter__.return_value = handle
            named_file.return_value.__exit__.return_value = False
            result = main.wait_for_face_verification(
                {"chapter_name": "第一章", "qr_base64": "cG5n", "status_tokens": {}, "session": object()},
                cancel_check=lambda: True,
            )
        self.assertEqual(result, {"status": "cancelled"})
        poll.assert_not_called()
        unlink.assert_called_once_with("cancel_qr.png")

        with patch("main.poll_face_status", return_value={"done": False, "failed": False}), \
             patch("main.time.sleep", side_effect=KeyboardInterrupt), \
             patch("main.tempfile.NamedTemporaryFile") as named_file, \
             patch("main.os.unlink") as unlink, \
             patch("builtins.print"):
            handle = Mock()
            handle.name = "interrupt_qr.png"
            named_file.return_value.__enter__.return_value = handle
            named_file.return_value.__exit__.return_value = False
            with self.assertRaises(KeyboardInterrupt):
                main.wait_for_face_verification(
                    {"chapter_name": "第一章", "qr_base64": "cG5n", "status_tokens": {}, "session": object()}
                )
        unlink.assert_called_once_with("interrupt_qr.png")


class TaskStoreAndApiFaceVerifyTests(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore(ttl_seconds=60)
        self.addCleanup(self.store.close)
        self.task_id = self.store.create("alice", {"progress": 0}, {"courses": []})

    def test_wait_for_face_verify_exposes_safe_status_and_resolves_on_poll_done(self):
        poll_calls = []

        def fake_poller(_session, _tokens):
            poll_calls.append(1)
            if len(poll_calls) == 1:
                return {"done": False, "failed": False, "status": 0, "code": None}
            return {"done": True, "failed": False, "status": 1, "code": None}

        result_box = {}

        def worker():
            result_box["outcome"] = self.store.wait_for_face_verify(
                self.task_id,
                {
                    "course_name": "高数",
                    "chapter_name": "第一章",
                    "job_name": "1.1 极限.mp4",
                    "qr_base64": "cG5n",
                    "status_tokens": {"uuid": "secret-uuid-999", "enc": "secret-enc-999"},
                    "session": object(),
                },
                poll_interval=0.05,
                poller=fake_poller,
            )

        thread = threading.Thread(target=worker)
        thread.start()

        deadline = time.monotonic() + 2.0
        seen_pending = None
        while time.monotonic() < deadline:
            pending = self.store.get_status(self.task_id).get("pending_face_verify")
            if pending:
                seen_pending = pending
                break
            time.sleep(0.01)

        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result_box["outcome"], {"status": "verified"})
        self.assertIsNotNone(seen_pending)
        self.assertEqual(seen_pending["chapter_name"], "第一章")
        self.assertEqual(seen_pending["qr_base64"], "data:image/png;base64,cG5n")
        self.assertNotIn("status_tokens", seen_pending)
        self.assertNotIn("session", seen_pending)
        self.assertNotIn("secret-uuid-999", str(seen_pending))
        self.assertNotIn("pending_face_verify", self.store.get_status(self.task_id))

    def test_face_verify_skip_endpoint_and_cancel_unblock_immediately(self):
        with patch.object(web_app, "task_store", self.store):
            client = web_app.app.test_client()
            result_box = {}

            def worker():
                result_box["outcome"] = self.store.wait_for_face_verify(
                    self.task_id,
                    {"course_name": "计网", "chapter_name": "第二章", "qr_base64": "cG5n", "status_tokens": {}, "session": object()},
                    poll_interval=10.0,
                    poller=lambda _s, _t: {"done": False, "failed": False, "status": 0, "code": None},
                )

            thread = threading.Thread(target=worker)
            thread.start()

            deadline = time.monotonic() + 2.0
            pending = None
            while time.monotonic() < deadline:
                pending = self.store.get_status(self.task_id).get("pending_face_verify")
                if pending:
                    break
                time.sleep(0.01)
            self.assertIsNotNone(pending)

            # Wrong account -> 404
            resp_404 = client.post(
                f"/api/task/{self.task_id}/face-verify",
                json={"username": "bob", "action": "skip", "verify_id": pending["verify_id"]},
            )
            self.assertEqual(resp_404.status_code, 404)

            # Bad action -> 400
            resp_400 = client.post(
                f"/api/task/{self.task_id}/face-verify",
                json={"username": "alice", "action": "invalid"},
            )
            self.assertEqual(resp_400.status_code, 400)

            # Valid skip -> 200 and wakes worker immediately
            resp_200 = client.post(
                f"/api/task/{self.task_id}/face-verify",
                json={"username": "alice", "action": "skip", "verify_id": pending["verify_id"]},
            )
            self.assertEqual(resp_200.status_code, 200)
            self.assertTrue(resp_200.get_json()["status"])

            thread.join(timeout=2.0)
            self.assertFalse(thread.is_alive())
            self.assertEqual(result_box["outcome"], {"status": "skipped"})
            self.assertNotIn("pending_face_verify", self.store.get_status(self.task_id))

    def test_cancel_unblocks_waiting_face_verify(self):
        result_box = {}

        def worker():
            result_box["outcome"] = self.store.wait_for_face_verify(
                self.task_id,
                {"course_name": "高数", "chapter_name": "第三章", "qr_base64": "cG5n", "status_tokens": {}, "session": object()},
                poll_interval=10.0,
                poller=lambda _s, _t: {"done": False, "failed": False, "status": 0, "code": None},
            )

        thread = threading.Thread(target=worker)
        thread.start()

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            if self.store.get_status(self.task_id).get("pending_face_verify"):
                break
            time.sleep(0.01)

        self.store.request_cancel(self.task_id, "alice")
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result_box["outcome"], {"status": "cancelled"})
        self.assertNotIn("pending_face_verify", self.store.get_status(self.task_id))


if __name__ == "__main__":
    unittest.main()
