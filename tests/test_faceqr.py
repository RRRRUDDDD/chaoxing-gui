import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

import requests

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
from api.study_runner import process_job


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


if __name__ == "__main__":
    unittest.main()
