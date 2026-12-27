import configparser
import os
import unittest
from unittest.mock import Mock, patch

import requests

from api.notification import PROVIDER_REGISTRY, Bark, Qmsg, ServerChan, Telegram, Windows, NOTIFICATION_TIMEOUT

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class NotificationTests(unittest.TestCase):
    def test_all_http_notifications_are_bounded_and_retry_exactly_once(self):
        for provider in (Bark, Qmsg, ServerChan, Telegram):
            with self.subTest(provider=provider.__name__):
                service = provider()
                service.url = 'https://example.invalid/notification'
                with patch('api.notification.requests.post', side_effect=requests.Timeout) as post:
                    self.assertFalse(service.send('offline test'))
                self.assertEqual(post.call_count, 2)
                for call in post.call_args_list:
                    self.assertEqual(call.kwargs['timeout'], NOTIFICATION_TIMEOUT)

    def test_send_recovers_when_the_retry_succeeds(self):
        service = Bark()
        service.url = 'https://example.invalid/notification'
        ok = Mock(status_code=200)
        with patch('api.notification.requests.post', side_effect=[requests.Timeout('first attempt'), ok]) as post:
            self.assertTrue(service.send('retry works'))
        self.assertEqual(post.call_count, 2)

    def test_disabled_service_reports_success_without_sending(self):
        service = ServerChan()
        service.disabled = True
        with patch('api.notification.requests.post') as post:
            self.assertTrue(service.send('not configured'))
        post.assert_not_called()


class WindowsToastHereStringTests(unittest.TestCase):
    def test_static_template_never_inlines_message_or_here_string(self):
        payload = "line one\r'@; Write-Output PWNED\nline two"
        ok = Mock(returncode=0, stderr=b"")
        with patch('api.notification.sys.platform', 'win32'), \
                patch('api.notification.subprocess.run', return_value=ok) as run_mock:
            self.assertTrue(Windows().send(payload))
        cmd = run_mock.call_args.args[0]
        self.assertEqual(cmd[4], Windows._TOAST_SCRIPT)
        self.assertNotIn("@'", cmd[4])
        self.assertNotIn("PWNED", cmd[4])
        env = run_mock.call_args.kwargs['env']
        self.assertEqual(env[Windows.TOAST_BODY_ENV], "line one'@; Write-Output PWNED\nline two")

    def test_clean_multiline_message_is_preserved_in_env(self):
        ok = Mock(returncode=0, stderr=b"")
        with patch('api.notification.sys.platform', 'win32'), \
                patch('api.notification.subprocess.run', return_value=ok) as run_mock:
            self.assertTrue(Windows().send("hello\nworld"))
        self.assertEqual(run_mock.call_args.kwargs['env'][Windows.TOAST_BODY_ENV], "hello\nworld")


class TelegramContractTests(unittest.TestCase):
    def test_failure_returns_false_and_retries(self):
        service = Telegram()
        service.url = 'https://example.invalid/notification'
        service.tg_chat_id = 'cid'
        bad = Mock(status_code=500)
        bad.raise_for_status.side_effect = requests.HTTPError('500')
        ok = Mock(status_code=200)
        ok.raise_for_status.return_value = None
        ok.json.return_value = {'ok': False}
        with patch('api.notification.requests.post', side_effect=[bad, ok]) as post:
            self.assertFalse(service.send('retry fails'))
        self.assertEqual(post.call_count, 2)
        for call in post.call_args_list:
            self.assertEqual(call.kwargs['timeout'], NOTIFICATION_TIMEOUT)

    def test_special_characters_are_escaped(self):
        service = Telegram()
        service.url = 'https://example.invalid/notification'
        service.tg_chat_id = 'cid'
        ok = Mock(status_code=200)
        ok.raise_for_status.return_value = None
        ok.json.return_value = {'ok': True}
        with patch('api.notification.requests.post', return_value=ok) as post:
            service.send('<tag>&"weird"')
        body = post.call_args.kwargs['data']
        self.assertNotIn('<tag>', body)
        self.assertIn('&lt;tag&gt;', body['text'])
        self.assertIn('&amp;', body['text'])


