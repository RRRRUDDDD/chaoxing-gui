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
        self.registry = patch.object(privacy, '_secrets', {})
        self.registry.start()
        self.addCleanup(self.registry.stop)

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
