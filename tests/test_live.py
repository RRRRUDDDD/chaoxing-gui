"""Tests for live attachment requests, metrics extraction, and LiveProcessor."""

import json
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import api.study_runner as study_runner
from api.base import StudyResult
from api.decode import decode_course_card
from api.live import Live, _is_live_finish_success, extract_live_metrics
from api.live_process import LiveProcessor, MIN_HEARTBEAT_INTERVAL
from tests.test_decode_jobs import card_page


def make_live(stream_name="直播流-1", vdoid="vd-1", *, extra_prop=None, top_extra=None):
    prop = {"streamName": stream_name, "vdoid": vdoid, "liveId": "L1", "_jobid": "j-1"}
    if extra_prop:
        prop.update(extra_prop)
    attachment = {"property": prop}
    if top_extra:
        attachment.update(top_extra)
    defaults = {"userid": "u-1", "clazzId": "c-1", "knowledgeid": "k-1"}
    return Live(attachment, defaults, "course-1", Mock())


class LiveRequestUrlTests(unittest.TestCase):
    def test_do_finish_encodes_attachment_params(self):
        live = make_live(stream_name="a&b c")
        live.session.get.return_value = Mock(text="@success", status_code=200)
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
        self.assertEqual(live.session.get.call_args.kwargs["headers"]["Connection"], "close")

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
        self.assertEqual(live.session.get.call_args.kwargs["headers"]["Connection"], "close")

    def test_get_status_falls_back_to_top_level_jobid_and_hydrates_missing_stream_params(self):
        live = make_live(
            stream_name="",
            vdoid="",
            extra_prop={"_jobid": ""},
            top_extra={"jobid": "top-job-9"},
        )
        live.session.get.side_effect = [
            Mock(
                text=json.dumps({
                    "temp": {
                        "data": {
                            "streamName": "hydrated-stream",
                            "vdoid": 0,
                            "duration": "120",
                            "title": "回填直播标题",
                        }
                    }
                })
            ),
            Mock(text="@success", status_code=200),
        ]
        status = live.get_status()
        self.assertIsInstance(status, dict)
        self.assertEqual(live.name, "回填直播标题")
        status_query = parse_qs(urlsplit(live.session.get.call_args_list[0].args[0]).query)
        self.assertEqual(status_query["jobid"], ["top-job-9"])

        self.assertTrue(live.do_finish())
        finish_query = parse_qs(urlsplit(live.session.get.call_args_list[1].args[0]).query)
        self.assertEqual(finish_query["streamName"], ["hydrated-stream"])
        self.assertEqual(finish_query["vdoid"], ["0"])

    def test_missing_params_are_reported_not_requested(self):
        live = make_live(stream_name="")
        self.assertFalse(live.do_finish())
        self.assertEqual(live.last_finish_error, "missing_params")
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
                live.session.get.return_value = Mock(text=body, status_code=200)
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
                live.session.get.return_value = Mock(text=body, status_code=200)
                self.assertFalse(live.do_finish())

    def test_extract_live_metrics_supports_nested_formats_and_timestamps(self):
        metrics = extract_live_metrics({
            "temp": {
                "data": {
                    "startTime": 1700000000000,
                    "endTime": 1700001800000,
                    "watchTime": "600",
                    "needDuration": 1200,
                    "isPassed": 0,
                    "liveStatus": "2",
                    "streamName": "s-1",
                    "videoId": "v-1",
                }
            }
        })
        self.assertEqual(metrics["duration"], 1800.0)
        self.assertEqual(metrics["watched"], 600.0)
        self.assertEqual(metrics["required_duration"], 1200.0)
        self.assertIs(metrics["is_passed"], False)
        self.assertEqual(metrics["live_status"], 2)
        self.assertEqual(metrics["stream_name"], "s-1")
        self.assertEqual(metrics["vdoid"], "v-1")


