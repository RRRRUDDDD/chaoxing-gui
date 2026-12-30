# -*- coding: utf-8 -*-
"""
Desktop LAN mobile browser authentication & dynamic private-network CORS guard.

When the desktop Flask server is explicitly bound to a non-loopback host via
``CHAOXING_HOST`` (for example ``0.0.0.0`` or a LAN IPv4 address), this module:
  1. Allows CORS only from loopback and private RFC-1918 / mDNS ``.local`` origins
     on the bound port (never wildcard ``*`` with credentials).
  2. Requires every non-loopback client to present a valid LAN passcode/token via
     HttpOnly cookie (``cx_lan_session``), ``X-LAN-Token`` header, or
     ``Authorization: Bearer <token>``.
  3. Provides ``/api/lan/status``, ``/api/lan/auth``, and ``/api/lan/logout`` routes.
"""

from __future__ import annotations

import hmac
import ipaddress
import os
import secrets
import socket
import threading
import time
from urllib.parse import urlparse

from flask import Flask, Response, jsonify, make_response, request

LAN_COOKIE_NAME = "cx_lan_session"
LAN_COOKIE_MAX_AGE = 7 * 24 * 3600
_RATE_WINDOW_SEC = 60.0
_MAX_FAILURES_PER_WINDOW = 10

_EXEMPT_API_PATHS = frozenset({
    "/api/health",
    "/api/lan/status",
    "/api/lan/auth",
    "/api/lan/logout",
})


def is_loopback_host(host: str | None) -> bool:
    raw = str(host or "").strip().lower().strip("[]")
    if not raw or raw in {"127.0.0.1", "localhost", "::1"}:
        return True
    try:
        return ipaddress.ip_address(raw).is_loopback
    except ValueError:
        return False


def is_loopback_remote(remote_addr: str | None) -> bool:
    raw = str(remote_addr or "").strip().lower()
    if not raw:
        return False
    if raw.startswith("::ffff:"):
        raw = raw[7:]
    return is_loopback_host(raw)


def is_allowed_lan_origin(origin: str | None, port: int) -> bool:
    if not origin:
        return False
    parsed = urlparse(origin.strip())
    if parsed.scheme not in {"http", "https"}:
        return False
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname:
        return False
    try:
        origin_port = parsed.port
    except ValueError:
        return False
    expected_port = int(port)
    effective_origin_port = origin_port if origin_port is not None else (443 if parsed.scheme == "https" else 80)
    if expected_port > 0 and effective_origin_port != expected_port:
        return False

    if hostname == "localhost" or hostname.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(hostname)
        return ip.is_loopback or ip.is_private or ip.is_link_local
    except ValueError:
        return False


def discover_lan_ipv4_addresses() -> list[str]:
    ips: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            primary = s.getsockname()[0]
            if primary and not is_loopback_host(primary):
                ips.append(primary)
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addr = info[4][0]
            if addr and addr not in ips and not is_loopback_host(addr):
                ips.append(addr)
    except OSError:
        pass
    return ips


