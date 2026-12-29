"""Chaoxing "please verify" captcha, solved with the bundled OCR.

When requests are throttled the platform can answer with a verification page
that loads ``/processVerifyPng.ac`` and submits to ``/html/processVerify.ac``.
The image and the submission use the account's own session so that any cookie
the platform issues on success reaches every worker.

Detection is deliberately narrow: only a response that points at those two
endpoints (a redirect Location or a page body) counts. A plain 403 stays a
plain 403. No real throttled sample has been captured yet, so the rule is not
validated against the live platform; widen it only with captured evidence.
"""

import base64
from random import randint
from typing import Callable, Optional
from urllib.parse import urljoin, urlsplit

from loguru import logger

from api.captcha_ocr import CaptchaOcr as CaptchaOcr, captcha_ocr as captcha_ocr
from api.cookies import save_cookies

HOST = "https://mooc1.chaoxing.com"
IMAGE_PATH = "/processVerifyPng.ac"
SUBMIT_PATH = "/html/processVerify.ac"
_MARKERS = ("processverifypng.ac", "processverify.ac")
_PEEK_BYTES = 64 * 1024
# Only synthetic fixtures exist. Enable after real rejection/pass samples prove
# detection, success and cookie semantics; this is not a user-facing bypass flag.
CAPTCHA_PROTOCOL_VERIFIED = False


def is_captcha_response(response, *, inspect_body=True) -> bool:
    """True only when the response sends the user to the verification page."""
    if response is None:
        return False
    location = response.headers.get("Location")
    if isinstance(location, str) and response.status_code in (301, 302, 303, 307, 308, 403):
        try:
            target = urlsplit(urljoin(getattr(response, "url", None) or HOST, location))
            if (target.scheme == "https" and target.hostname == "mooc1.chaoxing.com"
                    and target.username is None and target.password is None and target.port in (None, 443)
                    and target.path.lower() in (IMAGE_PATH.lower(), SUBMIT_PATH.lower())):
                return True
        except ValueError:
            pass
    # Streamed downloads must never be eagerly read for HTML markers.
    if not inspect_body or response.status_code not in (200, 403):
        return False
    content_type = str(response.headers.get("Content-Type") or "").lower()
    if content_type and "html" not in content_type:
        return False
    try:
        body = response.text[:_PEEK_BYTES].lower()
    except Exception:
        return False
    return any(marker in body for marker in _MARKERS)


