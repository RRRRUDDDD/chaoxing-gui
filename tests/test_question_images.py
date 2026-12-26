import base64
import io
import unittest
from unittest.mock import Mock, patch

from bs4 import BeautifulSoup
from PIL import Image
import requests

from api import question_images as images
from api.answer import CacheDAO
from api.decode import _process_question

# Suppress Pillow's DecompressionBombError warning noise during tests that
# deliberately trigger it.
Image.MAX_IMAGE_PIXELS = None

URL = 'https://p.ananas.chaoxing.com/one.png'
SECOND = 'https://p.ananas.chaoxing.com/two.png'


def picture():
    with Image.new('RGB', (2, 3), 'white') as image, io.BytesIO() as out:
        image.save(out, format='PNG')
        return out.getvalue()


class QuestionImagesTests(unittest.TestCase):
    def test_defaults_and_ordered_mapping_with_partial_failure(self):
        q = {'_image_context': {'title': URL, 'options': SECOND + ' ' + URL,
                               'urls': [URL, SECOND, URL]}}
        with patch.object(images, 'download_image', side_effect=[ValueError('failed'), picture()]):
            env, urls, warnings = images.build_image_env(q)
        self.assertEqual(urls, [SECOND])
        self.assertEqual(env['suggestion_title'], URL)
        self.assertEqual(env['suggestion_options'], ' [图片1]  ' + URL)
        self.assertEqual(len(env['images']), 1)
        self.assertEqual(warnings, ['image_conversion_failed'])
        self.assertEqual(images.restore_image_answer('[图片1] [图片2]', urls), SECOND + ' [图片2]')

    def test_same_content_different_urls_keeps_both_positions(self):
        q = {'_image_context': {'title': URL + SECOND, 'options': '', 'urls': [URL, SECOND, URL]}}
        with patch.object(images, 'download_image', return_value=picture()) as download:
            env, urls, _ = images.build_image_env(q)
        self.assertEqual(download.call_count, 2)
        self.assertEqual(urls, [URL, SECOND])
        self.assertEqual(len(env['images']), 2)
        self.assertEqual(env['images'][0], env['images'][1])

    def test_transcodes_and_upscales_real_pixels(self):
        value = images.png_data_url(picture())
        with Image.open(io.BytesIO(base64.b64decode(value.split(',')[1]))) as result:
            self.assertEqual(result.format, 'PNG')
            self.assertEqual(result.size, (14, 21))
        with self.assertRaises((ValueError, OSError)):
            images.png_data_url(b'not-an-image')
        with patch.object(images, 'MAX_PIXELS', 1), self.assertRaises(ValueError):
            images.png_data_url(picture())
        with self.assertRaises(ValueError):
            images.validate_data_url('data:image/png;base64,%%%%')

    def test_url_and_download_limits(self):
        session = Mock()
        for url in [
            'http://evil.test/a',
            'https://p.ananas.chaoxing.com.evil.test/a',
            'https://user:secret@p.ananas.chaoxing.com/a',
            'https://127.0.0.1/a',
            'https://p.ananas.chaoxing.com:444/a',
            'http://p.ananas.chaoxing.com:8080/a',
            'https://p.ananas.chaoxing.com:80/a',
            'http://p.ananas.chaoxing.com:443/a',
            'https://p.ananas.chaoxing.com/a#frag',
            '///evil.test/a',
            'file:///tmp/image',
        ]:
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, 'untrusted_image_url'):
                images.download_image(url, session)
        session.get.assert_not_called()
        response = Mock(status_code=302)
        session.get.return_value = response
        with self.assertRaises(ValueError):
            images.download_image(URL, session)
        self.assertFalse(session.get.call_args.kwargs['allow_redirects'])
        response.close.assert_called_once()
        response = Mock(status_code=200)
        response.iter_content.return_value = [b'12345', b'6789']
        session.get.return_value = response
        with patch.object(images, 'MAX_IMAGE_BYTES', 6), self.assertRaises(ValueError):
            images.download_image(URL, session)
        response.close.assert_called_once()
        session.close.assert_not_called()

    def test_chaoxing_http_and_protocol_relative_image_urls_upgrade_to_https(self):
        cases = [
            ('http://p.ananas.chaoxing.com/star3/origin/a.png', 'https://p.ananas.chaoxing.com/star3/origin/a.png'),
            ('http://p.ananas.chaoxing.com:80/star3/origin/a.png?v=1', 'https://p.ananas.chaoxing.com/star3/origin/a.png?v=1'),
            ('//p.ananas.chaoxing.com/star3/origin/a.png', 'https://p.ananas.chaoxing.com/star3/origin/a.png'),
            ('https://p.ananas.chaoxing.com:443/star3/origin/a.png', 'https://p.ananas.chaoxing.com/star3/origin/a.png'),
            ('http://p.cldisk.com/star3/b.jpg', 'https://p.cldisk.com/star3/b.jpg'),
            ('//photo.chaoxing.com/p/c.png', 'https://photo.chaoxing.com/p/c.png'),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(images.checked_image_url(raw), expected)
                session = Mock()
                response = Mock(status_code=200)
                response.iter_content.return_value = [b'ok']
                session.get.return_value = response
                self.assertEqual(images.download_image(raw, session), b'ok')
                self.assertEqual(session.get.call_args.args[0], expected)
                self.assertFalse(session.get.call_args.kwargs['allow_redirects'])

    def test_extraction_preserves_images_before_ocr_and_cache_identity(self):
        html = f'<div data="1"><div class="TiMu" data="0"></div><div class="Zy_TItle">题<img src="{URL}"></div><ul><li>A. <img src="{SECOND}"></li><li>B. 无图</li></ul></div>'
        with patch('api.decode._ocr_image_to_text', return_value='formula'):
            q = _process_question(BeautifulSoup(html, 'lxml').div)
        self.assertIn('formula', q['title'])
        self.assertIn(SECOND, q['options'])
        self.assertEqual(q['_image_context']['urls'], [URL, SECOND])
        other = {**q, '_image_context': {**q['_image_context'], 'urls': [SECOND]}}
        self.assertNotEqual(CacheDAO.question_key(q), CacheDAO.question_key(other))

    def test_decompression_bomb_is_translated_to_value_error(self):
        # Build a tiny PNG whose declared dimensions claim a huge pixel count,
        # so Pillow raises DecompressionBombError on .size access.
        huge = io.BytesIO()
        with Image.new('RGB', (1, 1), 'white') as base:
            base.save(huge, format='PNG')
        huge_png = huge.getvalue()
        # Patch MAX_PIXELS so the size check passes but the bomb trigger hits.
        with patch.object(images, 'MAX_PIXELS', 0), \
             self.assertRaises(ValueError):
            images.png_data_url(huge_png)

    def test_total_bytes_limit_breaks_early(self):
        fixed = 'data:image/png;base64,AAAA'
        # Two distinct URLs so dedup keeps both; set a low total limit that
        # triggers on the first image (26 bytes > 13 byte cap).
        q = {'_image_context': {'title': '', 'options': '', 'urls': [URL, SECOND]}}
        with patch.object(images, 'png_data_url', return_value=fixed), \
             patch.object(images, 'download_image', return_value=b'\x89PNG\r\n\x1a\n'), \
             patch.object(images, 'MAX_TOTAL_BYTES', len(fixed) // 2):
            env, urls, warnings = images.build_image_env(q)
        self.assertEqual(urls, [])
        self.assertIn('image_total_limit', warnings)

    def test_non_text_nodes_are_excluded_from_extraction(self):
        html = '<div data="1"><div class="TiMu" data="0"></div><div class="Zy_TItle"><!-- secret -->题目<img src="%s"></div><ul><li>A. <img src="%s"></li></ul></div>' % (URL, SECOND)
        with patch('api.decode._ocr_image_to_text', return_value='formula'):
            q = _process_question(BeautifulSoup(html, 'lxml').div)
        # The comment must not leak into the extracted text.
        self.assertNotIn('secret', q['title'])

    def test_all_failed_and_count_limits(self):
        q = {'_image_context': {'title': URL, 'urls': [URL, SECOND]}}
        with patch.object(images, 'download_image', side_effect=ValueError()), patch.object(images, 'MAX_IMAGES', 1):
            env, urls, warnings = images.build_image_env(q)
        self.assertEqual(env, {'images': [], 'suggestion_title': '', 'suggestion_options': ''})
        self.assertEqual(urls, [])
        self.assertIn('image_count_limit', warnings)
        with patch.object(images, 'MAX_TOTAL_BYTES', 2), self.assertRaises(ValueError):
            images.validate_images([images.png_data_url(picture())])




class ImageParsingBoundaryTests(unittest.TestCase):
    def test_accessible_label_and_textarea_fields_survive(self):
        html = f'<div data="12"><div class="TiMu" data="2"></div><div class="Zy_TItle">Q</div><ul><li aria-label="A. 选择"><img src="{URL}"></li></ul><textarea name="answer12_0"></textarea><textarea name="answer12_1"></textarea></div>'
        with patch('api.decode._ocr_image_to_text', return_value=''):
            q = _process_question(BeautifulSoup(html, 'lxml').div)
        self.assertIn('A. ' + URL, q['options'])
        self.assertIn('answer12_0', q['answerField'])
        self.assertIn('answer12_1', q['answerField'])


class DownloadImageRobustnessTests(unittest.TestCase):
    def test_whitelisted_redirects_succeed_up_to_two_hops(self):
        session = Mock()
        hop1 = Mock(status_code=302, headers={'Location': 'https://photo.chaoxing.com/p/mid.png'})
        hop2 = Mock(status_code=301, headers={'location': '/p/final.png?v=1'})
        final = Mock(status_code=200, headers={})
        final.iter_content.return_value = [b'png-bytes']
        session.get.side_effect = [hop1, hop2, final]

        data = images.download_image(URL, session)
        self.assertEqual(data, b'png-bytes')
        self.assertEqual(session.get.call_count, 3)
        self.assertEqual(
            [call.args[0] for call in session.get.call_args_list],
            [URL, 'https://photo.chaoxing.com/p/mid.png', 'https://photo.chaoxing.com/p/final.png?v=1'],
        )
        for call in session.get.call_args_list:
            self.assertFalse(call.kwargs['allow_redirects'])
        hop1.close.assert_called_once()
        hop2.close.assert_called_once()
        final.close.assert_called_once()

    def test_redirect_to_untrusted_host_is_rejected_without_following(self):
        for bad_location in (
            'https://127.0.0.1/secret.png',
            'http://127.0.0.1/secret.png',
            'https://evil.example/a.png',
            '//evil.example/a.png',
            'https://photo.chaoxing.com:8443/a.png',
            'https://user:pw@photo.chaoxing.com/a.png',
            'https://photo.chaoxing.com/a.png#frag',
        ):
            with self.subTest(location=bad_location):
                session = Mock()
                resp = Mock(status_code=302, headers={'Location': bad_location})
                session.get.return_value = resp
                with self.assertRaisesRegex(ValueError, 'untrusted_image_redirect'):
                    images.download_image(URL, session)
                self.assertEqual(session.get.call_count, 1)
                self.assertFalse(session.get.call_args.kwargs['allow_redirects'])
                resp.close.assert_called_once()

    def test_more_than_two_redirects_is_rejected(self):
        session = Mock()
        r1 = Mock(status_code=302, headers={'Location': 'https://photo.chaoxing.com/1.png'})
        r2 = Mock(status_code=302, headers={'Location': 'https://p.cldisk.com/2.png'})
        r3 = Mock(status_code=302, headers={'Location': 'https://p.ananas.chaoxing.com/3.png'})
        session.get.side_effect = [r1, r2, r3]

        with self.assertRaisesRegex(ValueError, 'too_many_image_redirects'):
            images.download_image(URL, session)
        self.assertEqual(session.get.call_count, 3)
        r1.close.assert_called_once()
        r2.close.assert_called_once()
        r3.close.assert_called_once()

    def test_http_403_and_404_include_status_code_and_do_not_retry(self):
        for status in (403, 404):
            with self.subTest(status=status):
                session = Mock()
                resp = Mock(status_code=status, headers={})
                session.get.return_value = resp
                with patch.object(images.time, 'sleep') as sleep_mock:
                    with self.assertRaisesRegex(ValueError, f'image_http_error:{status}'):
                        images.download_image(URL, session)
                self.assertEqual(session.get.call_count, 1)
                sleep_mock.assert_not_called()
                resp.close.assert_called_once()

    def test_transient_503_retries_once_and_succeeds(self):
        session = Mock()
        r_503 = Mock(status_code=503, headers={})
        r_200 = Mock(status_code=200, headers={})
        r_200.iter_content.return_value = [b'recovered']
        session.get.side_effect = [r_503, r_200]

        with patch.object(images.time, 'sleep') as sleep_mock:
            data = images.download_image(URL, session)
        self.assertEqual(data, b'recovered')
        self.assertEqual(session.get.call_count, 2)
        sleep_mock.assert_called_once()
        r_503.close.assert_called_once()
        r_200.close.assert_called_once()

    def test_transient_503_exhausted_reports_status_code(self):
        session = Mock()
        r1 = Mock(status_code=503, headers={})
        r2 = Mock(status_code=503, headers={})
        session.get.side_effect = [r1, r2]

        with patch.object(images.time, 'sleep') as sleep_mock:
            with self.assertRaisesRegex(ValueError, 'image_http_error:503'):
                images.download_image(URL, session)
        self.assertEqual(session.get.call_count, 2)
        sleep_mock.assert_called_once()
        r1.close.assert_called_once()
        r2.close.assert_called_once()

    def test_connection_reset_retries_once_but_ssl_error_does_not(self):
        session = Mock()
        r_ok = Mock(status_code=200, headers={})
        r_ok.iter_content.return_value = [b'ok-after-reset']
        session.get.side_effect = [ConnectionResetError('reset by peer'), r_ok]

        with patch.object(images.time, 'sleep') as sleep_mock:
            self.assertEqual(images.download_image(URL, session), b'ok-after-reset')
        self.assertEqual(session.get.call_count, 2)
        sleep_mock.assert_called_once()
        r_ok.close.assert_called_once()

        ssl_session = Mock()
        ssl_session.get.side_effect = requests.exceptions.SSLError('bad cert')
        with patch.object(images.time, 'sleep') as sleep_mock:
            with self.assertRaises(requests.exceptions.SSLError):
                images.download_image(URL, ssl_session)
        self.assertEqual(ssl_session.get.call_count, 1)
        sleep_mock.assert_not_called()

if __name__ == "__main__":
    unittest.main()
