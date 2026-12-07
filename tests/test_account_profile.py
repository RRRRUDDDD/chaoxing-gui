import unittest

from requests.exceptions import ConnectionError as RequestsConnectionError

from api.account_profile import (
    ACCOUNT_MANAGE_URL,
    PORTAL_BASE_URL,
    fetch_account_display_name,
    sanitize_display_name,
)


class _FakeResp:
    def __init__(self, *, status_code=200, text="", content=b"", encoding="utf-8", url=""):
        self.status_code = status_code
        self.text = text
        self.content = content
        self.encoding = encoding
        self.url = url


class _FakeSession:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        item = self._responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class AccountProfileTests(unittest.TestCase):
    def test_extracts_message_name_from_account_manage(self):
        sess = _FakeSession([
            _FakeResp(
                text='<html><body><span id="messageName">  张三  </span></body></html>',
                url=ACCOUNT_MANAGE_URL,
            )
        ])
        self.assertEqual(fetch_account_display_name(sess), "张三")
        self.assertEqual(len(sess.calls), 1)
        self.assertEqual(sess.calls[0][0], ACCOUNT_MANAGE_URL)

    def test_decodes_utf8_bytes_when_charset_defaults_to_iso_8859_1(self):
        raw_html = '<html><body><p class="messageName">李四同学</p></body></html>'.encode("utf-8")
        sess = _FakeSession([
            _FakeResp(
                text=raw_html.decode("iso-8859-1"),
                content=raw_html,
                encoding="ISO-8859-1",
                url=ACCOUNT_MANAGE_URL,
            )
        ])
        self.assertEqual(fetch_account_display_name(sess), "李四同学")

    def test_falls_back_to_portal_base_when_account_manage_fails_or_lacks_name(self):
        sess = _FakeSession([
            RequestsConnectionError("reset"),
            _FakeResp(
                text='<html><body><p class="personalName" title="王五">王五</p></body></html>',
                url=PORTAL_BASE_URL,
            ),
        ])
        self.assertEqual(fetch_account_display_name(sess), "王五")
        self.assertEqual([url for url, _ in sess.calls], [ACCOUNT_MANAGE_URL, PORTAL_BASE_URL])

    def test_ignores_login_redirects_and_placeholder_values(self):
        sess = _FakeSession([
            _FakeResp(
                text='<html><body><span id="messageName">登录</span></body></html>',
                url="https://passport2.chaoxing.com/login?fid=-1",
            ),
            _FakeResp(
                text='<html><body><form action="fanyalogin"><span class="user-name">假名字</span></form></body></html>',
                url=PORTAL_BASE_URL,
            ),
        ])
        self.assertEqual(fetch_account_display_name(sess), "")

    def test_sanitize_display_name_rejects_control_chars_and_excessive_length(self):
        self.assertEqual(sanitize_display_name("  张\t三  "), "")
        self.assertEqual(sanitize_display_name("张  三"), "张 三")
        self.assertEqual(sanitize_display_name("登录"), "")
        self.assertEqual(sanitize_display_name("a" * 65), "")
        self.assertEqual(sanitize_display_name(None), "")


if __name__ == "__main__":
    unittest.main()