class LanAuthManager:
    def __init__(self, *, host: str, port: int, token: str | None = None, enforce_loopback: bool = False):
        self.host = str(host or "127.0.0.1").strip() or "127.0.0.1"
        self.port = int(port)
        self.enabled = not is_loopback_host(self.host)
        self.enforce_loopback = bool(enforce_loopback)
        explicit = (token if token is not None else os.environ.get("CHAOXING_LAN_TOKEN", "")).strip()
        self.token = explicit or (secrets.token_urlsafe(12) if self.enabled else "")
        self.token_source = "env" if explicit else ("generated" if self.enabled else "disabled")
        self._lock = threading.Lock()
        self._failures: dict[str, list[float]] = {}

    def verify_token(self, candidate: str | None) -> bool:
        if not self.enabled or not self.token:
            return False
        raw = str(candidate or "").strip()
        if not raw:
            return False
        return hmac.compare_digest(raw, self.token)

    def _extract_request_token(self) -> str:
        cookie_tok = request.cookies.get(LAN_COOKIE_NAME)
        if cookie_tok:
            return cookie_tok
        header_tok = request.headers.get("X-LAN-Token")
        if header_tok:
            return header_tok
        auth_header = request.headers.get("Authorization", "")
        if auth_header.lower().startswith("bearer "):
            return auth_header[7:].strip()
        return ""

    def is_request_authorized(self) -> bool:
        if not self.enabled:
            return True
        if not self.enforce_loopback and is_loopback_remote(request.remote_addr):
            return True
        return self.verify_token(self._extract_request_token())

    def _is_rate_limited(self, client_key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            recent = [ts for ts in self._failures.get(client_key, []) if now - ts < _RATE_WINDOW_SEC]
            self._failures[client_key] = recent
            return len(recent) >= _MAX_FAILURES_PER_WINDOW

    def _record_failure(self, client_key: str) -> None:
        now = time.monotonic()
        with self._lock:
            recent = [ts for ts in self._failures.get(client_key, []) if now - ts < _RATE_WINDOW_SEC]
            recent.append(now)
            self._failures[client_key] = recent

    def _clear_failures(self, client_key: str) -> None:
        with self._lock:
            self._failures.pop(client_key, None)

    def install(self, flask_app: Flask) -> None:
        flask_app.extensions["lan_auth"] = self

        @flask_app.before_request
        def _enforce_lan_auth():
            if not self.enabled:
                return None
            if request.method == "OPTIONS":
                origin = request.headers.get("Origin")
                if origin and is_allowed_lan_origin(origin, self.port):
                    resp = Response("", status=204)
                    resp.headers["Access-Control-Allow-Origin"] = origin
                    resp.headers["Access-Control-Allow-Credentials"] = "true"
                    resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-LAN-Token, Authorization"
                    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
                    resp.headers["Vary"] = "Origin"
                    return resp
                return None
            if not request.path.startswith("/api/"):
                return None
            if request.path in _EXEMPT_API_PATHS:
                return None
            if self.is_request_authorized():
                return None
            return jsonify({
                "status": False,
                "code": "LAN_AUTH_REQUIRED",
                "msg": "局域网访问需要输入访问口令",
            }), 401

        @flask_app.after_request
        def _apply_lan_cors(response):
            if not self.enabled:
                return response
            origin = request.headers.get("Origin")
            if origin and is_allowed_lan_origin(origin, self.port):
                response.headers["Access-Control-Allow-Origin"] = origin
                response.headers["Access-Control-Allow-Credentials"] = "true"
                response.headers["Access-Control-Allow-Headers"] = "Content-Type, X-LAN-Token, Authorization"
                response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
                existing_vary = response.headers.get("Vary", "")
                if "Origin" not in existing_vary:
                    response.headers["Vary"] = f"{existing_vary}, Origin".strip(", ")
            return response

        @flask_app.route("/api/lan/status", methods=["GET"])
        def lan_auth_status():
            authed = self.is_request_authorized()
            return jsonify({
                "status": True,
                "data": {
                    "lan_enabled": self.enabled,
                    "auth_required": self.enabled and not authed,
                    "authenticated": authed,
                },
            })

        @flask_app.route("/api/lan/auth", methods=["POST"])
        def lan_auth_login():
            if not self.enabled:
                return jsonify({"status": True, "msg": "本机回环模式无需局域网口令"})
            client_key = str(request.remote_addr or "unknown")
            if self._is_rate_limited(client_key):
                return jsonify({
                    "status": False,
                    "code": "LAN_AUTH_RATE_LIMITED",
                    "msg": "口令尝试次数过多，请 1 分钟后再试",
                }), 429
            body = request.get_json(silent=True) or {}
            candidate = body.get("token") if isinstance(body, dict) else ""
            if not self.verify_token(candidate):
                self._record_failure(client_key)
                return jsonify({
                    "status": False,
                    "code": "LAN_AUTH_INVALID",
                    "msg": "局域网访问口令错误",
                }), 401
            self._clear_failures(client_key)
            resp = make_response(jsonify({"status": True, "msg": "局域网验证通过"}))
            resp.set_cookie(
                LAN_COOKIE_NAME,
                self.token,
                max_age=LAN_COOKIE_MAX_AGE,
                httponly=True,
                samesite="Lax",
                path="/",
            )
            return resp

        @flask_app.route("/api/lan/logout", methods=["POST"])
        def lan_auth_logout():
            resp = make_response(jsonify({"status": True, "msg": "已清除局域网访问凭证"}))
            resp.delete_cookie(LAN_COOKIE_NAME, path="/")
            return resp
