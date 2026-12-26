"""Bounded image transport and OCS dev image-suggestion environment."""
import base64
from collections.abc import Mapping
import io
import json
import re
import time
from urllib.parse import unquote, urljoin, urlsplit, urlunsplit

import requests
from bs4 import Comment, Declaration, Doctype, NavigableString, ProcessingInstruction
from PIL import Image

from api.config import GlobalConst as gc

MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_TOTAL_BYTES = 16 * 1024 * 1024
MAX_IMAGES = 20
MAX_PIXELS = 16_000_000
MIN_DIMENSION = 14
MAX_IMAGE_REDIRECTS = 2
MAX_IMAGE_TRANSIENT_RETRIES = 1
_REDIRECT_STATUS_CODES = frozenset({301, 302, 303, 307, 308})
_TRANSIENT_HTTP_STATUS_CODES = frozenset({502, 503, 504})
_TRANSIENT_RETRY_DELAY_S = 0.3
IMAGE_HOSTS = frozenset({'p.ananas.chaoxing.com', 'p.cldisk.com', 'photo.chaoxing.com'})


def checked_image_url(url):
    if not isinstance(url, str) or not url or len(url) > 4096 or any(ord(c) <= 32 or ord(c) == 127 or c == chr(92) for c in url):
        raise ValueError('invalid_image_url')
    candidate = f'https:{url}' if url.startswith('//') else url
    try:
        parts = urlsplit(candidate)
        port = parts.port
    except ValueError:
        raise ValueError('untrusted_image_url') from None
    host = (parts.hostname or '').lower()
    allowed_ports = (None, 443) if parts.scheme == 'https' else (None, 80)
    valid = (
        parts.scheme in ('https', 'http')
        and host in IMAGE_HOSTS
        and parts.username is None
        and parts.password is None
        and port in allowed_ports
        and not parts.fragment
    )
    if not valid:
        raise ValueError('untrusted_image_url')
    return urlunsplit(('https', host, parts.path, parts.query, ''))


def _get_redirect_location(response):
    headers = getattr(response, 'headers', None)
    if not isinstance(headers, Mapping):
        return None
    for key in ('Location', 'location'):
        value = headers.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    for key, value in headers.items():
        if isinstance(key, str) and key.lower() == 'location' and isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _is_transient_connection_error(exc):
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, requests.exceptions.ChunkedEncodingError)):
        return True
    if isinstance(exc, requests.exceptions.ConnectionError):
        return not isinstance(exc, (requests.exceptions.SSLError, requests.exceptions.ProxyError))
    return False


def download_image(url, session=None):
    current_url = checked_image_url(url)
    owned = session is None
    if owned:
        session = requests.Session()
        session.headers.update(gc.HEADERS)
    redirects = 0
    transient_retries = 0
    try:
        while True:
            response = None
            try:
                response = session.get(
                    current_url,
                    headers={'Referer': 'https://mooc1.chaoxing.com/'},
                    timeout=8,
                    stream=True,
                    allow_redirects=False,
                )
                status = response.status_code
                if status in _REDIRECT_STATUS_CODES:
                    location = _get_redirect_location(response)
                    if not location:
                        raise ValueError(f'image_http_error:{status}')
                    if redirects >= MAX_IMAGE_REDIRECTS:
                        raise ValueError('too_many_image_redirects')
                    if any(ord(c) <= 32 or ord(c) == 127 or c == chr(92) for c in location):
                        raise ValueError('untrusted_image_redirect')
                    next_url = urljoin(current_url, location)
                    try:
                        current_url = checked_image_url(next_url)
                    except ValueError:
                        raise ValueError('untrusted_image_redirect') from None
                    redirects += 1
                    continue

                if status in _TRANSIENT_HTTP_STATUS_CODES and transient_retries < MAX_IMAGE_TRANSIENT_RETRIES:
                    transient_retries += 1
                    response.close()
                    response = None
                    time.sleep(_TRANSIENT_RETRY_DELAY_S)
                    continue

                if status != 200:
                    raise ValueError(f'image_http_error:{status}')

                chunks, size = [], 0
                for chunk in response.iter_content(64 * 1024):
                    size += len(chunk)
                    if size > MAX_IMAGE_BYTES:
                        raise ValueError('image_too_large')
                    chunks.append(chunk)
                return b''.join(chunks)
            except Exception as exc:
                if _is_transient_connection_error(exc) and transient_retries < MAX_IMAGE_TRANSIENT_RETRIES:
                    transient_retries += 1
                    if response is not None:
                        response.close()
                        response = None
                    time.sleep(_TRANSIENT_RETRY_DELAY_S)
                    continue
                raise
            finally:
                if response is not None:
                    response.close()
    finally:
        if owned:
            session.close()


def png_data_url(content):
    if not content or len(content) > MAX_IMAGE_BYTES:
        raise ValueError('image_too_large_or_empty')
    try:
        with Image.open(io.BytesIO(content)) as source:
            width, height = source.size
            if width < 1 or height < 1 or width * height > MAX_PIXELS:
                raise ValueError('image_pixel_limit')
            scale = max(1, MIN_DIMENSION / min(width, height))
            size = (round(width * scale), round(height * scale))
            if size[0] * size[1] > MAX_PIXELS:
                raise ValueError('image_pixel_limit')
            image = source.convert('RGBA')
            if scale > 1:
                resized = image.resize(size, Image.Resampling.LANCZOS)
                image.close()
                image = resized
            try:
                with io.BytesIO() as output:
                    image.save(output, format='PNG')
                    data = output.getvalue()
            finally:
                image.close()
    except Image.DecompressionBombError:
        # Pillow raises this (a plain Exception subclass) for images whose
        # decoded pixel count exceeds Image.MAX_IMAGE_PIXELS. Translate it so
        # callers' `except (ValueError, OSError)` is sufficient.
        raise ValueError('image_pixel_limit') from None
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError('image_too_large')
    return 'data:image/png;base64,' + base64.b64encode(data).decode('ascii')


