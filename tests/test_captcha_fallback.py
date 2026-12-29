"""Tests for CxCaptcha OCR + interactive manual modal fallback."""

import base64
import threading
import unittest
from unittest.mock import Mock, patch

import requests
from requests.cookies import RequestsCookieJar

from api import captcha
from api.task_state import TaskStore


def _response(status=200, content=b"", headers=None):
    item = requests.Response()
    item.status_code = status
    item._content = content
    item.headers.update(headers or {})
    item.url = "https://mooc1.chaoxing.com/offline"
    item.raw = Mock()
    return item


def _png_response(payload=b"png-bytes"):
    return _response(200, content=payload, headers={"Content-Type": "image/png"})


def _redirect_pass():
    return _response(302, headers={"Location": "https://mooc1.chaoxing.com/mooc-ans/course/1.html"})


def _redirect_retry():
    return _response(302, headers={"Location": "https://mooc1.chaoxing.com/html/processVerify.ac?ucode="})


class CaptchaFallbackTests(unittest.TestCase):
    def setUp(self):
        self.manager = Mock()
        self.session = Mock()
        self.session.cookies = RequestsCookieJar()
        self.manager.get_session.return_value = self.session

    def test_ocr_unavailable_falls_back_to_manual_and_publishes_cookies_on_pass(self):
        captured_payloads = []

        def fake_get(url, params=None, allow_redirects=None):
            if url.endswith(captcha.IMAGE_PATH):
                return _png_response(b"manual-img-1")
            self.assertEqual(params, {"ucode": "9x8y", "app": 0})
            self.session.cookies.set("cx_verify", "ok-manual", domain=".chaoxing.com", path="/")
            return _redirect_pass()

        def manual_handler(payload):
            captured_payloads.append(payload)
            return {"action": "submit", "code": " 9x8y "}

        self.session.get.side_effect = fake_get
        solver = captcha.CxCaptcha(self.manager, "alice", ocr=None)

        with patch.object(captcha, "captcha_ocr", return_value=None), \
                patch.object(captcha, "save_cookies") as save_mock:
            passed = solver.attempt_with_fallback(
                manual_handler,
                context={"course_title": "高等数学", "chapter_title": "第 1 章"},
            )

        self.assertTrue(passed)
        self.assertEqual(len(captured_payloads), 1)
        payload = captured_payloads[0]
        self.assertEqual(payload["image_base64"], base64.b64encode(b"manual-img-1").decode("ascii"))
        self.assertEqual(payload["mime_type"], "image/png")
        self.assertEqual(payload["course_title"], "高等数学")
        self.assertEqual(payload["chapter_title"], "第 1 章")
        self.assertIn("不可用", payload["reason"])
        self.assertEqual(payload["attempt"], 1)
        published = self.manager.set_cookies.call_args.args[0]
        self.assertEqual(published.get("cx_verify"), "ok-manual")
        save_mock.assert_called_once_with(self.session, "alice")

    def test_three_consecutive_ocr_failures_trigger_manual_fallback(self):
        engine = Mock()
        engine.classification.side_effect = ["bad1", "bad2", "bad3"]
        submitted_codes = []

        def fake_get(url, params=None, allow_redirects=None):
            if url.endswith(captcha.IMAGE_PATH):
                return _png_response(f"img-{len(submitted_codes)}".encode("ascii"))
            code = params["ucode"]
            submitted_codes.append(code)
            if code == "good4":
                self.session.cookies.set("verified", "yes", domain=".chaoxing.com", path="/")
                return _redirect_pass()
            return _redirect_retry()

        self.session.get.side_effect = fake_get
        captured = []

        def manual_handler(payload):
            captured.append(payload)
            return {"action": "submit", "code": "good4"}

        solver = captcha.CxCaptcha(self.manager, "alice", ocr=engine, manual_handler=manual_handler)
        with patch.object(captcha, "save_cookies") as save_mock:
            self.assertTrue(solver.attempt_with_fallback(max_ocr_attempts=3))

        self.assertEqual(engine.classification.call_count, 3)
        self.assertEqual(submitted_codes, ["bad1", "bad2", "bad3", "good4"])
        self.assertEqual(len(captured), 1)
        self.assertIn("连续 3 次失败", captured[0]["reason"])
        self.manager.set_cookies.assert_called_once()
        save_mock.assert_called_once_with(self.session, "alice")

    def test_manual_wrong_code_retries_within_budget_and_passes_on_second_attempt(self):
        submitted = []

        def fake_get(url, params=None, allow_redirects=None):
            if url.endswith(captcha.IMAGE_PATH):
                return _png_response(f"manual-{len(submitted)}".encode("ascii"))
            code = params["ucode"]
            submitted.append(code)
            if code == "right":
                self.session.cookies.set("verify", "second-try", domain=".chaoxing.com", path="/")
                return _redirect_pass()
            return _redirect_retry()

        self.session.get.side_effect = fake_get
        attempts_seen = []
        responses = iter([
            {"action": "submit", "code": "wrong"},
            {"action": "submit", "code": "right"},
        ])

        def manual_handler(payload):
            attempts_seen.append((payload["attempt"], payload["max_attempts"], payload["reason"]))
            return next(responses)

        solver = captcha.CxCaptcha(self.manager, "alice")
        with patch.object(captcha, "captcha_ocr", return_value=None), \
                patch.object(captcha, "save_cookies") as save_mock:
            self.assertTrue(solver.attempt_with_fallback(manual_handler, max_manual_attempts=3))

        self.assertEqual(submitted, ["wrong", "right"])
        self.assertEqual([a[0] for a in attempts_seen], [1, 2])
        self.assertIn("第 2/3 次", attempts_seen[1][2])
        self.manager.set_cookies.assert_called_once()
        save_mock.assert_called_once_with(self.session, "alice")

    def test_manual_skip_timeout_and_cancel_return_false_without_publishing(self):
        for decision in (
            {"action": "skip"},
            {"action": "timeout"},
            {"action": "cancelled"},
        ):
            with self.subTest(decision=decision):
                self.manager.reset_mock()
                self.session.reset_mock()
                self.session.get.return_value = _png_response(b"img")
                solver = captcha.CxCaptcha(self.manager, "alice")
                with patch.object(captcha, "captcha_ocr", return_value=None), \
                        patch.object(captcha, "save_cookies") as save_mock:
                    passed = solver.attempt_with_fallback(lambda _payload: decision)
                self.assertFalse(passed)
                self.manager.set_cookies.assert_not_called()
                save_mock.assert_not_called()

    def test_end_to_end_task_store_bridge_with_refresh_image_loop_and_submit(self):
        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        task_id = store.create("alice", {"progress": 0}, {"courses": []})

        image_seq = iter([b"initial-png", b"refreshed-png"])

        def fake_get(url, params=None, allow_redirects=None):
            if url.endswith(captcha.IMAGE_PATH):
                return _png_response(next(image_seq))
            self.assertEqual(params, {"ucode": "k7m9", "app": 0})
            self.session.cookies.set("verify", "bridge-ok", domain=".chaoxing.com", path="/")
            return _redirect_pass()

        self.session.get.side_effect = fake_get
        handler = captcha.build_task_store_captcha_handler(store, task_id)
        solver = captcha.CxCaptcha(self.manager, "alice")

        outcome = []

        def worker():
            with patch.object(captcha, "captcha_ocr", return_value=None), \
                    patch.object(captcha, "save_cookies"):
                outcome.append(
                    solver.attempt_with_fallback(
                        handler,
                        timeout_seconds=10.0,
                        context={"course_title": "操作系统", "chapter_title": "第 2 章"},
                    )
                )

        thread = threading.Thread(target=worker)
        thread.start()
        try:
            prompt = None
            for _ in range(100):
                prompt = store.get_captcha_prompt(task_id)
                if prompt is not None:
                    break
                threading.Event().wait(0.02)
            self.assertIsNotNone(prompt)
            self.assertTrue(
                prompt["image_data_url"].endswith(base64.b64encode(b"initial-png").decode("ascii"))
            )
            self.assertEqual(prompt["course_title"], "操作系统")
            self.assertEqual(prompt["chapter_title"], "第 2 章")

            # Refresh fetches a new image in place without exiting wait loop.
            refreshed = store.resolve_captcha(
                task_id, "alice", "refresh", captcha_id=prompt["captcha_id"]
            )
            self.assertTrue(refreshed["refreshed"])
            updated_prompt = store.get_captcha_prompt(task_id)
            self.assertIsNotNone(updated_prompt)
            self.assertEqual(updated_prompt["captcha_id"], prompt["captcha_id"])
            self.assertEqual(updated_prompt["refresh_count"], 1)
            self.assertTrue(
                updated_prompt["image_data_url"].endswith(
                    base64.b64encode(b"refreshed-png").decode("ascii")
                )
            )

            # Submit resolves the waiting worker and publishes cookies.
            submitted = store.resolve_captcha(
                task_id, "alice", "submit", code="k7m9", captcha_id=prompt["captcha_id"]
            )
            self.assertEqual(submitted["action"], "submit")
        finally:
            thread.join(timeout=5)

        self.assertFalse(thread.is_alive())
        self.assertEqual(outcome, [True])
        self.assertIsNone(store.get_captcha_prompt(task_id))
        self.assertEqual(self.manager.set_cookies.call_args.args[0].get("verify"), "bridge-ok")


if __name__ == "__main__":
    unittest.main()