class CxCaptcha:
    """Fetch, recognize and submit one verification image for an account."""

    DEFAULT_OCR_ATTEMPTS = 3
    DEFAULT_MANUAL_ATTEMPTS = 3
    DEFAULT_MANUAL_TIMEOUT = 180.0

    def __init__(self, session_manager, account=None, ocr=None, manual_handler: Optional[Callable[[dict], dict]] = None):
        self.session_manager = session_manager
        self.account = account
        self.ocr = ocr
        self.manual_handler = manual_handler
        self._last_mime_type = "image/png"

    def fetch_image(self, session) -> Optional[bytes]:
        response = session.get(HOST + IMAGE_PATH, params={"t": randint(0, 2147483647)},
                               allow_redirects=False)
        try:
            content_type = str(response.headers.get("Content-Type") or "").lower()
            mime_type = content_type.split(";", 1)[0].strip()
            if response.status_code == 200 and mime_type.startswith("image/"):
                self._last_mime_type = mime_type
                return response.content
            return None
        finally:
            response.close()

    def submit(self, session, code: str) -> bool:
        response = session.get(HOST + SUBMIT_PATH, params={"ucode": code, "app": 0},
                               allow_redirects=False)
        try:
            # A passed check redirects back; a failed one redraws the page.
            return response.status_code in (301, 302, 303) and not is_captcha_response(response)
        finally:
            response.close()

    def _publish_cookies(self, session) -> None:
        # Any cookie issued with the pass must reach the other worker threads.
        self.session_manager.set_cookies(session.cookies)
        try:
            save_cookies(session, self.account)
        except OSError as exc:
            logger.warning("验证码通过后保存 Cookie 失败: {}", exc)

    def attempt(self, cancel_check=None) -> bool:
        """One fetch-recognize-submit round; publishes cookies on success."""
        cancelled = cancel_check or (lambda: False)
        if cancelled():
            return False
        engine = self.ocr or captcha_ocr()
        if engine is None or cancelled():
            return False
        session = self.session_manager.get_session()
        image = self.fetch_image(session)
        if not image or cancelled():
            return False
        code = engine.classification(image)
        if cancelled() or not code or not self.submit(session, code):
            return False
        self._publish_cookies(session)
        return True

    def attempt_with_fallback(
        self,
        manual_handler: Optional[Callable[[dict], dict]] = None,
        *,
        max_ocr_attempts: int = DEFAULT_OCR_ATTEMPTS,
        max_manual_attempts: int = DEFAULT_MANUAL_ATTEMPTS,
        timeout_seconds: float = DEFAULT_MANUAL_TIMEOUT,
        cancel_check=None,
        context: Optional[dict] = None,
    ) -> bool:
        """Try OCR up to ``max_ocr_attempts`` times, then fall back to an interactive manual handler.

        When the OCR engine is unavailable or fails ``max_ocr_attempts`` consecutive
        times, fetches a fresh verification image and invokes ``manual_handler`` (typically
        bridging to ``TaskStore.request_captcha``). On manual submit pass, publishes cookies
        to ``session_manager`` and persists them via ``save_cookies``. Returns ``False`` on
        skip, timeout, cancellation, or exhausted attempts so callers can apply backoff/manual-review.
        """
        cancelled = cancel_check or (lambda: False)
        if cancelled():
            return False

        handler = manual_handler if manual_handler is not None else self.manual_handler
        ocr_budget = max(0, int(max_ocr_attempts))
        manual_budget = max(1, int(max_manual_attempts))

        engine = self.ocr or captcha_ocr()
        fallback_reason = ""
        if engine is None:
            fallback_reason = "验证码 OCR 引擎不可用，请手动输入图片验证码"
        elif ocr_budget > 0:
            for ocr_attempt in range(1, ocr_budget + 1):
                if cancelled():
                    return False
                session = self.session_manager.get_session()
                image = self.fetch_image(session)
                if not image or cancelled():
                    continue
                try:
                    code = engine.classification(image)
                except Exception as exc:
                    logger.warning("验证码第 {} 次 OCR 识别异常: {}", ocr_attempt, exc)
                    continue
                if cancelled():
                    return False
                if code and self.submit(session, code):
                    self._publish_cookies(session)
                    return True
            fallback_reason = f"验证码自动识别连续 {ocr_budget} 次失败，请手动输入图片验证码"

        if handler is None or cancelled():
            return False

        ctx = context if isinstance(context, dict) else {}
        course_title = str(ctx.get("course_title") or ctx.get("course_name") or "")
        chapter_title = str(ctx.get("chapter_title") or ctx.get("chapter_name") or "")
        base_reason = str(ctx.get("reason") or "") or fallback_reason or "需要手动输入图片验证码"

        for manual_attempt in range(1, manual_budget + 1):
            if cancelled():
                return False
            session = self.session_manager.get_session()
            image = self.fetch_image(session)
            if not image or cancelled():
                return False
            mime_type = getattr(self, "_last_mime_type", "image/png") or "image/png"
            image_base64 = base64.b64encode(image).decode("ascii")

            def _refresh_image(current_session=session):
                if cancelled():
                    return None
                fresh = self.fetch_image(current_session)
                if not fresh:
                    return None
                fresh_mime = getattr(self, "_last_mime_type", "image/png") or "image/png"
                return (base64.b64encode(fresh).decode("ascii"), fresh_mime)

            attempt_reason = (
                base_reason
                if manual_attempt == 1
                else f"上次输入的验证码未通过，请重新输入（第 {manual_attempt}/{manual_budget} 次）"
            )
            payload = {
                "image_base64": image_base64,
                "mime_type": mime_type,
                "reason": attempt_reason,
                "course_title": course_title,
                "chapter_title": chapter_title,
                "attempt": manual_attempt,
                "max_attempts": manual_budget,
                "timeout_seconds": timeout_seconds,
                "refresh_image_cb": _refresh_image,
                "cancel_check": cancelled,
            }
            decision = handler(payload)
            if cancelled() or not isinstance(decision, dict):
                return False
            action = str(decision.get("action") or "").strip().lower()
            if action != "submit":
                return False
            code = str(decision.get("code") or "").strip()
            if not code or cancelled():
                return False
            if self.submit(session, code):
                self._publish_cookies(session)
                return True
            logger.warning("人工提交验证码第 {}/{} 次未通过", manual_attempt, manual_budget)

        return False


def build_task_store_captcha_handler(task_store, task_id: str) -> Callable[[dict], dict]:
    """Build a ``manual_handler`` bridging ``CxCaptcha.attempt_with_fallback`` to ``TaskStore.request_captcha``."""
    def _handle(payload: dict) -> dict:
        return task_store.request_captcha(
            task_id,
            image_base64=payload["image_base64"],
            mime_type=payload.get("mime_type", "image/png"),
            reason=payload.get("reason", ""),
            course_title=payload.get("course_title", ""),
            chapter_title=payload.get("chapter_title", ""),
            attempt=payload.get("attempt", 1),
            max_attempts=payload.get("max_attempts", CxCaptcha.DEFAULT_MANUAL_ATTEMPTS),
            timeout_seconds=payload.get("timeout_seconds", CxCaptcha.DEFAULT_MANUAL_TIMEOUT),
            refresh_image_cb=payload.get("refresh_image_cb"),
            cancel_check=payload.get("cancel_check"),
        )

    return _handle