def validate_data_url(value):
    if not isinstance(value, str) or len(value) > MAX_IMAGE_BYTES * 4 // 3 + 100:
        raise ValueError('invalid_image_data')
    match = re.fullmatch(r'data:image/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)', value)
    if not match:
        raise ValueError('invalid_image_data')
    try:
        content = base64.b64decode(match[1], validate=True)
    except ValueError:
        raise ValueError('invalid_image_data') from None
    return png_data_url(content)


def validate_images(values):
    if not isinstance(values, list) or len(values) > MAX_IMAGES:
        raise ValueError('invalid_image_list')
    result, total = [], 0
    for value in values:
        normalized = validate_data_url(value)
        total += len(normalized)
        if total > MAX_TOTAL_BYTES:
            raise ValueError('image_total_limit')
        result.append(normalized)
    return result


def extract_latex_formula(tag):
    """Decode Chaoxing inline `.ans-latex-moudle` formula `data` attribute."""
    if tag is None or not hasattr(tag, 'get'):
        return None
    classes = tag.get('class')
    if not classes:
        return None
    class_list = classes.split() if isinstance(classes, str) else [str(c) for c in classes]
    if 'ans-latex-moudle' not in class_list:
        return None
    encoded = tag.get('data')
    if not isinstance(encoded, str) or not encoded.strip():
        return None
    try:
        decoded = unquote(encoded).strip()
    except Exception:
        return None
    if not decoded:
        return None
    if decoded.startswith('"') and decoded.endswith('"'):
        try:
            parsed = json.loads(decoded)
            if isinstance(parsed, str):
                decoded = parsed.strip()
        except (ValueError, TypeError):
            pass
    return decoded or None


def extract_image_text_with_meta(element):
    """Extract text, non-formula image URLs, and whether inline LaTeX was decoded."""
    if element is None:
        return '', [], False
    parts, urls = [], []
    has_latex = False

    def _walk(node):
        nonlocal has_latex
        for child in getattr(node, 'children', ()):
            if isinstance(child, (Comment, ProcessingInstruction, Declaration, Doctype)):
                continue
            if isinstance(child, NavigableString):
                parts.append(str(child))
                continue
            latex = extract_latex_formula(child)
            if latex:
                parts.append(f'[公式: {latex}]')
                has_latex = True
                continue
            if child.name == 'img':
                url = child.get('src', '')
                if url:
                    parts.append(' ' + url + ' ')
                    urls.append(url)
            elif child.name == 'br':
                parts.append('\n')
            else:
                _walk(child)

    top_latex = extract_latex_formula(element)
    if top_latex:
        parts.append(f'[公式: {top_latex}]')
        has_latex = True
    else:
        _walk(element)

    text = ''.join(parts).strip()
    label = re.match(r'([A-Z][.．、:：)）])', element.get('aria-label', '').strip())
    if (urls or has_latex) and label and not text.startswith(label[1]):
        text = label[1] + ' ' + text
    return text, urls, has_latex


def extract_image_text(element):
    """Keep image URLs in text before OCR; do not fetch during extraction."""
    text, urls, _ = extract_image_text_with_meta(element)
    return text, urls


def build_image_env(question, session=None):
    raw = question.get('_image_context') or {}
    title = raw.get('title', question.get('title', ''))
    options = raw.get('options', question.get('options', ''))
    if isinstance(options, list):
        options = '\n'.join(options)
    urls = list(dict.fromkeys(raw.get('urls', [])))
    images, uploaded, failures = [], [], []
    total = 0
    for url in urls[:MAX_IMAGES]:
        if total > MAX_TOTAL_BYTES:
            failures.append('image_total_limit')
            break
        try:
            data = validate_data_url(url) if url.startswith('data:') else png_data_url(download_image(url, session))
            total += len(data)
            if total > MAX_TOTAL_BYTES:
                failures.append('image_total_limit')
                break
            images.append(data)
            uploaded.append(url)
        except (ValueError, OSError, requests.RequestException):
            failures.append('image_conversion_failed')
    if len(urls) > MAX_IMAGES:
        failures.append('image_count_limit')
    env = {'images': images, 'suggestion_title': '', 'suggestion_options': ''}
    if uploaded:
        mapping = {url: f' [图片{index}] ' for index, url in enumerate(uploaded, 1)}
        pattern = re.compile('|'.join(re.escape(url) for url in sorted(uploaded, key=len, reverse=True)))
        env['suggestion_title'] = pattern.sub(lambda m: mapping[m[0]], title)
        env['suggestion_options'] = pattern.sub(lambda m: mapping[m[0]], options)
    return env, uploaded, failures


def restore_image_answer(answer, urls):
    if not isinstance(answer, str):
        return answer
    return re.sub(r'\[图片(\d+)\]', lambda m: urls[int(m[1]) - 1]
                  if 0 < int(m[1]) <= len(urls) else m[0], answer)
