"""Tests for live attachment request URLs (encoding of attachment params)."""

import unittest
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

from api.live import Live, _is_live_finish_success


def make_live(stream_name="直播流-1", vdoid="vd-1"):
    attachment = {"property": {"streamName": stream_name, "vdoid": vdoid,
                               "liveId": "L1", "_jobid": "j-1"}}
    defaults = {"userid": "u-1", "clazzId": "c-1", "knowledgeid": "k-1"}
    return Live(attachment, defaults, "course-1", Mock())


class LiveRequestUrlTests(unittest.TestCase):
    def test_do_finish_encodes_attachment_params(self):
        live = make_live(stream_name="a&b c")
        live.session.get.return_value = Mock(text="@success")
        self.assertTrue(live.do_finish())
        parsed = urlsplit(live.session.get.call_args.args[0])
        query = parse_qs(parsed.query)
        self.assertEqual((parsed.scheme, parsed.netloc, parsed.path),
                         ("https", "zhibo.chaoxing.com", "/saveTimePc"))
        self.assertEqual(query["streamName"], ["a&b c"])
        self.assertEqual(query["vdoid"], ["vd-1"])
        self.assertEqual(query["userId"], ["u-1"])
        self.assertEqual(query["courseId"], ["course-1"])
        self.assertEqual(query["isStart"], ["0"])

    def test_get_status_encodes_attachment_params(self):
        live = make_live()
        live.session.get.return_value = Mock(text='{"temp": {}}')
        self.assertEqual(live.get_status(), {"temp": {}})
        parsed = urlsplit(live.session.get.call_args.args[0])
        query = parse_qs(parsed.query)
        self.assertEqual((parsed.netloc, parsed.path),
                         ("mooc1.chaoxing.com", "/ananas/live/liveinfo"))
        self.assertEqual(query["liveid"], ["L1"])
        self.assertEqual(query["jobid"], ["j-1"])
        self.assertEqual(query["ut"], ["s"])

    def test_missing_params_are_reported_not_requested(self):
        live = make_live(stream_name="")
        self.assertFalse(live.do_finish())
        live.session.get.assert_not_called()

    def test_do_finish_response_parsing_handles_legacy_json_and_failures(self):
        success_payloads = [
            "@success",
            "  @success \n",
            '{"result":1,"msg":"","legacy":"@success","data":{"accepted":true,"live":{"id":1}}}',
            '{"result":1,"msg":"","data":{"accepted":true}}',
            '{"result":"1","msg":"ok"}',
            '{"result":true,"data":{}}',
            '{"result":0,"legacy":"@success"}',
        ]
        for body in success_payloads:
            with self.subTest(success_body=body):
                self.assertTrue(_is_live_finish_success(body))
                live = make_live()
                live.session.get.return_value = Mock(text=body)
                self.assertTrue(live.do_finish())

        failure_payloads = [
            "",
            "error",
            "<html>502 Bad Gateway</html>",
            '{"result":0,"msg":"failed"}',
            '{"result":1,"msg":"","data":{"accepted":false}}',
            '{"result":false,"data":{"accepted":true}}',
            '["@success"]',
        ]
        for body in failure_payloads:
            with self.subTest(failure_body=body):
                self.assertFalse(_is_live_finish_success(body))
                live = make_live()
                live.session.get.return_value = Mock(text=body)
                self.assertFalse(live.do_finish())


if __name__ == "__main__":
    unittest.main()
