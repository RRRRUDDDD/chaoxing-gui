"""Console logging must survive a missing stderr and stay plain on pipes."""

import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# stderr is None while api.logger is imported, exactly like the console=False
# exe, and is redirected afterwards (app.py swaps in devnull the same way).
SCRIPT = r"""
import io, sys
real = sys.stderr
sys.stderr = None
from api.logger import logger
captured = io.StringIO()
sys.stderr = captured
for index in range(3):
    logger.info("line {}", index)
logger.debug("hidden debug")
logger.complete()
sys.stderr = real
sys.stdout.write(captured.getvalue())
"""


class ConsoleLoggerTests(unittest.TestCase):
    def test_late_stderr_receives_plain_lines_without_sink_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {**os.environ, "PYTHONPATH": ROOT, "PYTHONUTF8": "1"}
            result = subprocess.run(
                [sys.executable, "-c", SCRIPT], cwd=directory, env=env,
                capture_output=True, text=True, encoding="utf-8", timeout=60,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        output = result.stdout
        self.assertNotIn("Logging error in Loguru Handler", output + result.stderr)
        for index in range(3):
            self.assertIn(f"line {index}", output)
        self.assertNotIn("\x1b[", output)
        self.assertNotIn("hidden debug", output)

    def test_non_tty_pipe_reconfigures_to_utf8_for_chinese_output(self):
        script = r"""
import io, sys
buf = io.BytesIO()
gbk_stream = io.TextIOWrapper(buf, encoding="gbk", errors="strict")
real = sys.stderr
sys.stderr = gbk_stream
from api.logger import logger
logger.info("中文日志输出：任务完成 ✅")
logger.complete()
gbk_stream.flush()
sys.stderr = real
raw = buf.getvalue()
# Must be valid UTF-8 with no U+FFFD replacement characters
text = raw.decode("utf-8")
assert "中文日志输出：任务完成 ✅" in text, text
assert "\ufffd" not in text, text
sys.stdout.write(text)
"""
        with tempfile.TemporaryDirectory() as directory:
            env = {**os.environ, "PYTHONPATH": ROOT}
            env.pop("PYTHONUTF8", None)
            env.pop("PYTHONIOENCODING", None)
            result = subprocess.run(
                [sys.executable, "-c", script], cwd=directory, env=env,
                capture_output=True, text=True, encoding="utf-8", timeout=60,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("中文日志输出：任务完成 ✅", result.stdout)
        self.assertNotIn("\ufffd", result.stdout)

    def test_ensure_utf8_streams_handles_broken_reconfigure(self):
        from api.logger import ensure_utf8_streams

        class BrokenStream:
            encoding = "gbk"

            def reconfigure(self, **kwargs):
                raise OSError("cannot reconfigure")

        ensure_utf8_streams(None, object(), BrokenStream())

    def test_tiku_query_and_apply_work_answer_truncate_and_deduplicate_long_logs(self):
        from unittest.mock import Mock, patch
        from api.answer import Tiku
        from api.base import Account, Chaoxing
        from api.logger import logger

        long_title = "材料题干：" + ("甲" * 1200)
        long_answer = "简答正文：" + ("乙" * 1200)

        tiku = Tiku()
        tiku.DISABLE = False
        tiku.name = "测试题库"
        tiku._query = Mock(return_value=long_answer)

        records = []
        sink_id = logger.add(lambda msg: records.append((msg.record["level"].name, msg.record["message"])), level="DEBUG")
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                from api.tiku_base import CacheDAO

                cache_dao = CacheDAO(os.path.join(tmpdir, "cache.json"))
                with patch.object(CacheDAO, "get_shared", return_value=cache_dao):
                    q = {
                        "id": "q-long",
                        "title": long_title,
                        "type": "shortanswer",
                        "options": "",
                        "answerField": {"answerq-long": "", "answertypeq-long": "4"},
                    }
                    res = tiku.query(q)
                    self.assertEqual(res, long_answer)
                    tiku_logs = list(records)
                    self.assertTrue(tiku_logs)
                    for level, msg in tiku_logs:
                        self.assertIn("[truncated", msg)
                        if level == "INFO":
                            self.assertLess(len(msg), 600)
                        elif level == "DEBUG":
                            self.assertLess(len(msg), 650)

                    client = Chaoxing(account=Account("logtest", "secret"), tiku=tiku)
                    self.addCleanup(client.close)
                    records.clear()
                    found = client._apply_work_answer(q, res, "")
                    self.assertTrue(found)
            logger.complete()
        finally:
            logger.remove(sink_id)

        info_messages = [msg for level, msg in records if level == "INFO"]
        self.assertEqual(len(info_messages), 1, f"expected 1 deduplicated INFO line, got: {info_messages}")
        self.assertIn("[truncated", info_messages[0])
        self.assertLess(len(info_messages[0]), 600)
        self.assertNotIn("甲" * 500, info_messages[0])
        self.assertNotIn("乙" * 500, info_messages[0])

    def test_get_job_list_logs_single_debug_summary_without_info_or_trace_spam(self):
        import json
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        import requests
        from api.base import Account, Chaoxing
        from api.logger import logger

        def make_resp(text):
            r = requests.Response()
            r.status_code = 200
            r.encoding = "utf-8"
            r._content = text.encode("utf-8")
            r.url = "https://mooc1.chaoxing.com/mooc-ans/knowledge/cards"
            return r

        page0 = "<script>mArg=" + json.dumps({
            "attachments": [{"type": "document", "job": True, "jobid": "d1"}],
            "defaults": {"knowledgeid": "k1"},
        }) + ";</script>"
        page1 = "<script>mArg=" + json.dumps({
            "attachments": [{"type": "document", "jobid": "d2", "isPassed": True}],
            "defaults": {"knowledgeid": "k1"},
        }) + ";</script>"

        client = Chaoxing(account=Account("logtest2", "secret"), tiku=None)
        client.rate_limiter = Mock()
        self.addCleanup(client.close)
        session = SimpleNamespace(get=Mock(side_effect=[make_resp(page0), make_resp(page1), make_resp("<div></div>")]))

        records = []
        sink_id = logger.add(
            lambda msg: records.append((msg.record["level"].name, msg.record["message"])),
            level="TRACE",
        )
        try:
            with patch.object(client.session_manager, "get_session", return_value=session):
                jobs, info = client.get_job_list(
                    {"courseId": "c1", "clazzId": "cl1", "cpi": "p1"},
                    {"id": "k1", "title": "Ch1"},
                )
            logger.complete()
        finally:
            logger.remove(sink_id)

        self.assertEqual([j["jobid"] for j in jobs], ["d1"])
        self.assertEqual(len(info["passed_jobs"]), 1)
        self.assertFalse(any("开始读取章节所有任务点" in msg for _, msg in records))
        self.assertFalse(any(level == "INFO" and "章节任务点读取成功" in msg for level, msg in records))
        debug_summaries = [
            msg for level, msg in records
            if level == "DEBUG" and "章节任务点读取完成:" in msg
        ]
        self.assertEqual(len(debug_summaries), 1)
        self.assertIn("页数=3", debug_summaries[0])
        self.assertIn("待办=1", debug_summaries[0])
        self.assertIn("已通过=1", debug_summaries[0])


if __name__ == "__main__":
    unittest.main()
