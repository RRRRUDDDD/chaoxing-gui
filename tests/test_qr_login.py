import base64
import unittest
from unittest.mock import MagicMock, patch

import requests
from requests.exceptions import Timeout

import app as web
from api.privacy import redact
from api.qr_login import (
    AUTH_STATUS_URL,
    CREATE_QR_URL,
    LOGIN_PAGE_URL,
    QrLoginError,
    QrLoginManager,
    qr_account_username,
)


LOGIN_HTML = """
<html><body>
  <input type="hidden" value="uuid-abc-123456" id="uuid"/>
  <input type="hidden" value="enc-secret-987654" id="enc"/>
  <input type="hidden" value="0" id="doubleFactorLogin"/>
  <input type="hidden" value="0" id="forbidotherlogin"/>
</body></html>
"""

FAKE_JPEG = b"\xff\xd8\xff\xe0FAKEJPEG"


class _FakeResponse:
    def __init__(self, *, status_code=200, text="", content=b"", headers=None, json_data=None, url="https://passport2.chaoxing.com/login"):
        self.status_code = status_code
        self.text = text
        self.content = content
        self.headers = headers or {}
        self._json_data = json_data
        self.url = url

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"HTTP {self.status_code}")

    def json(self):
        if isinstance(self._json_data, Exception):
            raise self._json_data
        return self._json_data


class _FakeHttpSession:
    def __init__(self, get_responses, post_responses=None):
        self._get_responses = list(get_responses)
        self._post_responses = list(post_responses or [])
        self.cookies = requests.cookies.RequestsCookieJar()
        self.closed = False
        self.get_calls = []
        self.post_calls = []

    def get(self, url, **kwargs):
        self.get_calls.append((url, kwargs))
        item = self._get_responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    def post(self, url, **kwargs):
        self.post_calls.append((url, kwargs))
        item = self._post_responses.pop(0)
        if callable(item):
            item = item(self)
        if isinstance(item, Exception):
            raise item
        return item

    def close(self):
        self.closed = True