class LiveProcessorTests(unittest.TestCase):
    def test_rejects_invalid_speed_values(self):
        live = Mock(name="live")
        for bad_speed in (0, -1, float("nan"), float("inf"), True, "2"):
            with self.subTest(speed=bad_speed):
                self.assertFalse(LiveProcessor.run_live(live, speed=bad_speed))
        live.get_status.assert_not_called()

    def test_already_passed_live_completes_immediately(self):
        live = Mock(name="passed-live")
        live.get_status.return_value = {
            "temp": {"data": {"duration": 1800, "isPassed": True}}
        }
        progress = []
        self.assertTrue(
            LiveProcessor.run_live(
                live,
                speed=1.0,
                progress_callback=lambda cur, total: progress.append((cur, total)),
            )
        )
        live.do_finish.assert_not_called()
        self.assertEqual(progress[-1], (1800.0, 1800.0))

    def test_unstarted_live_without_replay_aborts_without_waiting(self):
        live = make_live(stream_name="", vdoid="")
        live.session.get.return_value = Mock(
            text=json.dumps({"temp": {"data": {"liveStatus": 0, "duration": 0}}})
        )
        with patch("api.base.time.sleep") as mock_sleep:
            self.assertFalse(LiveProcessor.run_live(live, speed=1.0))
        mock_sleep.assert_not_called()

    def test_speed_does_not_double_divide_total_duration_and_clamps_high_speed(self):
        live = Mock(name="speed-live")
        live.get_status.return_value = {"temp": {"data": {"duration": 300}}}
        live.do_finish.return_value = True

        slept = []
        with patch("api.base.time.sleep", side_effect=lambda d: slept.append(d)):
            self.assertTrue(LiveProcessor.run_live(live, speed=2.0))

        # 300s at 2x should sleep ~150s (NOT 75s from speed^2) and send initial + 5 heartbeats
        self.assertAlmostEqual(sum(slept), 150.0, delta=0.5)
        self.assertEqual(live.do_finish.call_count, 6)

        # Extreme speed is clamped by MIN_HEARTBEAT_INTERVAL (15s per 59s logical step)
        live.do_finish.reset_mock()
        slept.clear()
        with patch("api.base.time.sleep", side_effect=lambda d: slept.append(d)):
            self.assertTrue(LiveProcessor.run_live(live, speed=10.0))
        expected_clamped = 300.0 / (59.0 / MIN_HEARTBEAT_INTERVAL)
        self.assertAlmostEqual(sum(slept), expected_clamped, delta=0.5)

    def test_resumes_from_watched_duration_and_emits_continuous_progress(self):
        live = Mock(name="resume-live")
        live.get_status.side_effect = [
            {"temp": {"data": {"duration": 300, "watchTime": 240}}},
            {"temp": {"data": {"duration": 300, "watchTime": 300, "isPassed": True}}},
        ]
        live.do_finish.return_value = True

        slept = []
        progress = []
        with patch("api.base.time.sleep", side_effect=lambda d: slept.append(d)):
            self.assertTrue(
                LiveProcessor.run_live(
                    live,
                    speed=1.0,
                    progress_callback=lambda cur, total: progress.append((cur, total)),
                )
            )

        self.assertAlmostEqual(sum(slept), 60.0, delta=0.5)
        self.assertEqual(live.do_finish.call_count, 2)
        self.assertEqual(progress[0], (240.0, 300.0))
        self.assertEqual(progress[-1], (300.0, 300.0))
        # Ensure fine-grained progress updates keep UI active_jobs fresh
        self.assertGreater(len(progress), 30)

    def test_periodic_status_poll_finishes_early_when_platform_marks_passed(self):
        live = Mock(name="early-pass")
        live.get_status.side_effect = [
            {"temp": {"data": {"duration": 1800, "watchTime": 0}}},
            {"temp": {"data": {"duration": 1800, "watchTime": 300, "isPassed": True}}},
        ]
        live.do_finish.return_value = True

        slept = []
        with patch("api.base.time.sleep", side_effect=lambda d: slept.append(d)):
            self.assertTrue(LiveProcessor.run_live(live, speed=1.0))

        # Stops after the 5th heartbeat poll (initial + 4 intervals = 4 * 59s)
        self.assertEqual(live.do_finish.call_count, 5)
        self.assertLess(sum(slept), 300.0)

    def test_falls_back_to_1x_topup_when_server_watched_time_lags_behind_speed(self):
        live = Mock(name="topup-live")
        live.get_status.side_effect = [
            {"temp": {"data": {"duration": 120, "watchTime": 0, "isPassed": False}}},
            # After 2x run (60s wall-clock), server only counted 60s
            {"temp": {"data": {"duration": 120, "watchTime": 60, "isPassed": False}}},
            # After 1x top-up of remaining 60s, server confirms passed
            {"temp": {"data": {"duration": 120, "watchTime": 120, "isPassed": True}}},
        ]
        live.do_finish.return_value = True

        slept = []
        with patch("api.base.time.sleep", side_effect=lambda d: slept.append(d)):
            self.assertTrue(LiveProcessor.run_live(live, speed=2.0))

        # 60s (initial 2x run) + 60s (1x top-up) = 120s
        self.assertAlmostEqual(sum(slept), 120.0, delta=0.5)

    def test_transient_mid_stream_failure_is_tolerated_until_consecutive_limit(self):
        live = Mock(name="flaky-live")
        live.get_status.return_value = {"temp": {"data": {"duration": 120}}}
        # Initial succeeds; next beat fails twice (attempt + retry), then recovers on subsequent cycle
        live.do_finish.side_effect = [True, False, False, True, True]

        with patch("api.base.time.sleep"):
            self.assertTrue(LiveProcessor.run_live(live, speed=1.0))
        self.assertEqual(live.do_finish.call_count, 5)

    def test_status_fetch_retries_once_on_transient_failure(self):
        live = Mock(name="retry-status")
        live.get_status.side_effect = [None, {"temp": {"data": {"duration": 59}}}]
        live.do_finish.return_value = True

        with patch("api.base.time.sleep"):
            self.assertTrue(LiveProcessor.run_live(live, speed=1.0))
        self.assertEqual(live.get_status.call_count, 2)


