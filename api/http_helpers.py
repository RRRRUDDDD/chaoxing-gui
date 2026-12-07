# -*- coding: utf-8 -*-
"""
课程工具与独立作业共享的 HTTP 请求、取消等待与 HTML 登录态校验辅助模块。
"""
from __future__ import annotations

from contextlib import contextmanager
import re
import time
from typing import Any, Callable, Iterable, Optional

from bs4 import BeautifulSoup
import requests
from urllib3.util.retry import Retry

from api.captcha import is_captcha_response
from api.session import HTTP_TIMEOUT


class ToolCancelled(Exception):
    """The owning task requested cooperative cancellation."""


class NetworkRequestError(RuntimeError):
    """传输层请求失败（连接中断/读写超时），请求可能未到达平台。

    与"平台明确拒绝"（HTTP 状态码、业务校验失败）区分：前者对幂等调用
    （如绑定绝对位置的心跳）可以安全重试，后者重试没有意义。
    """


def scalar(value: Any) -> str:
    if isinstance(value, (str, int)) and not isinstance(value, bool):
        return str(value).strip()
    return ""


def check_html(text: str, label: str) -> BeautifulSoup:
    if not text.strip():
        raise RuntimeError(f"{label}返回了空页面")
    soup = BeautifulSoup(text, "html.parser")
    if (
        soup.select_one('input[type="password"]')
        or soup.select_one('form[action*="login"], form[action*="fanyalogin"]')
        or re.search(
            r"(?:location(?:\.href)?\s*=|http-equiv\s*=\s*['\"]?refresh)"
            r".{0,300}passport2\.chaoxing\.com",
            text,
            re.I | re.S,
        )
    ):
        raise RuntimeError(f"{label}需要重新登录")
    return soup


def check_cancelled(cancel_check: Optional[Callable[[], bool]]) -> None:
    if callable(cancel_check) and cancel_check():
        raise ToolCancelled("任务已停止")


def cancellable_wait(seconds: float, cancel_check: Optional[Callable[[], bool]]) -> None:
    deadline = time.monotonic() + seconds
    while True:
        check_cancelled(cancel_check)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(0.2, remaining))


@contextmanager
def without_retries(session, url: str, enabled: bool):
    if not enabled:
        yield
        return
    # This Session and its adapters belong to the current worker thread.
    # Although the platform uses GET, reports must never be auto-replayed.
    adapter = session.get_adapter(url)
    previous = adapter.max_retries
    adapter.max_retries = Retry(total=0, connect=0, read=0, status=0, redirect=0)
    try:
        yield
    finally:
        adapter.max_retries = previous


def request_with_captcha(
    chaoxing,
    method: str,
    url: str,
    label: str,
    *,
    cancel_check: Optional[Callable[[], bool]] = None,
    read_only: bool = False,
    no_retry: bool = False,
    statuses: Iterable[int] = (200,),
    **kwargs,
):
    """Execute an HTTP request with cancellation checks and captcha recovery.

    Streamed requests pass ``inspect_body=False`` to ``is_captcha_response`` so
    large download bodies are never eagerly read into memory.
    """
    check_cancelled(cancel_check)
    session = chaoxing.session_manager.get_session()
    inspect_body = not kwargs.get("stream", False)
    allowed_statuses = tuple(statuses)
    response = None
    try:
        with without_retries(session, url, no_retry):
            response = getattr(session, method)(
                url, timeout=HTTP_TIMEOUT, allow_redirects=False, **kwargs,
            )
        if is_captcha_response(response, inspect_body=inspect_body):
            if read_only:
                raise RuntimeError(f"{label}需要验证码，请手动验证后复核")
            response.close()
            response = None
            # A verification page means the request was refused, so
            # sending it once more after the pass cannot double-count.
            if not chaoxing.solve_captcha(cancel_check):
                check_cancelled(cancel_check)
                raise RuntimeError(f"{label}需要验证码，自动识别未通过，请在浏览器中手动完成验证")
            check_cancelled(cancel_check)
            with without_retries(session, url, no_retry):
                response = getattr(session, method)(
                    url, timeout=HTTP_TIMEOUT, allow_redirects=False, **kwargs,
                )
            if is_captcha_response(response, inspect_body=inspect_body):
                raise RuntimeError(f"{label}需要验证码，自动识别未通过，请在浏览器中手动完成验证")
        if response.status_code not in allowed_statuses:
            if response.status_code in {401, 403}:
                raise RuntimeError(f"{label}访问受限或登录已失效（HTTP {response.status_code}）")
            raise RuntimeError(f"{label}请求失败（HTTP {response.status_code}）")
        return response
    except requests.RequestException as exc:
        if response is not None:
            response.close()
        raise NetworkRequestError(f"{label}网络请求失败（{type(exc).__name__}）") from None
    except BaseException:
        if response is not None:
            response.close()
        raise


def request_text(
    chaoxing,
    method: str,
    url: str,
    label: str,
    *,
    cancel_check: Optional[Callable[[], bool]] = None,
    read_only: bool = False,
    no_retry: bool = False,
    statuses: Iterable[int] = (200,),
    **kwargs,
) -> str:
    response = request_with_captcha(
        chaoxing,
        method,
        url,
        label,
        cancel_check=cancel_check,
        read_only=read_only,
        no_retry=no_retry,
        statuses=statuses,
        **kwargs,
    )
    try:
        return response.text
    finally:
        response.close()


__all__ = [
    "NetworkRequestError",
    "ToolCancelled",
    "cancellable_wait",
    "check_cancelled",
    "check_html",
    "request_text",
    "request_with_captcha",
    "scalar",
    "without_retries",
]