class QrLoginManagerTests(unittest.TestCase):
    def test_full_lifecycle_waiting_scanned_confirmed_saves_cookies(self):
        saved = []

        def confirm_with_cookies(sess):
            sess.cookies.set("_uid", "20481234", domain=".chaoxing.com", path="/")
            sess.cookies.set("vc3", "vc3-secret-token", domain=".chaoxing.com", path="/")
            return _FakeResponse(json_data={"mes": "验证通过", "status": True})

        fake_session = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg;charset=UTF-8"}),
            ],
            post_responses=[
                _FakeResponse(json_data={"mes": "未登录", "type": "3", "status": False}),
                _FakeResponse(json_data={"uid": "20481234", "nickname": "张同学", "mes": "已扫描", "type": "4", "status": False}),
                confirm_with_cookies,
            ],
        )

        now = [100.0]
        manager = QrLoginManager(
            ttl_seconds=180,
            clock=lambda: now[0],
            session_factory=lambda: fake_session,
            save_cookies_fn=lambda sess, account: saved.append((account, dict(sess.cookies.items()))),
            validate_session_fn=lambda sess: True,
        )

        created = manager.create_session()
        token = created["qr_token"]
        self.assertEqual(
            created["qr_image"],
            "data:image/jpeg;base64," + base64.b64encode(FAKE_JPEG).decode("ascii"),
        )
        self.assertEqual(created["expires_in"], 180)
        self.assertEqual(fake_session.get_calls[0][0], LOGIN_PAGE_URL)
        self.assertEqual(fake_session.get_calls[1][0], CREATE_QR_URL)
        self.assertEqual(fake_session.get_calls[1][1]["params"], {"uuid": "uuid-abc-123456", "fid": "-1"})
        self.assertNotIn("enc-secret-987654", redact("enc-secret-987654"))

        waiting = manager.poll_session(token)
        self.assertEqual(waiting["state"], "waiting")
        self.assertEqual(fake_session.post_calls[0][0], AUTH_STATUS_URL)
        self.assertEqual(
            fake_session.post_calls[0][1]["data"],
            {
                "enc": "enc-secret-987654",
                "uuid": "uuid-abc-123456",
                "doubleFactorLogin": "0",
                "forbidotherlogin": "0",
            },
        )

        scanned = manager.poll_session(token)
        self.assertEqual(scanned["state"], "scanned")
        self.assertEqual(scanned["nickname"], "张同学")
        self.assertEqual(scanned["uid"], "20481234")

        confirmed = manager.poll_session(token)
        self.assertEqual(confirmed["state"], "confirmed")
        self.assertEqual(confirmed["username"], qr_account_username("20481234"))
        self.assertEqual(confirmed["nickname"], "张同学")
        self.assertEqual(confirmed["display_name"], "张同学")
        self.assertTrue(fake_session.closed)
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0][0], "UID:20481234")
        self.assertEqual(saved[0][1]["vc3"], "vc3-secret-token")

        # Session is removed after confirmation.
        self.assertEqual(manager.poll_session(token)["state"], "expired")

    def test_expired_cancelled_and_two_factor_states_close_session(self):
        for post_resp, expected_state in [
            (_FakeResponse(json_data={"mes": "二维码已失效", "type": "2", "status": False}), "expired"),
            (_FakeResponse(json_data={"mes": "用户取消", "type": "6", "status": False}), "cancelled"),
            (_FakeResponse(json_data={"mes": "风控拦截", "type": "7", "status": False}), "error"),
            (
                _FakeResponse(
                    json_data={
                        "status": True,
                        "containTwoFactorLogin": True,
                        "twoFactorLoginPCUrl": "https://passport2.chaoxing.com/2fa",
                    }
                ),
                "error",
            ),
        ]:
            fake_session = _FakeHttpSession(
                get_responses=[
                    _FakeResponse(text=LOGIN_HTML),
                    _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
                ],
                post_responses=[post_resp],
            )
            manager = QrLoginManager(
                session_factory=lambda s=fake_session: s,
                save_cookies_fn=MagicMock(),
                validate_session_fn=lambda sess: True,
            )
            token = manager.create_session()["qr_token"]
            res = manager.poll_session(token)
            self.assertEqual(res["state"], expected_state)
            self.assertTrue(fake_session.closed)

    def test_confirmed_without_uid_cookie_or_failed_validation_does_not_save(self):
        save_mock = MagicMock()
        # Case 1: missing UID cookie
        s1 = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
            ],
            post_responses=[_FakeResponse(json_data={"status": True})],
        )
        m1 = QrLoginManager(session_factory=lambda: s1, save_cookies_fn=save_mock, validate_session_fn=lambda s: True)
        tok1 = m1.create_session()["qr_token"]
        self.assertEqual(m1.poll_session(tok1)["state"], "error")
        self.assertTrue(s1.closed)
        save_mock.assert_not_called()

        # Case 2: UID cookie present but session validation fails
        def set_uid(sess):
            sess.cookies.set("_uid", "99887766", domain=".chaoxing.com", path="/")
            return _FakeResponse(json_data={"status": True})

        s2 = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
            ],
            post_responses=[set_uid],
        )
        m2 = QrLoginManager(session_factory=lambda: s2, save_cookies_fn=save_mock, validate_session_fn=lambda s: False)
        tok2 = m2.create_session()["qr_token"]
        self.assertEqual(m2.poll_session(tok2)["state"], "error")
        self.assertTrue(s2.closed)
        save_mock.assert_not_called()

    def test_ttl_expiration_max_sessions_and_cancel_close_sessions(self):
        sessions = []

        def make_session():
            sess = _FakeHttpSession(
                get_responses=[
                    _FakeResponse(text=LOGIN_HTML),
                    _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
                ]
            )
            sessions.append(sess)
            return sess

        now = [10.0]
        manager = QrLoginManager(
            ttl_seconds=60,
            max_sessions=2,
            clock=lambda: now[0],
            session_factory=make_session,
        )
        t1 = manager.create_session()["qr_token"]
        t2 = manager.create_session()["qr_token"]
        t3 = manager.create_session()["qr_token"]
        # Oldest session evicted when exceeding max_sessions=2.
        self.assertTrue(sessions[0].closed)
        self.assertFalse(sessions[1].closed)
        self.assertFalse(sessions[2].closed)
        self.assertEqual(manager.poll_session(t1)["state"], "expired")

        # Explicit cancel closes session and is idempotent.
        self.assertTrue(manager.cancel_session(t2))
        self.assertTrue(sessions[1].closed)
        self.assertFalse(manager.cancel_session(t2))

        # Advancing clock past TTL expires t3 and closes it.
        now[0] = 80.0
        self.assertEqual(manager.poll_session(t3)["state"], "expired")
        self.assertTrue(sessions[2].closed)

    def test_create_failure_closes_session_and_raises_qr_login_error(self):
        bad_session = _FakeHttpSession(get_responses=[Timeout("timed out")])
        manager = QrLoginManager(session_factory=lambda: bad_session)
        with self.assertRaises(QrLoginError):
            manager.create_session()
        self.assertTrue(bad_session.closed)

    def test_confirmed_without_scanned_nickname_falls_back_to_profile_lookup(self):
        def confirm_with_cookies(sess):
            sess.cookies.set("_uid", "30556677", domain=".chaoxing.com", path="/")
            return _FakeResponse(json_data={"mes": "验证通过", "status": True})

        fake_session = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
            ],
            post_responses=[confirm_with_cookies],
        )
        manager = QrLoginManager(
            session_factory=lambda: fake_session,
            save_cookies_fn=MagicMock(),
            validate_session_fn=lambda sess: True,
            fetch_display_name_fn=lambda sess: "直登用户",
        )
        token = manager.create_session()["qr_token"]
        confirmed = manager.poll_session(token)
        self.assertEqual(confirmed["state"], "confirmed")
        self.assertEqual(confirmed["username"], "UID:30556677")
        self.assertEqual(confirmed["display_name"], "直登用户")
        self.assertEqual(confirmed["nickname"], "直登用户")

    def test_qr_login_confirm_invalidates_cookie_verify_cache(self):
        from api.cookies import is_cookie_verified, record_cookie_verified, invalidate_cookie_verify_cache

        invalidate_cookie_verify_cache()
        self.addCleanup(invalidate_cookie_verify_cache)
        username = "UID:30556677"
        stale_cookies = {"_uid": "30556677", "vc3": "old"}
        record_cookie_verified(username, stale_cookies)
        self.assertTrue(is_cookie_verified(username, stale_cookies))

        def confirm_with_cookies(sess):
            sess.cookies.set("_uid", "30556677", domain=".chaoxing.com", path="/")
            return _FakeResponse(json_data={"mes": "验证通过", "status": True})

        fake_session = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=FAKE_JPEG, headers={"Content-Type": "image/jpeg"}),
            ],
            post_responses=[confirm_with_cookies],
        )
        manager = QrLoginManager(
            session_factory=lambda: fake_session,
            save_cookies_fn=MagicMock(),
            validate_session_fn=lambda sess: True,
            fetch_display_name_fn=lambda sess: "直登用户",
        )
        token = manager.create_session()["qr_token"]
        confirmed = manager.poll_session(token)
        self.assertEqual(confirmed["state"], "confirmed")
        self.assertFalse(is_cookie_verified(username, stale_cookies))

    def test_png_magic_bytes_override_mislabeled_jpeg_content_type(self):
        png_bytes = b"\x89PNG\r\n\x1a\nFAKEPNG"
        sess = _FakeHttpSession(
            get_responses=[
                _FakeResponse(text=LOGIN_HTML),
                _FakeResponse(content=png_bytes, headers={"Content-Type": "image/jpeg"}),
            ]
        )
        manager = QrLoginManager(session_factory=lambda: sess)
        created = manager.create_session()
        self.assertTrue(created["qr_image"].startswith("data:image/png;base64,"))
        manager.close_all()


