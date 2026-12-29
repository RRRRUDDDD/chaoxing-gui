from collections import OrderedDict
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from loguru import logger as direct_logger
from api import privacy
from api.logger import logger
from api.notification import Bark
from api.task_logging import task_log_sink
from api.task_state import TaskStore


class PrivacyTests(unittest.TestCase):
    def setUp(self):
        self.registry = patch.object(privacy, '_secrets', OrderedDict())
        self.registry.start()
        self.addCleanup(self.registry.stop)
        self.account_registry = patch.object(privacy, '_account_secrets', OrderedDict())
        self.account_registry.start()
        self.addCleanup(self.account_registry.stop)

    def test_structures_urls_headers_and_registered_values(self):
        privacy.register_config({'headers': {'Authorization': 'Bearer canary-key'},
                                 'password': 'canary-password'})
        for text in ['canary-password', 'Authorization: Bearer canary-key',
                     'Cookie: first=canary-cookie; next=another-secret',
                     'https://example.invalid/push/canary-key?q=secret',
                     '{"password": "canary-password"}']:
            with self.subTest(text=text):
                safe = privacy.redact(text)
                self.assertNotIn('canary-', safe)
                self.assertNotIn('another-secret', safe)
        privacy.register_secret('task-123')
        extra = privacy.safe_extra({'task_id': 'task-123', 'count': 4,
                                    'headers': {'Authorization': 'canary-key'}})
        self.assertEqual(extra['task_id'], 'task-123')
        self.assertEqual(extra['count'], 4)
        self.assertNotIn('canary-key', str(extra))

    def test_secret_registry_is_bounded_and_evicts_oldest(self):
        with patch.object(privacy, '_SECRETS_LIMIT', 3):
            for secret in ('canary-one', 'canary-two', 'canary-three', 'canary-four'):
                privacy.register_secret(secret)
            self.assertEqual(list(privacy._secrets), ['canary-two', 'canary-three', 'canary-four'])
            self.assertNotIn('canary-four', privacy.redact('leak canary-four'))
            # 被淘汰的最旧值不再被替换。
            self.assertIn('canary-one', privacy.redact('leak canary-one'))

    def test_all_sinks_receive_safe_exceptions_without_losing_context(self):
        privacy.register_secret('canary-secret')
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create('account', {}, {})
        stream = io.StringIO()
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / 'safe.log'
            ids = [logger.add(stream), logger.add(target)]
            try:
                with task_log_sink(store, task_id):
                    try:
                        raise ValueError('canary-secret https://host.invalid/token')
                    except ValueError:
                        direct_logger.bind(password='canary-secret').exception('failed canary-secret')
                logger.complete()
                outputs = [stream.getvalue(), target.read_text(encoding='utf8'),
                           str(store.read_logs(task_id))]
                for output in outputs:
                    self.assertNotIn('canary-secret', output)
                    self.assertNotIn('/token', output)
                    self.assertIn('ValueError', output)
                    self.assertIn('test_all_sinks', output)
            finally:
                for sink in ids:
                    logger.remove(sink)

    def test_notification_sanitizes_body_not_destination(self):
        service = Bark()
        url = 'https://example.invalid/canary-push-key'
        service.config_set({'url': url})
        service.init_notification()
        with patch('api.notification.requests.post') as post:
            service.send('failed ' + url)
        self.assertEqual(post.call_args.args[0], url)
        self.assertNotIn('canary-push-key', str(post.call_args.kwargs['params']))

    def test_task_error_fields_are_safe_without_mutating_runtime_config(self):
        privacy.register_secret('canary-password')
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create('account', {}, {})
        with store.edit(task_id) as task:
            task.status['notification_error'] = 'failed canary-password'
            task.details['courses'] = [{'error': 'canary-password'}]
        store.finish(task_id, 'error', error='canary-password')
        self.assertNotIn('canary-password', str(store.get_status(task_id)))
        self.assertNotIn('canary-password', str(store.get_details(task_id)))

    def test_protocol_relative_urls_are_redacted_without_breaking_comments_or_paths(self):
        self.assertEqual(
            privacy.redact("card url='//noteyd.chaoxing.com/screen/note_note/note/detail?id=42&token=abc'"),
            "card url='https://noteyd.chaoxing.com/[redacted]'",
        )
        self.assertEqual(
            privacy.redact("//p.ananas.chaoxing.com:443/star3/origin/img.png"),
            "https://p.ananas.chaoxing.com/[redacted]",
        )
        # 普通注释、纯相对路径、无路径文件名及非 http scheme 不被误伤
        for safe_text in (
            "// this is a comment",
            "//config.py",
            "//v1.2/segment",
            "///local.host/path",
            "foo//example.com/bar",
        ):
            with self.subTest(safe_text=safe_text):
                self.assertEqual(privacy.redact(safe_text), safe_text)

    def test_url_redaction_preserves_trailing_wrapper_punctuation(self):
        cases = [
            (
                "AI 下载题目图片跳过 (https://p.ananas.chaoxing.com/foo.png): err",
                "AI 下载题目图片跳过 (https://p.ananas.chaoxing.com/[redacted]): err",
            ),
            (
                "urls=[https://p.ananas.chaoxing.com/a/b.jpg?k=secret], next",
                "urls=[https://p.ananas.chaoxing.com/[redacted]], next",
            ),
            (
                "{dest: https://example.invalid/path/secret}; done.",
                "{dest: https://example.invalid/[redacted]}; done.",
            ),
            (
                "see https://example.invalid:8443/path(1)/a:b,c;d, end.",
                "see https://example.invalid/[redacted], end.",
            ),
            (
                "failed (//p.ananas.chaoxing.com/star3/origin/img.png): 403",
                "failed (https://p.ananas.chaoxing.com/[redacted]): 403",
            ),
            (
                "访问 https://example.invalid/item/123.",
                "访问 https://example.invalid/[redacted].",
            ),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(privacy.redact(raw), expected)

    def test_stream_name_query_param_and_case_variants_are_redacted(self):
        cases = [
            (
                "HTTPSConnectionPool(host='zhibo.chaoxing.com', port=443): Max retries exceeded with url: /saveTimePc?streamName=NEWLIVE20261226ABCD",
                "HTTPSConnectionPool(host='zhibo.chaoxing.com', port=443): Max retries exceeded with url: /saveTimePc?streamName=[redacted]",
            ),
            (
                "/saveTimePc?streamName=NEWLIVE999&duration=30",
                "/saveTimePc?streamName=[redacted]&duration=30",
            ),
            (
                "/saveTimePc?streamname=lowerLive1&STREAMNAME=UPPERLIVE2&stream_name=SnakeLive3",
                "/saveTimePc?streamname=[redacted]&STREAMNAME=[redacted]&stream_name=[redacted]",
            ),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(privacy.redact(raw), expected)

        extra = privacy.safe_extra({"streamName": "NEWLIVE_SECRET", "count": 2})
        self.assertEqual(extra, {"streamName": "[redacted]", "count": 2})

    def test_hyphenated_secret_headers_redacted_in_text_and_extra(self):
        cases = [
            ("X-API-Key: sk-unregistered-9999", "X-API-Key: [redacted]"),
            ("x-goog-api-key: AIzaSyUnregistered123", "x-goog-api-key: [redacted]"),
            ("X-Auth-Token: tok-unregistered-4567", "X-Auth-Token: [redacted]"),
            ("X-Client-Secret: sec-unregistered-8888", "X-Client-Secret: [redacted]"),
            ("X-Custom-Auth: Basic dXNlcjpwYXNz", "X-Custom-Auth: [redacted]"),
            ("Proxy-Authorization: Bearer proxy-tok-1234", "Proxy-Authorization: [redacted]"),
            ("X-Hub-Signature-256: sha256=deadbeef1234", "X-Hub-Signature-256: [redacted]"),
            ("X-Session-Cookie: sid=abc123; theme=dark", "X-Session-Cookie: [redacted cookies]"),
            (
                '{"X-API-Key": "sk-json-123", "x-goog-api-key": "gk-json-456", "X-Title": "Chaoxing"}',
                '{"X-API-Key": [redacted], "x-goog-api-key": [redacted], "X-Title": "Chaoxing"}',
            ),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(privacy.redact(raw), expected)

        extra = privacy.safe_extra({
            "X-API-Key": "sk-extra-1",
            "X-Auth-Token": "tok-extra-2",
            "x-goog-api-key": "gk-extra-3",
            "X-Hub-Signature-256": "sha256=extra-4",
            "X-Client-Secret": "sec-extra-5",
            "X-Custom-Auth": "auth-extra-6",
            "X-Session-Cookie": "ck-extra-7",
            "X-Title": "Chaoxing",
            "Content-Type": "application/json",
            "X-Author": "alice",
            "prompt_tokens": 120,
            "maxTokens": 4096,
            "fromKey": "node-1",
        })
        for secret_key in (
            "X-API-Key",
            "X-Auth-Token",
            "x-goog-api-key",
            "X-Hub-Signature-256",
            "X-Client-Secret",
            "X-Custom-Auth",
            "X-Session-Cookie",
        ):
            self.assertEqual(extra[secret_key], "[redacted]")
        self.assertEqual(extra["X-Title"], "Chaoxing")
        self.assertEqual(extra["Content-Type"], "application/json")
        self.assertEqual(extra["X-Author"], "alice")
        self.assertEqual(extra["prompt_tokens"], 120)
        self.assertEqual(extra["maxTokens"], 4096)
        self.assertEqual(extra["fromKey"], "node-1")

    def test_is_sensitive_header_and_register_config_hyphenated_headers(self):
        for header in (
            "X-API-Key",
            "x-goog-api-key",
            "X-Auth-Token",
            "X-AI-Token",
            "X-Client-Secret",
            "CF-Access-Client-Secret",
            "X-Custom-Auth",
            "Proxy-Authorization",
            "X-Session-Cookie",
            "X-Hub-Signature-256",
            "Ocp-Apim-Subscription-Key",
        ):
            with self.subTest(sensitive=header):
                self.assertTrue(privacy.is_sensitive_header(header))

        for header in (
            "Content-Type",
            "User-Agent",
            "HTTP-Referer",
            "X-Title",
            "X-Request-Id",
            "X-Author",
        ):
            with self.subTest(benign=header):
                self.assertFalse(privacy.is_sensitive_header(header))

        privacy.register_config({
            "customHeaders": {
                "X-API-Key": "canary-x-api-key-val",
                "X-Auth-Token": "Bearer canary-bearer-val",
                "x-goog-api-key": "canary-goog-key-val",
                "X-Hub-Signature-256": "canary-sig-val",
                "X-Title": "BenignAppTitle",
            }
        })
        for leaked in (
            "canary-x-api-key-val",
            "canary-bearer-val",
            "canary-goog-key-val",
            "canary-sig-val",
        ):
            self.assertNotIn(leaked, privacy.redact(f"upstream error: {leaked}"))
        self.assertIn("BenignAppTitle", privacy.redact("app=BenignAppTitle"))

    def test_true_lru_move_to_end_and_account_credential_pool_isolation(self):
        with patch.object(privacy, '_SECRETS_LIMIT', 3):
            # Register long-lived account credentials in dedicated pool.
            privacy.register_account_secret('acct-user-canary')
            privacy.register_account_secret('acct-pass-canary')

            # Register short-lived tokens and touch 'tok-one' again to refresh its LRU position.
            privacy.register_secret('tok-one')
            privacy.register_secret('tok-two')
            privacy.register_secret('tok-three')
            privacy.register_secret('tok-one')  # MRU now: [tok-two, tok-three, tok-one]
            privacy.register_secret('tok-four')  # Evicts tok-two (LRU), keeps tok-one!

            self.assertEqual(list(privacy._secrets), ['tok-three', 'tok-one', 'tok-four'])
            self.assertNotIn('tok-one', privacy.redact('leak tok-one'))
            self.assertIn('tok-two', privacy.redact('leak tok-two'))

            # Flood short-lived tokens: long-lived account credentials must NEVER be evicted.
            for idx in range(20):
                privacy.register_secret(f'ephemeral-tok-{idx:02d}')
            redacted = privacy.redact('user=acct-user-canary pass=acct-pass-canary')
            self.assertNotIn('acct-user-canary', redacted)
            self.assertNotIn('acct-pass-canary', redacted)

        # Cached sorted tuple must be reused across repeated redact() calls without re-sorting.
        first_tuple = privacy._get_sorted_secrets()
        second_tuple = privacy._get_sorted_secrets()
        self.assertIs(first_tuple, second_tuple)
        self.assertEqual(first_tuple, tuple(sorted(first_tuple, key=len, reverse=True)))

    def test_encrypted_secrets_are_decrypted_before_registration_and_ciphertext_tokens_redacted(self):
        from api.secrets_store import encrypt_secret

        enc_password = encrypt_secret('canary-decrypted-pass-999')
        enc_token = encrypt_secret('Bearer canary-decrypted-bearer-888')
        enc_proxy = encrypt_secret('http://proxyuser:canary-proxy-pass@127.0.0.1:7890')
        enc_unregistered = encrypt_secret('unregistered-plain-value')

        privacy.register_config({
            'password': enc_password,
            'headers': {'Authorization': enc_token},
            'proxy': enc_proxy,
            'broken_secret': 'enc:v1:corrupted-non-base64!!!',
        })

        # Both decrypted plaintext AND raw enc:v1:... ciphertext tokens must be redacted
        for leak in (
            'canary-decrypted-pass-999',
            'canary-decrypted-bearer-888',
            'canary-proxy-pass',
            enc_password,
            enc_token,
            enc_proxy,
            enc_unregistered,
            'enc:v1:YWJjZGVmZ2hpamts',
        ):
            with self.subTest(leak=leak[:32]):
                out = privacy.redact(f'error context: {leak} end')
                self.assertNotIn(leak, out)
                self.assertNotIn('enc:v1:', out)
                self.assertIn('[redacted]', out)

    def test_diagnostic_report_redacts_decrypted_secrets_and_enc_v1_tokens(self):
        from api.secrets_store import encrypt_secret

        enc_key = encrypt_secret('canary-diag-secret-4242')
        privacy.register_secret(enc_key)

        with tempfile.TemporaryDirectory() as tmp:
            log_file = Path(tmp) / 'chaoxing.log'
            log_file.write_text(
                f'2026-12-29 12:00:00.000 | ERROR | app:10 - failed with canary-diag-secret-4242 and {enc_key}\n',
                encoding='utf-8',
            )
            report = privacy.build_diagnostic_report(
                data_dir=tmp,
                config={'settings': {'speed': 1.5, 'tiku_config': {'api_key': enc_key}}},
                description=f'bug token={enc_key} raw=canary-diag-secret-4242',
            )

        self.assertNotIn('canary-diag-secret-4242', report['markdown'])
        self.assertNotIn('enc:v1:', report['markdown'])
        self.assertNotIn('canary-diag-secret-4242', report['title'])
        self.assertNotIn('enc:v1:', report['title'])
        self.assertNotIn('enc:v1:', '\n'.join(report['recent_problems']))
        self.assertNotIn('canary-diag-secret-4242', '\n'.join(report['recent_problems']))
