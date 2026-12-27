"""Security and contract tests for Windows Toast notification hardening (Task 1.2)."""

import subprocess
import unittest
from unittest.mock import Mock, patch

from api.notification import Windows


class WindowsToastSecurityTests(unittest.TestCase):
    def test_static_powershell_script_has_no_here_string_and_uses_env_text_nodes(self):
        script = Windows._TOAST_SCRIPT
        self.assertNotIn("@'", script)
        self.assertNotIn("'@", script)
        self.assertIn("$env:CHAOXING_TOAST_TITLE", script)
        self.assertIn("$env:CHAOXING_TOAST_BODY", script)
        self.assertIn("CreateTextNode", script)

    def test_cr_here_string_injection_payload_never_enters_powershell_command(self):
        payload = "ok\r'@; Write-Output PWNED\nline2"
        service = Windows()
        completed = Mock(returncode=0, stderr=b"")

        with patch("api.notification.sys.platform", "win32"), \
                patch("api.notification.subprocess.run", return_value=completed) as run_mock:
            self.assertTrue(service.send(payload))

        run_mock.assert_called_once()
        cmd = run_mock.call_args.args[0]
        self.assertEqual(cmd[:4], ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"])
        self.assertEqual(cmd[4], Windows._TOAST_SCRIPT)
        self.assertNotIn("PWNED", cmd[4])
        self.assertNotIn("Write-Output", cmd[4])

        env = run_mock.call_args.kwargs["env"]
        self.assertEqual(env[Windows.TOAST_TITLE_ENV], Windows.DEFAULT_TOAST_TITLE)
        self.assertEqual(env[Windows.TOAST_BODY_ENV], "ok'@; Write-Output PWNED\nline2")
        self.assertNotIn("\r", env[Windows.TOAST_BODY_ENV])
        self.assertEqual(
            run_mock.call_args.kwargs["creationflags"],
            getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

    def test_control_chars_are_stripped_while_preserving_newlines_tabs_and_xml_chars(self):
        raw = "a\x00b\x07c\x08d\x0be\x0cf\x0eg\x1fh\ri\tj\n<tag>&\"quote\"'"
        sanitized = Windows._sanitize_text(raw)
        self.assertEqual(sanitized, "abcdefghij\t\n<tag>&\"quote\"'".replace("ij\t", "i\tj"))
        self.assertNotIn("\x00", sanitized)
        self.assertNotIn("\r", sanitized)
        self.assertIn("\t", sanitized)
        self.assertIn("\n", sanitized)

        # XML characters must be passed raw to PowerShell's CreateTextNode so they aren't double-escaped.
        service = Windows()
        completed = Mock(returncode=0, stderr=b"")
        with patch("api.notification.sys.platform", "win32"), \
                patch("api.notification.subprocess.run", return_value=completed) as run_mock:
            self.assertTrue(service.send("<tag>&\"quote\"'\r\nnext"))

        env = run_mock.call_args.kwargs["env"]
        self.assertEqual(env[Windows.TOAST_BODY_ENV], "<tag>&\"quote\"'\nnext")
        self.assertNotIn("&lt;", env[Windows.TOAST_BODY_ENV])

    def test_init_service_probes_static_script_and_disables_on_non_windows(self):
        non_win = Windows()
        with patch("api.notification.sys.platform", "linux"), \
                patch("api.notification.subprocess.run") as run_mock:
            non_win._init_service()
        self.assertTrue(non_win.disabled)
        run_mock.assert_not_called()

        win = Windows()
        completed = Mock(returncode=0, stderr=b"")
        with patch("api.notification.sys.platform", "win32"), \
                patch("api.notification.subprocess.run", return_value=completed) as run_mock:
            win._init_service()
        self.assertFalse(win.disabled)
        self.assertEqual(run_mock.call_args.args[0][4], Windows._TOAST_SCRIPT)
        self.assertEqual(run_mock.call_args.kwargs["env"][Windows.TOAST_BODY_ENV], "Windows 系统通知已启用")

    def test_non_zero_exit_disables_on_init_and_returns_false_on_send(self):
        failed = Mock(returncode=1, stderr=b"toast unavailable")
        win = Windows()
        with patch("api.notification.sys.platform", "win32"), \
                patch("api.notification.subprocess.run", return_value=failed):
            win._init_service()
        self.assertTrue(win.disabled)

        win2 = Windows()
        with patch("api.notification.sys.platform", "win32"), \
                patch("api.notification.subprocess.run", return_value=failed) as run_mock:
            self.assertFalse(win2.send("hello"))
        self.assertEqual(run_mock.call_count, 2)


if __name__ == "__main__":
    unittest.main()
