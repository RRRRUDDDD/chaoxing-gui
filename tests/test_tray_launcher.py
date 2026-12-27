"""Regression tests for tray_launcher stdin-EOF bounded cleanup and flush."""
from __future__ import annotations

import io
import json
import os
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

import app as web
from api import tray_launcher
from api.answer import CacheDAO


class TestWatchParentStdinCleanup(unittest.TestCase):
    def test_watch_parent_stdin_eof_runs_cleanup_before_exit(self):
        events = []

        def cleanup():
            events.append("cleanup")

        def fake_exit(code):
            events.append(("exit", code))

        tray_launcher.watch_parent_stdin(
            on_eof=cleanup,
            timeout=5.0,
            exit_fn=fake_exit,
            stdin_stream=io.BytesIO(b"hi"),
        )
        self.assertEqual(events, ["cleanup", ("exit", 0)])

    def test_watch_parent_stdin_bounds_hanging_cleanup_on_timeout(self):
        blocker = threading.Event()
        exited = []

        def stuck_cleanup():
            blocker.wait(timeout=5.0)

        started = time.monotonic()
        try:
            tray_launcher.watch_parent_stdin(
                on_eof=stuck_cleanup,
                timeout=0.15,
                exit_fn=exited.append,
                stdin_stream=io.BytesIO(b""),
            )
            elapsed = time.monotonic() - started
        finally:
            blocker.set()

        self.assertEqual(exited, [0])
        self.assertGreaterEqual(elapsed, 0.1)
        self.assertLess(elapsed, 2.5)

    def test_watch_parent_stdin_exits_even_if_cleanup_raises(self):
        exited = []

        def broken_cleanup():
            raise RuntimeError("cleanup boom")

        tray_launcher.watch_parent_stdin(
            on_eof=broken_cleanup,
            timeout=5.0,
            exit_fn=exited.append,
            stdin_stream=io.BytesIO(b""),
        )
        self.assertEqual(exited, [0])

    def test_shutdown_backend_resources_runs_all_steps_and_flushes_cache(self):
        order = []
        mock_store = Mock()
        mock_store.close.side_effect = lambda: order.append("task_store.close")
        mock_qr = Mock()
        mock_qr.close_all.side_effect = lambda: order.append("qr_login_manager.close_all")

        with tempfile.TemporaryDirectory() as tmpdir:
            cache_path = os.path.join(tmpdir, "cache.json")
            cache = CacheDAO(cache_path, flush_every=32)
            cache.add_cache("question:v2:test", "答案A")
            # Below flush_every=32 so cache.json has not been flushed to disk yet.
            self.assertFalse(os.path.exists(cache_path))

            orig_flush = cache.flush

            def tracked_flush():
                order.append("CacheDAO.flush")
                return orig_flush()

            with (
                patch.object(web, "task_store", mock_store),
                patch.object(web, "qr_login_manager", mock_qr),
                patch.object(web, "shutdown_ai_runtime", side_effect=lambda: order.append("shutdown_ai_runtime")),
                patch.object(CacheDAO, "get_shared", return_value=cache),
                patch.object(cache, "flush", side_effect=tracked_flush),
                patch.object(web.logger, "complete", side_effect=lambda: order.append("logger.complete")),
            ):
                exited = []
                # Real disk fsync/replace inside CacheDAO.flush() can occasionally spike
                # past 1.8s on Windows CI runners; timeout bounding is tested separately.
                tray_launcher.watch_parent_stdin(
                    on_eof=web.shutdown_backend_resources,
                    timeout=15.0,
                    exit_fn=exited.append,
                    stdin_stream=io.BytesIO(b""),
                )

            self.assertEqual(
                order,
                [
                    "task_store.close",
                    "qr_login_manager.close_all",
                    "shutdown_ai_runtime",
                    "CacheDAO.flush",
                    "logger.complete",
                ],
            )
            self.assertEqual(exited, [0])
            self.assertTrue(os.path.exists(cache_path))
            with open(cache_path, "r", encoding="utf-8") as fp:
                self.assertEqual(json.load(fp), {"question:v2:test": "答案A"})

    def test_shutdown_backend_resources_isolates_step_failures(self):
        called = []
        mock_store = Mock()
        mock_store.close.side_effect = OSError("disk error")
        mock_qr = Mock()
        mock_qr.close_all.side_effect = lambda: called.append("qr")
        mock_cache = Mock()
        mock_cache.flush.side_effect = lambda: called.append("cache")

        with (
            patch.object(web, "task_store", mock_store),
            patch.object(web, "qr_login_manager", mock_qr),
            patch.object(web, "shutdown_ai_runtime", side_effect=lambda: called.append("ai")),
            patch.object(CacheDAO, "get_shared", return_value=mock_cache),
            patch.object(web.logger, "complete", side_effect=lambda: called.append("logger")),
        ):
            web.shutdown_backend_resources()

        self.assertEqual(called, ["qr", "ai", "cache", "logger"])


if __name__ == "__main__":
    unittest.main()