class QrLoginFlaskRouteTests(unittest.TestCase):
    def setUp(self):
        self.client = web.app.test_client()
        self.manager = MagicMock()
        patcher = patch("app.qr_login_manager", self.manager)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_create_status_and_cancel_routes(self):
        self.manager.create_session.return_value = {
            "qr_token": "tok-1",
            "qr_image": "data:image/jpeg;base64,abc",
            "expires_in": 180,
        }
        r_create = self.client.post("/api/login/qr/create", json={})
        self.assertEqual(r_create.status_code, 200)
        self.assertEqual(r_create.get_json()["data"]["qr_token"], "tok-1")

        self.manager.poll_session.return_value = {"state": "waiting", "msg": "请扫码"}
        r_status = self.client.post("/api/login/qr/status", json={"qr_token": "tok-1"})
        self.assertEqual(r_status.status_code, 200)
        self.assertEqual(r_status.get_json()["data"]["state"], "waiting")
        self.manager.poll_session.assert_called_once_with("tok-1")

        self.manager.cancel_session.return_value = True
        r_cancel = self.client.post("/api/login/qr/cancel", json={"qr_token": "tok-1"})
        self.assertEqual(r_cancel.status_code, 200)
        self.assertTrue(r_cancel.get_json()["status"])
        self.manager.cancel_session.assert_called_once_with("tok-1")

    def test_invalid_inputs_and_upstream_errors_map_to_expected_status_codes(self):
        self.manager.create_session.side_effect = QrLoginError("upstream failed")
        r_err = self.client.post("/api/login/qr/create", json={})
        self.assertEqual(r_err.status_code, 502)
        self.assertFalse(r_err.get_json()["status"])

        self.manager.poll_session.side_effect = ValueError("qr_token 参数无效")
        r_bad = self.client.post("/api/login/qr/status", json={})
        self.assertEqual(r_bad.status_code, 400)
        self.assertFalse(r_bad.get_json()["status"])

        r_non_json = self.client.post("/api/login/qr/create", data="not-json", content_type="text/plain")
        self.assertEqual(r_non_json.status_code, 400)


if __name__ == "__main__":
    unittest.main()