class WebhookSecurityTests(unittest.TestCase):
    def test_invalid_scheme_or_metadata_url_is_rejected_at_init_and_post(self):
        for bad_url in (
            'file:///etc/passwd',
            'ftp://example.invalid/hook',
            'javascript:alert(1)',
            'http://169.254.169.254/latest/meta-data/',
            'http://metadata.google.internal/computeMetadata/v1/',
            'https://example.invalid/hook\nX-Inject: 1',
            'http:///missing-host',
        ):
            with self.subTest(bad_url=bad_url):
                svc = Bark()
                svc.config_set({'url': bad_url})
                svc.init_notification()
                self.assertTrue(svc.disabled)

                direct = Bark()
                direct.url = bad_url
                with patch('api.notification.requests.post') as post:
                    self.assertFalse(direct.send('hello', attempts=1))
                post.assert_not_called()

    def test_redirects_block_cross_host_and_https_downgrade_but_allow_same_host_https_upgrade(self):
        for start_url, location in (
            ('https://hook.example.invalid/notify', 'https://evil.example.invalid/steal'),
            ('https://hook.example.invalid/notify', 'http://hook.example.invalid/downgrade'),
            ('https://hook.example.invalid/notify', 'http://169.254.169.254/latest/meta-data/'),
        ):
            with self.subTest(start_url=start_url, location=location):
                svc = Bark()
                svc.url = start_url
                redir = Mock(status_code=302, headers={'Location': location})
                with patch('api.notification.requests.post', return_value=redir) as post:
                    self.assertFalse(svc.send('secret-msg', attempts=1))
                post.assert_called_once()
                self.assertIs(post.call_args.kwargs['allow_redirects'], False)
                redir.close.assert_called_once()

        # Same-host http -> https upgrade is permitted.
        svc = Bark()
        svc.url = 'http://hook.example.invalid/notify'
        redir = Mock(status_code=307, headers={'Location': 'https://hook.example.invalid/notify'})
        ok = Mock(status_code=200)
        ok.raise_for_status.return_value = None
        ok.json.return_value = {'code': 200}
        with patch('api.notification.requests.post', side_effect=[redir, ok]) as post:
            self.assertTrue(svc.send('hello', attempts=1))
        self.assertEqual(post.call_count, 2)
        self.assertEqual(post.call_args_list[1].args[0], 'https://hook.example.invalid/notify')
        redir.close.assert_called_once()
        ok.close.assert_called_once()


if __name__ == '__main__':
    """config.ini.example must only advertise keys the code actually reads."""

    def test_config_example_notification_keys_match_the_code(self):
        consumed_keys = {'provider', 'url', 'tg_chat_id'}
        expected_names = {'ServerChan', 'Qmsg', 'Bark', 'Telegram', 'Windows'}
        self.assertEqual(set(PROVIDER_REGISTRY), expected_names,
                         'PROVIDER_REGISTRY 必须恰好包含五个通知服务类名')
        parser = configparser.ConfigParser()
        with open(os.path.join(ROOT, 'config.ini.example'), encoding='utf8') as fh:
            parser.read_file(fh)
        self.assertIn('notification', parser, 'config.ini.example 必须保留 [notification] 段')

        section = parser['notification']
        self.assertLessEqual(set(section), consumed_keys,
                             f'config.ini.example 出现代码不消费的键: {set(section) - consumed_keys}')

        provider = section.get('provider', '').strip()
        self.assertTrue(provider == '' or provider in PROVIDER_REGISTRY,
                        f'provider 示例值 {provider!r} 不是可实例化的通知服务类名')


if __name__ == '__main__':
    unittest.main()