class LiveDecodeAndRunnerIntegrationTests(unittest.TestCase):
    def test_decode_live_card_extracts_fallback_jobid_and_vdoid(self):
        card = {
            "type": "live",
            "job": True,
            "jobid": "",
            "property": {"_jobid": "prop-job-1", "liveId": "L-99", "vdoId": "V-88", "name": "直播名称"},
        }
        pending, _ = decode_course_card(card_page([card]))
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["jobid"], "prop-job-1")
        self.assertEqual(pending[0]["name"], "直播名称")
        self.assertEqual(pending[0]["vdoid"], "V-88")

        card.pop("job")
        card["isPassed"] = True
        _, info = decode_course_card(card_page([card]))
        self.assertEqual(info["passed_jobs"][0]["jobid"], "prop-job-1")

    def test_process_job_forwards_point_knowledgeid_and_progress_callback(self):
        client = Mock()
        client.get_uid.return_value = "u-1"
        client.session_manager.get_session.return_value = Mock()
        course = {"courseId": "c-1", "clazzId": "cl-1", "title": "直播课", "cpi": "cpi-1"}
        job = {"type": "live", "jobid": "j-1", "name": "第一节直播", "property": {"liveId": "L1"}}
        point = {"id": "kp-fallback", "title": "第一章"}
        observed_progress = []

        def fake_run_live(live_obj, speed, cancel_check=None, progress_callback=None):
            self.assertEqual(live_obj.defaults["knowledgeid"], "kp-fallback")
            self.assertEqual(live_obj.defaults["cpi"], "cpi-1")
            self.assertIsNotNone(progress_callback)
            progress_callback(30.0, 60.0)
            return True

        with patch("api.study_runner.LiveProcessor.run_live", side_effect=fake_run_live):
            result = study_runner.process_job(
                client,
                course,
                job,
                {"knowledgeid": ""},
                1.5,
                progress_callback=lambda c, j, cur, total: observed_progress.append((c["courseId"], j["jobid"], cur, total)),
                point=point,
            )

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertEqual(observed_progress, [("c-1", "j-1", 30.0, 60.0)])


if __name__ == "__main__":
    unittest.main()
