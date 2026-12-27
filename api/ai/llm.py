"""Multi-protocol LLM client.

Supports:
- openai_chat (/chat/completions)
- openai_responses (/responses)
- anthropic (/messages)
with multimodal images, reasoning/thinking fields, retries, and connection testing.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import ipaddress
import json
import re
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlsplit, urlunsplit

import requests
from requests.adapters import HTTPAdapter

from api.logger import logger
from api.privacy import redact
from api.ai.rate_limit import (
    MAX_RATE_LIMIT_RETRIES,
    ProviderRateLimiter,
    default_rate_limiters,
)

_LLM_POOL_CONNECTIONS = 16
_LLM_POOL_MAXSIZE = 32
_llm_session_local = threading.local()
_llm_sessions_lock = threading.Lock()
_llm_sessions_generation = 0
_llm_sessions_all: List[requests.Session] = []


def _create_pooled_session() -> requests.Session:
    sess = requests.Session()
    adapter = HTTPAdapter(pool_connections=_LLM_POOL_CONNECTIONS, pool_maxsize=_LLM_POOL_MAXSIZE)
    sess.mount("https://", adapter)
    sess.mount("http://", adapter)
    return sess


def get_llm_http_session() -> requests.Session:
    """Return this thread's shared pooled requests.Session for LLM HTTP requests."""
    gen = _llm_sessions_generation
    cached_gen = getattr(_llm_session_local, "generation", -1)
    cached_sess = getattr(_llm_session_local, "session", None)
    if cached_sess is not None and cached_gen == gen:
        return cached_sess
    new_sess = _create_pooled_session()
    with _llm_sessions_lock:
        current_gen = _llm_sessions_generation
        _llm_sessions_all.append(new_sess)
    _llm_session_local.session = new_sess
    _llm_session_local.generation = current_gen
    return new_sess


def close_llm_http_sessions() -> int:
    """Close and discard all pooled LLM HTTP sessions created across threads."""
    global _llm_sessions_generation
    with _llm_sessions_lock:
        _llm_sessions_generation += 1
        sessions = list(_llm_sessions_all)
        _llm_sessions_all.clear()
    _llm_session_local.session = None
    _llm_session_local.generation = -1
    closed = 0
    for sess in sessions:
        try:
            sess.close()
            closed += 1
        except Exception as exc:
            logger.debug("关闭 LLM HTTP 连接池 Session 失败: {}", redact(exc))
    return closed


class ModelCallError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status_code: Optional[int] = None,
        retryable: bool = True,
        retry_after: Optional[str] = None,
        error_code: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retryable = retryable
        self.retry_after = retry_after
        self.error_code = error_code


@dataclass
class ModelCallResult:
    content: str
    reasoning: str = ""
    model_id: str = ""
    model_name: str = ""
    platform_name: str = ""
    duration_ms: int = 0
    usage: Dict[str, Any] = field(default_factory=dict)
    tool_calls: List[Dict[str, Any]] = field(default_factory=list)


def _parse_tool_arguments(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except Exception as exc:
            logger.debug("解析模型工具调用参数 JSON 失败: {}", redact(exc))
    return {}


def _strip_code_fence(text: str) -> str:
    cleaned = (text or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[\w-]*\s*\n?", "", cleaned)
        cleaned = re.sub(r"\n?```\s*$", "", cleaned)
    return cleaned.strip()


def _extract_think_tags(content: str, reasoning: str) -> tuple[str, str]:
    """Some OpenAI-compatible gateways embed <think>...</think> inline."""
    if not content or "<think>" not in content:
        return content, reasoning
    matches = re.findall(r"<think>(.*?)</think>", content, flags=re.S | re.I)
    if not matches:
        return content, reasoning
    extracted = "\n".join(m.strip() for m in matches if m.strip())
    cleaned = re.sub(r"<think>.*?</think>", "", content, flags=re.S | re.I).strip()
    merged_reasoning = (reasoning + "\n" + extracted).strip() if reasoning else extracted
    return cleaned, merged_reasoning


def _resolve_protocol(platform: Dict[str, Any], model: Dict[str, Any]) -> str:
    model_proto = (model.get("apiProtocol") or "").strip()
    if model_proto in ("openai_chat", "openai_responses", "anthropic"):
        return model_proto
    plat_proto = (platform.get("apiProtocol") or "").strip()
    if plat_proto in ("openai_chat", "openai_responses", "anthropic"):
        return plat_proto
    base_url = (platform.get("baseUrl") or "").lower()
    if "anthropic" in base_url:
        return "anthropic"
    return "openai_chat"


def is_local_platform(platform: Optional[Dict[str, Any]]) -> bool:
    """Return True when the platform explicitly declares local/self-hosted mode."""
    if not isinstance(platform, dict):
        return False
    pid = str(platform.get("id") or "").strip().lower()
    if pid in _LOCAL_PLATFORM_IDS:
        return True
    return bool(platform.get("allowLocal") or platform.get("isLocal"))


def validate_llm_base_url(base_url: str, *, allow_local: bool = False) -> str:
    """Validate an LLM platform base URL against SSRF, metadata endpoints, and unsafe schemes."""
    if not isinstance(base_url, str):
        raise ValueError("平台接口地址无效")
    raw = base_url.strip()
    if not raw or len(raw) > 2048 or _UNSAFE_URL_RE.search(raw):
        raise ValueError("平台接口地址格式无效")
    try:
        parts = urlsplit(raw)
        _ = parts.port
    except ValueError:
        raise ValueError("平台接口地址端口无效") from None
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError("平台接口地址仅支持 http 或 https 协议")
    if parts.username is not None or parts.password is not None:
        raise ValueError("平台接口地址不允许包含认证凭据")
    if parts.fragment:
        raise ValueError("平台接口地址不允许包含锚点")
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError("平台接口地址缺少主机名")
    if host in _CLOUD_METADATA_HOSTS or host.endswith(".metadata.google.internal"):
        raise ValueError("拒绝访问云元数据地址")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if _OBFUSCATED_IPV4_RE.fullmatch(host):
            raise ValueError("平台接口地址包含不受支持的数字/进制主机名") from None
        if not allow_local and (host == "localhost" or host.endswith(".localhost")):
            raise ValueError("非本机模式拒绝访问本机或内网地址")
    else:
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip in _CLOUD_METADATA_IPS or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            raise ValueError("拒绝访问云元数据或不受信任的网络地址")
        if not allow_local and (ip.is_loopback or ip.is_private or ip.is_reserved):
            raise ValueError("非本机模式拒绝访问本机或内网地址")
    path = (parts.path or "").rstrip("/")
    if ".." in path.split("/"):
        raise ValueError("平台接口路径无效")
    return urlunsplit((scheme, parts.netloc, path, parts.query, ""))


def _normalize_endpoint(base_url: str, suffix: str, *, allow_local: bool = False) -> str:
    raw = (base_url or "").strip()
    if not raw:
        raise ModelCallError("未配置平台 Base URL", retryable=False)
    try:
        url = validate_llm_base_url(raw, allow_local=allow_local).rstrip("/")
    except ValueError as exc:
        raise ModelCallError(str(exc), retryable=False) from exc
    if url.endswith(suffix):
        return url
    return f"{url}{suffix}"


def _join_text_parts(value: Any) -> str:
    if isinstance(value, str):
        return value
    if not isinstance(value, list):
        return ""
    parts: List[str] = []
    for item in value:
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict):
            if isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item.get("content"), str):
                parts.append(item["content"])
    return "".join(parts)


_API_KEY_REDACTED = "[已隐藏 API Key]"
_UNSAFE_URL_RE = re.compile(r"[\x00-\x20\x7f\\]")
_OBFUSCATED_IPV4_RE = re.compile(
    r"^(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)){0,3}$",
    re.I,
)
_LOCAL_PLATFORM_IDS = frozenset({"ollama", "lmstudio", "local", "vllm", "llamacpp"})
_CLOUD_METADATA_HOSTS = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "instance-data",
    "metadata.azure.internal",
})
_CLOUD_METADATA_IPS = frozenset({
    ipaddress.ip_address("169.254.169.254"),
    ipaddress.ip_address("100.100.100.200"),
    ipaddress.ip_address("fd00:ec2::254"),
})
_MAX_ERROR_SUMMARY_CHARS = 240
_QUOTA_ERROR_CODES = frozenset({
    "insufficient_quota",
    "quota_exceeded",
    "billing_hard_limit_reached",
    "insufficient_balance",
})
_AUTH_ERROR_CODES = frozenset({
    "invalid_api_key",
    "authentication_error",
    "invalid_x_api_key",
    "unauthorized",
})
_CONTEXT_ERROR_CODES = frozenset({
    "context_length_exceeded",
    "string_above_max_length",
    "max_tokens_exceeded",
})
_NOT_FOUND_ERROR_CODES = frozenset({
    "model_not_found",
    "not_found_error",
    "deployment_not_found",
})


def _mask_api_key(text: str, api_key: str) -> str:
    cleaned = str(text or "")
    key = str(api_key or "").strip()
    if key:
        cleaned = cleaned.replace(key, _API_KEY_REDACTED)
    return cleaned


def _extract_error_fields(body_json: Any, raw_text: str) -> Tuple[str, str, str]:
    code = ""
    err_type = ""
    detail = ""
    if isinstance(body_json, dict):
        err = body_json.get("error")
        if isinstance(err, dict):
            code = str(err.get("code") or "").strip().lower()
            err_type = str(err.get("type") or "").strip().lower()
            detail = str(err.get("message") or "").strip()
            if not detail:
                try:
                    detail = json.dumps(err, ensure_ascii=False)
                except Exception:
                    detail = str(err)
        elif err:
            detail = str(err).strip()
        elif body_json.get("message"):
            detail = str(body_json["message"]).strip()
            code = str(body_json.get("code") or "").strip().lower()
            err_type = str(body_json.get("type") or "").strip().lower()
    if not detail and raw_text:
        detail = str(raw_text).strip()
    return code, err_type, detail


def _analyze_llm_error(
    status_code: Optional[int],
    body_json: Any = None,
    raw_text: str = "",
    api_key: str = "",
) -> Tuple[str, Optional[str], bool]:
    status = int(status_code) if status_code is not None else 0
    code, err_type, detail = _extract_error_fields(body_json, raw_text)
    codes = {c for c in (code, err_type) if c}

    # First strip any echoed API key before running global privacy redaction.
    safe_detail = redact(_mask_api_key(detail, api_key)).strip()
    if len(safe_detail) > _MAX_ERROR_SUMMARY_CHARS:
        safe_detail = safe_detail[:_MAX_ERROR_SUMMARY_CHARS].rstrip() + "..."

    if codes & _QUOTA_ERROR_CODES:
        hint = "账户额度不足，请检查服务商的额度和账单。"
        retryable = False
    elif (codes & _AUTH_ERROR_CODES) or status == 401:
        hint = "身份验证失败，请检查 API Key 是否正确或已过期。"
        retryable = False
    elif codes & _CONTEXT_ERROR_CODES:
        hint = "请求内容超过模型上下文长度限制，请缩短输入或更换长上下文模型。"
        retryable = False
    elif codes & _NOT_FOUND_ERROR_CODES:
        hint = "未找到请求的模型或接口，请检查模型名称与 Base URL 配置。"
        retryable = False
    elif status == 403 or "permission_error" in codes:
        hint = "服务商拒绝访问，请检查账户权限、API Key 及模型访问权限。"
        retryable = False
    elif status == 404:
        hint = "未找到请求的接口或模型，请检查 Base URL 和模型名称。"
        retryable = False
    elif status in (408, 504):
        hint = "服务处理超时，请稍后重试。"
        retryable = True
    elif status == 413:
        hint = "请求内容过大，请精简题目或图片后重试。"
        retryable = False
    elif status == 429 or "rate_limit_error" in codes:
        hint = "请求受到频率限制，请稍后重试，并检查账户额度和请求频率。"
        retryable = True
    elif status in (400, 422) or "invalid_request_error" in codes:
        hint = "服务商拒绝了请求，请检查模型参数、协议类型和请求内容。"
        retryable = False
    elif status == 409:
        hint = "请求存在冲突，请稍后重试。"
        retryable = True
    elif 500 <= status <= 599 or "overloaded_error" in codes or "server_error" in codes:
        hint = "模型服务暂时无法处理请求，请稍后重试。"
        retryable = True
    else:
        hint = "模型服务返回错误，请检查服务商的错误信息和接口配置。"
        retryable = False

    prefix = f"HTTP {status}：" if status else "模型请求失败："
    message = f"{prefix}{hint}" + (f"（详情：{safe_detail}）" if safe_detail else "")
    return message, (code or err_type or None), retryable


def classify_llm_error(
    status_code: Optional[int],
    body_json: Any = None,
    raw_text: str = "",
    api_key: str = "",
) -> str:
    """Classify an upstream LLM HTTP/body error into an actionable Chinese message with API key redaction."""
    message, _, _ = _analyze_llm_error(status_code, body_json, raw_text, api_key)
    return message


def _ensure_utf8_encoding(resp: Any) -> None:
    """Default responses without an explicit Content-Type charset to UTF-8.

    `requests` defaults any `text/*` response (including `text/event-stream`,
    `text/plain`, and `text/json`) to `ISO-8859-1` when `charset=` is omitted,
    which turns UTF-8 text into mojibake and splits SSE lines on UTF-8 byte 0x85.
    """
    headers = getattr(resp, "headers", None) or {}
    ctype = ""
    if hasattr(headers, "get"):
        ctype = str(headers.get("Content-Type") or headers.get("content-type") or "").lower()
    if "charset=" not in ctype:
        try:
            resp.encoding = "utf-8"
        except Exception as exc:
            logger.debug("设置响应默认 UTF-8 编码失败: {}", redact(exc))


def _format_http_error(resp: requests.Response, *, api_key: str = "") -> ModelCallError:
    _ensure_utf8_encoding(resp)
    status = resp.status_code
    body_json: Any = None
    raw_text = ""
    try:
        raw_text = resp.text or ""
    except Exception:
        raw_text = ""
    try:
        body_json = resp.json()
    except Exception:
        body_json = None

    headers = getattr(resp, "headers", None) or {}
    retry_after = None
    if hasattr(headers, "get"):
        retry_after = headers.get("Retry-After") or headers.get("retry-after")

    msg, error_code, retryable = _analyze_llm_error(status, body_json, raw_text, api_key)
    return ModelCallError(
        msg,
        status_code=status,
        retryable=retryable,
        retry_after=str(retry_after).strip() if retry_after is not None else None,
        error_code=error_code,
    )


def _to_openai_chat_messages(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role", "user")
        content = msg.get("content", "")
        images = msg.get("images") or []
        tool_calls = msg.get("tool_calls") or []
        if role == "tool":
            out.append({
                "role": "tool",
                "tool_call_id": str(msg.get("tool_call_id") or ""),
                "content": str(content or ""),
            })
        elif role == "assistant" and tool_calls:
            formatted_calls = []
            for idx, tc in enumerate(tool_calls):
                args = tc.get("arguments")
                args_str = args if isinstance(args, str) else json.dumps(args or {}, ensure_ascii=False)
                formatted_calls.append({
                    "id": str(tc.get("id") or f"call_{idx + 1}"),
                    "type": "function",
                    "function": {
                        "name": str(tc.get("name") or ""),
                        "arguments": args_str,
                    },
                })
            entry: Dict[str, Any] = {"role": "assistant", "tool_calls": formatted_calls}
            if content:
                entry["content"] = content
            else:
                entry["content"] = None
            out.append(entry)
        elif images and isinstance(content, str):
            parts: List[Dict[str, Any]] = [{"type": "text", "text": content}]
            for img in images:
                if isinstance(img, str) and img.strip():
                    parts.append({"type": "image_url", "image_url": {"url": img.strip()}})
            out.append({"role": role, "content": parts})
        else:
            out.append({"role": role, "content": content})
    return out


def _to_openai_responses_input(messages: List[Dict[str, Any]]) -> tuple[str, List[Dict[str, Any]]]:
    instructions: List[str] = []
    items: List[Dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role", "user")
        content = msg.get("content", "")
        images = msg.get("images") or []
        tool_calls = msg.get("tool_calls") or []
        if role == "system":
            if isinstance(content, str) and content.strip():
                instructions.append(content.strip())
            continue
        if role == "tool":
            items.append({
                "type": "function_call_output",
                "call_id": str(msg.get("tool_call_id") or ""),
                "output": str(content or ""),
            })
            continue
        parts: List[Dict[str, Any]] = []
        if isinstance(content, str) and content:
            parts.append({"type": "input_text" if role == "user" else "output_text", "text": content})
        elif isinstance(content, list):
            for p in content:
                if isinstance(p, dict) and p.get("type") == "text":
                    parts.append({"type": "input_text", "text": str(p.get("text") or "")})
                elif isinstance(p, dict) and p.get("type") == "image_url":
                    url = (p.get("image_url") or {}).get("url")
                    if url:
                        parts.append({"type": "input_image", "image_url": url})
        for img in images:
            if isinstance(img, str) and img.strip():
                parts.append({"type": "input_image", "image_url": img.strip()})
        if parts or not tool_calls:
            items.append({"role": role, "content": parts})
        if role == "assistant" and tool_calls:
            for idx, tc in enumerate(tool_calls):
                args = tc.get("arguments")
                args_str = args if isinstance(args, str) else json.dumps(args or {}, ensure_ascii=False)
                items.append({
                    "type": "function_call",
                    "call_id": str(tc.get("id") or f"call_{idx + 1}"),
                    "name": str(tc.get("name") or ""),
                    "arguments": args_str,
                })
    return "\n\n".join(instructions), items


def _data_url_to_anthropic_image(url: str) -> Optional[Dict[str, Any]]:
    match = re.match(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", url.strip(), flags=re.S)
    if match:
        return {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": match.group(1),
                "data": match.group(2),
            },
        }
    if url.startswith(("http://", "https://")):
        return {
            "type": "image",
            "source": {"type": "url", "url": url.strip()},
        }
    return None


def _to_anthropic_payload(messages: List[Dict[str, Any]]) -> tuple[str, List[Dict[str, Any]]]:
    system_parts: List[str] = []
    out: List[Dict[str, Any]] = []
    for msg in messages:
        role = msg.get("role", "user")
        content = msg.get("content", "")
        images = msg.get("images") or []
        tool_calls = msg.get("tool_calls") or []
        if role == "system":
            if isinstance(content, str) and content.strip():
                system_parts.append(content.strip())
            continue
        if role == "tool":
            tool_result_block = {
                "type": "tool_result",
                "tool_use_id": str(msg.get("tool_call_id") or ""),
                "content": str(content or ""),
            }
            if out and out[-1]["role"] == "user" and isinstance(out[-1]["content"], list):
                out[-1]["content"].append(tool_result_block)
            else:
                out.append({"role": "user", "content": [tool_result_block]})
            continue
        blocks: List[Dict[str, Any]] = []
        if isinstance(content, str) and content:
            blocks.append({"type": "text", "text": content})
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    blocks.append({"type": "text", "text": str(part.get("text") or "")})
                elif isinstance(part, dict) and part.get("type") == "image_url":
                    img_block = _data_url_to_anthropic_image(str((part.get("image_url") or {}).get("url") or ""))
                    if img_block:
                        blocks.append(img_block)
        for img in images:
            if isinstance(img, str) and img.strip():
                img_block = _data_url_to_anthropic_image(img)
                if img_block:
                    blocks.append(img_block)
        if role == "assistant" and tool_calls:
            for idx, tc in enumerate(tool_calls):
                blocks.append({
                    "type": "tool_use",
                    "id": str(tc.get("id") or f"call_{idx + 1}"),
                    "name": str(tc.get("name") or ""),
                    "input": _parse_tool_arguments(tc.get("arguments")),
                })
        if not blocks:
            blocks.append({"type": "text", "text": ""})
        mapped_role = "assistant" if role == "assistant" else "user"
        if out and out[-1]["role"] == mapped_role and isinstance(out[-1]["content"], list):
            out[-1]["content"].extend(blocks)
        else:
            out.append({"role": mapped_role, "content": blocks})
    return "\n\n".join(system_parts), out


def _to_anthropic_tools(tools: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    converted: List[Dict[str, Any]] = []
    for item in tools:
        fn = item.get("function") if isinstance(item, dict) else None
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        converted.append({
            "name": str(fn["name"]),
            "description": str(fn.get("description") or ""),
            "input_schema": fn.get("parameters") or {"type": "object", "properties": {}},
        })
    return converted


def _to_responses_tools(tools: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    converted: List[Dict[str, Any]] = []
    for item in tools:
        fn = item.get("function") if isinstance(item, dict) else None
        if not isinstance(fn, dict) or not fn.get("name"):
            continue
        converted.append({
            "type": "function",
            "name": str(fn["name"]),
            "description": str(fn.get("description") or ""),
            "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
        })
    return converted


def _build_protocol_request(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    stream: bool = False,
    include_stream_usage: bool = True,
) -> Tuple[str, str, Dict[str, str], Dict[str, Any], str, str]:
    protocol = _resolve_protocol(platform, model)
    runtime_model = str(model.get("modelId") or model.get("id") or "").strip()
    if not runtime_model:
        raise ModelCallError("模型 ID 为空", retryable=False)
    api_key = str(platform.get("apiKey") or "").strip()
    base_url = str(platform.get("baseUrl") or "").strip()
    if not base_url:
        raise ModelCallError(f"平台 {platform.get('displayName', '')} 未配置接口地址", retryable=False)

    temp = model.get("temperature", 0.2) if temperature is None else temperature
    limit = int(model.get("maxTokens", 4096) if max_tokens is None else max_tokens)
    enable_thinking = bool(model.get("enableThinking", False))
    thinking_effort = str(model.get("thinkingEffort") or "medium").strip().lower()

    headers: Dict[str, str] = {"Content-Type": "application/json"}
    if isinstance(platform.get("customHeaders"), dict):
        for k, v in platform["customHeaders"].items():
            if k and v is not None:
                headers[str(k)] = str(v)

    allow_local = is_local_platform(platform)
    if protocol == "anthropic":
        endpoint = _normalize_endpoint(base_url, "/messages", allow_local=allow_local)
        if api_key:
            headers["x-api-key"] = api_key
        headers.setdefault("anthropic-version", "2023-06-01")
        system_prompt, anthropic_msgs = _to_anthropic_payload(messages)
        payload: Dict[str, Any] = {
            "model": runtime_model,
            "max_tokens": limit,
            "messages": anthropic_msgs,
        }
        if stream:
            payload["stream"] = True
        if system_prompt:
            payload["system"] = system_prompt
        if tools:
            anth_tools = _to_anthropic_tools(tools)
            if anth_tools:
                payload["tools"] = anth_tools
        if enable_thinking:
            budget = max(1024, min(limit - 256, 4096))
            if limit > 1280:
                payload["thinking"] = {"type": "enabled", "budget_tokens": budget}
        else:
            payload["temperature"] = temp
    elif protocol == "openai_responses":
        endpoint = _normalize_endpoint(base_url, "/responses", allow_local=allow_local)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        instructions, input_items = _to_openai_responses_input(messages)
        payload = {
            "model": runtime_model,
            "input": input_items,
            "max_output_tokens": limit,
        }
        if stream:
            payload["stream"] = True
        if instructions:
            payload["instructions"] = instructions
        if tools:
            resp_tools = _to_responses_tools(tools)
            if resp_tools:
                payload["tools"] = resp_tools
        if enable_thinking:
            payload["reasoning"] = {"effort": thinking_effort}
        else:
            payload["temperature"] = temp
    else:
        endpoint = _normalize_endpoint(base_url, "/chat/completions", allow_local=allow_local)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        lower_model = runtime_model.lower()
        uses_max_completion_tokens = lower_model.startswith(("o1", "o3", "o4", "gpt-5", "gpt-6"))
        payload = {
            "model": runtime_model,
            "messages": _to_openai_chat_messages(messages),
            "stream": bool(stream),
            ("max_completion_tokens" if uses_max_completion_tokens else "max_tokens"): limit,
        }
        if stream and include_stream_usage:
            payload["stream_options"] = {"include_usage": True}
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        is_o_series = lower_model.startswith(("o1", "o3", "o4")) or "reasoner" in lower_model
        if enable_thinking:
            if not is_o_series:
                payload["reasoning_effort"] = thinking_effort
        else:
            payload["temperature"] = temp

    return protocol, endpoint, headers, payload, runtime_model, api_key


def _close_response_quietly(resp: Any) -> None:
    try:
        resp.close()
    except Exception as exc:
        logger.debug("关闭流式 HTTP 响应连接失败: {}", redact(exc))


def _emit_delta(on_delta: Optional[Callable[[str, str], None]], kind: str, chunk: str) -> None:
    if not chunk or on_delta is None:
        return
    try:
        on_delta(kind, chunk)
    except Exception as exc:
        logger.debug("流式回调执行失败: {}", redact(exc))


def _parse_non_stream_json_response(
    protocol: str,
    data: Any,
    *,
    api_key: str = "",
) -> Tuple[str, str, Dict[str, Any], List[Dict[str, Any]]]:
    """Parse a JSON completion body across Anthropic, OpenAI Responses, and OpenAI Chat protocols."""
    if not isinstance(data, dict):
        raise ModelCallError("模型返回的响应不是有效 JSON 对象", retryable=False)
    tool_calls: List[Dict[str, Any]] = []
    if protocol == "anthropic":
        if data.get("error"):
            msg, err_code, retryable = _analyze_llm_error(None, data, "", api_key)
            raise ModelCallError(msg, retryable=retryable, error_code=err_code)
        text_parts: List[str] = []
        reasoning_parts: List[str] = []
        for idx, block in enumerate(data.get("content", [])):
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                text_parts.append(str(block.get("text") or ""))
            elif btype == "thinking":
                reasoning_parts.append(str(block.get("thinking") or ""))
            elif btype == "tool_use" and block.get("name"):
                tool_calls.append({
                    "id": str(block.get("id") or f"call_{idx + 1}"),
                    "name": str(block["name"]),
                    "arguments": _parse_tool_arguments(block.get("input")),
                })
        content = "".join(text_parts).strip()
        reasoning = "\n".join(reasoning_parts).strip()
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        return content, reasoning, usage, tool_calls

    if protocol == "openai_responses":
        if data.get("error"):
            msg, err_code, retryable = _analyze_llm_error(None, data, "", api_key)
            raise ModelCallError(msg, retryable=retryable, error_code=err_code)
        content = str(data.get("output_text") or "").strip()
        reasoning_parts = []
        if isinstance(data.get("output"), list):
            parts = []
            for idx, item in enumerate(data["output"]):
                if not isinstance(item, dict):
                    continue
                itype = item.get("type")
                if itype == "reasoning":
                    for s in item.get("summary") or []:
                        if isinstance(s, dict) and s.get("text"):
                            reasoning_parts.append(str(s["text"]))
                elif itype == "message":
                    parts.append(_join_text_parts(item.get("content")))
                elif itype == "function_call" and item.get("name"):
                    tool_calls.append({
                        "id": str(item.get("call_id") or item.get("id") or f"call_{idx + 1}"),
                        "name": str(item["name"]),
                        "arguments": _parse_tool_arguments(item.get("arguments")),
                    })
            if not content:
                content = "".join(parts).strip()
        reasoning = "\n".join(reasoning_parts).strip()
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
        return content, reasoning, usage, tool_calls

    if data.get("error"):
        msg, err_code, retryable = _analyze_llm_error(None, data, "", api_key)
        raise ModelCallError(msg, retryable=retryable, error_code=err_code)
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise ModelCallError("模型未返回有效 choices", retryable=True)
    message = choices[0].get("message") or {}
    content = _join_text_parts(message.get("content")).strip()
    reasoning = str(
        message.get("reasoning_content")
        or message.get("reasoning")
        or ""
    ).strip()
    for idx, tc in enumerate(message.get("tool_calls") or []):
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
        name = str(fn.get("name") or tc.get("name") or "").strip()
        if name:
            tool_calls.append({
                "id": str(tc.get("id") or f"call_{idx + 1}"),
                "name": name,
                "arguments": _parse_tool_arguments(fn.get("arguments")),
            })
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    return content, reasoning, usage, tool_calls


def _call_once_stream(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    timeout: int = 45,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    session: Optional[requests.Session] = None,
    on_delta: Optional[Callable[[str, str], None]] = None,
    on_stream_reset: Optional[Callable[[], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> ModelCallResult:
    protocol, endpoint, headers, payload, runtime_model, api_key = _build_protocol_request(
        platform,
        model,
        messages,
        temperature=temperature,
        max_tokens=max_tokens,
        tools=tools,
        stream=True,
        include_stream_usage=True,
    )
    started = time.monotonic()
    http = session if session is not None else get_llm_http_session()
    resp = http.post(endpoint, headers=headers, json=payload, timeout=timeout, stream=True, allow_redirects=False)
    _ensure_utf8_encoding(resp)

    # Some OpenAI-compatible relays reject `stream_options` with 400/422; retry once without it.
    if (
        protocol == "openai_chat"
        and not resp.ok
        and resp.status_code in (400, 422)
        and "stream_options" in payload
    ):
        err_preview = ""
        try:
            err_preview = (resp.text or "").lower()
        except Exception:
            err_preview = ""
        if "stream_options" in err_preview or "unknown" in err_preview or "unrecognized" in err_preview:
            _close_response_quietly(resp)
            payload.pop("stream_options", None)
            resp = http.post(endpoint, headers=headers, json=payload, timeout=timeout, stream=True, allow_redirects=False)
            _ensure_utf8_encoding(resp)

    if 300 <= resp.status_code < 400:
        _close_response_quietly(resp)
        raise ModelCallError("模型服务返回了重定向响应，已拒绝跟随", status_code=resp.status_code, retryable=False)

    if not resp.ok:
        try:
            raise _format_http_error(resp, api_key=api_key)
        finally:
            _close_response_quietly(resp)

    resp_headers = getattr(resp, "headers", None) or {}
    ctype = ""
    if hasattr(resp_headers, "get"):
        ctype = str(resp_headers.get("Content-Type") or resp_headers.get("content-type") or "").lower()

    if "text/event-stream" not in ctype:
        try:
            try:
                data = resp.json()
            except Exception as exc:
                raise ModelCallError("模型返回的非流式响应不是有效 JSON", retryable=False) from exc
            content, reasoning, usage, tool_calls = _parse_non_stream_json_response(
                protocol, data, api_key=api_key
            )
        finally:
            _close_response_quietly(resp)
        content, reasoning = _extract_think_tags(content, reasoning)
        if reasoning:
            _emit_delta(on_delta, "reasoning", reasoning)
        if content:
            _emit_delta(on_delta, "text", content)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        return ModelCallResult(
            content=content,
            reasoning=reasoning,
            model_id=str(model.get("id") or runtime_model),
            model_name=str(model.get("displayName") or runtime_model),
            platform_name=str(platform.get("displayName") or platform.get("name") or ""),
            duration_ms=elapsed_ms,
            usage=usage,
            tool_calls=tool_calls,
        )

    content_parts: List[str] = []
    reasoning_parts: List[str] = []
    usage: Dict[str, Any] = {}
    tool_acc: Dict[Any, Dict[str, Any]] = {}
    tool_order: List[Any] = []
    emitted_any = False
    current_event = ""

    def _ensure_tool_slot(key: Any, *, tc_id: str = "", name: str = "") -> Dict[str, Any]:
        slot = tool_acc.get(key)
        if slot is None:
            slot = {"id": tc_id or f"call_{len(tool_order) + 1}", "name": name, "arguments_parts": []}
            tool_acc[key] = slot
            tool_order.append(key)
        else:
            if tc_id:
                slot["id"] = tc_id
            if name:
                slot["name"] = name
        return slot

    try:
        # Read raw bytes and decode strictly as UTF-8 per WHATWG SSE spec;
        # `decode_unicode=True` uses `resp.encoding` (ISO-8859-1 when `charset` is omitted).
        for raw_line in resp.iter_lines(decode_unicode=False):
            if cancel_check is not None and cancel_check():
                raise ModelCallError("任务已取消", retryable=False)
            if raw_line is None:
                continue
            line = raw_line.decode("utf-8", errors="replace") if isinstance(raw_line, (bytes, bytearray)) else str(raw_line)
            line = line.lstrip("\ufeff").strip()
            if not line or line.startswith(":"):
                continue
            if line.startswith("event:"):
                current_event = line[6:].strip()
                continue
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str:
                continue
            if data_str == "[DONE]":
                break
            try:
                chunk = json.loads(data_str)
            except Exception:
                continue
            if not isinstance(chunk, dict):
                continue

            if chunk.get("error"):
                msg, err_code, retryable = _analyze_llm_error(None, chunk, "", api_key)
                raise ModelCallError(msg, retryable=retryable, error_code=err_code)

            if protocol == "anthropic":
                etype = str(chunk.get("type") or current_event or "")
                if etype == "message_start":
                    msg_usage = (chunk.get("message") or {}).get("usage")
                    if isinstance(msg_usage, dict):
                        usage.update(msg_usage)
                elif etype == "content_block_start":
                    idx = chunk.get("index", len(tool_order))
                    block = chunk.get("content_block") or {}
                    btype = block.get("type")
                    if btype == "tool_use":
                        _ensure_tool_slot(
                            idx,
                            tc_id=str(block.get("id") or f"call_{idx + 1}"),
                            name=str(block.get("name") or ""),
                        )
                        emitted_any = True
                    elif btype == "text" and block.get("text"):
                        t = str(block["text"])
                        content_parts.append(t)
                        _emit_delta(on_delta, "text", t)
                        emitted_any = True
                    elif btype == "thinking" and block.get("thinking"):
                        th = str(block["thinking"])
                        reasoning_parts.append(th)
                        _emit_delta(on_delta, "reasoning", th)
                        emitted_any = True
                elif etype == "content_block_delta":
                    idx = chunk.get("index", 0)
                    delta = chunk.get("delta") or {}
                    dtype = delta.get("type")
                    if dtype == "text_delta":
                        t = str(delta.get("text") or "")
                        if t:
                            content_parts.append(t)
                            _emit_delta(on_delta, "text", t)
                            emitted_any = True
                    elif dtype == "thinking_delta":
                        th = str(delta.get("thinking") or "")
                        if th:
                            reasoning_parts.append(th)
                            _emit_delta(on_delta, "reasoning", th)
                            emitted_any = True
                    elif dtype == "input_json_delta":
                        pj = str(delta.get("partial_json") or "")
                        if pj:
                            slot = _ensure_tool_slot(idx)
                            slot["arguments_parts"].append(pj)
                            emitted_any = True
                elif etype == "message_delta":
                    delta_usage = chunk.get("usage")
                    if isinstance(delta_usage, dict):
                        usage.update(delta_usage)

            elif protocol == "openai_responses":
                etype = str(chunk.get("type") or current_event or "")
                if etype == "response.output_text.delta":
                    t = str(chunk.get("delta") or "")
                    if t:
                        content_parts.append(t)
                        _emit_delta(on_delta, "text", t)
                        emitted_any = True
                elif etype in ("response.reasoning_summary_text.delta", "response.reasoning_text.delta"):
                    th = str(chunk.get("delta") or "")
                    if th:
                        reasoning_parts.append(th)
                        _emit_delta(on_delta, "reasoning", th)
                        emitted_any = True
                elif etype == "response.output_item.added":
                    item = chunk.get("item") or {}
                    if item.get("type") == "function_call":
                        key = item.get("id") or chunk.get("item_id") or chunk.get("output_index", len(tool_order))
                        _ensure_tool_slot(
                            key,
                            tc_id=str(item.get("call_id") or item.get("id") or f"call_{len(tool_order) + 1}"),
                            name=str(item.get("name") or ""),
                        )
                        emitted_any = True
                elif etype == "response.function_call_arguments.delta":
                    key = chunk.get("item_id") if chunk.get("item_id") in tool_acc else chunk.get("output_index", 0)
                    slot = _ensure_tool_slot(key)
                    d_args = str(chunk.get("delta") or "")
                    if d_args:
                        slot["arguments_parts"].append(d_args)
                        emitted_any = True
                elif etype == "response.function_call_arguments.done":
                    key = chunk.get("item_id") if chunk.get("item_id") in tool_acc else chunk.get("output_index", 0)
                    slot = _ensure_tool_slot(key)
                    if not slot["arguments_parts"] and chunk.get("arguments"):
                        slot["arguments_parts"].append(str(chunk["arguments"]))
                        emitted_any = True
                elif etype == "response.completed":
                    resp_obj = chunk.get("response") or {}
                    if isinstance(resp_obj.get("usage"), dict):
                        usage.update(resp_obj["usage"])
                    if not content_parts and resp_obj.get("output_text"):
                        t = str(resp_obj["output_text"])
                        content_parts.append(t)
                        _emit_delta(on_delta, "text", t)
                        emitted_any = True

            else:
                if isinstance(chunk.get("usage"), dict) and chunk["usage"]:
                    usage.update(chunk["usage"])
                choices = chunk.get("choices") or []
                if not choices or not isinstance(choices[0], dict):
                    continue
                delta = choices[0].get("delta") or {}
                if not isinstance(delta, dict):
                    continue
                r_chunk = delta.get("reasoning_content") or delta.get("reasoning") or ""
                if isinstance(r_chunk, str) and r_chunk:
                    reasoning_parts.append(r_chunk)
                    _emit_delta(on_delta, "reasoning", r_chunk)
                    emitted_any = True
                c_chunk = _join_text_parts(delta.get("content"))
                if c_chunk:
                    content_parts.append(c_chunk)
                    _emit_delta(on_delta, "text", c_chunk)
                    emitted_any = True
                for tc in delta.get("tool_calls") or []:
                    if not isinstance(tc, dict):
                        continue
                    idx = tc.get("index", len(tool_order))
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    slot = _ensure_tool_slot(
                        idx,
                        tc_id=str(tc.get("id") or ""),
                        name=str(fn.get("name") or ""),
                    )
                    if fn.get("arguments"):
                        slot["arguments_parts"].append(str(fn["arguments"]))
                    emitted_any = True
    except ModelCallError:
        raise
    except Exception as exc:
        if cancel_check is not None and cancel_check():
            raise ModelCallError("任务已取消", retryable=False) from exc
        if not emitted_any:
            logger.debug("流式解析失败且尚未产出有效内容，自动回退非流式调用: {}", redact(exc))
            return _call_once(
                platform,
                model,
                messages,
                timeout=timeout,
                temperature=temperature,
                max_tokens=max_tokens,
                tools=tools,
                session=session,
            )
        can_retry = on_stream_reset is not None
        raise ModelCallError(
            f"流式响应读取中断: {redact(exc)}",
            retryable=can_retry,
            error_code="stream_interrupted",
        ) from exc
    finally:
        _close_response_quietly(resp)

    if not emitted_any:
        return _call_once(
            platform,
            model,
            messages,
            timeout=timeout,
            temperature=temperature,
            max_tokens=max_tokens,
            tools=tools,
            session=session,
        )

    tool_calls: List[Dict[str, Any]] = []
    for key in tool_order:
        slot = tool_acc[key]
        name = str(slot.get("name") or "").strip()
        if not name:
            continue
        raw_args = "".join(slot.get("arguments_parts") or [])
        tool_calls.append({
            "id": str(slot.get("id") or f"call_{len(tool_calls) + 1}"),
            "name": name,
            "arguments": _parse_tool_arguments(raw_args),
        })

    content = "".join(content_parts).strip()
    reasoning = "".join(reasoning_parts).strip()
    content, reasoning = _extract_think_tags(content, reasoning)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    return ModelCallResult(
        content=content,
        reasoning=reasoning,
        model_id=str(model.get("id") or runtime_model),
        model_name=str(model.get("displayName") or runtime_model),
        platform_name=str(platform.get("displayName") or platform.get("name") or ""),
        duration_ms=elapsed_ms,
        usage=usage,
        tool_calls=tool_calls,
    )


def _call_once(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    timeout: int = 45,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    session: Optional[requests.Session] = None,
) -> ModelCallResult:
    protocol = _resolve_protocol(platform, model)
    runtime_model = str(model.get("modelId") or model.get("id") or "").strip()
    if not runtime_model:
        raise ModelCallError("模型 ID 为空", retryable=False)
    api_key = str(platform.get("apiKey") or "").strip()
    base_url = str(platform.get("baseUrl") or "").strip()
    if not base_url:
        raise ModelCallError(f"平台 {platform.get('displayName', '')} 未配置接口地址", retryable=False)

    temp = model.get("temperature", 0.2) if temperature is None else temperature
    limit = int(model.get("maxTokens", 4096) if max_tokens is None else max_tokens)
    enable_thinking = bool(model.get("enableThinking", False))
    thinking_effort = str(model.get("thinkingEffort") or "medium").strip().lower()

    headers: Dict[str, str] = {"Content-Type": "application/json"}
    if isinstance(platform.get("customHeaders"), dict):
        for k, v in platform["customHeaders"].items():
            if k and v is not None:
                headers[str(k)] = str(v)

    started = time.monotonic()
    http = session if session is not None else get_llm_http_session()
    tool_calls: List[Dict[str, Any]] = []
    allow_local = is_local_platform(platform)

    if protocol == "anthropic":
        endpoint = _normalize_endpoint(base_url, "/messages", allow_local=allow_local)
        if api_key:
            headers["x-api-key"] = api_key
        headers.setdefault("anthropic-version", "2023-06-01")
        system_prompt, anthropic_msgs = _to_anthropic_payload(messages)
        payload: Dict[str, Any] = {
            "model": runtime_model,
            "max_tokens": limit,
            "messages": anthropic_msgs,
        }
        if system_prompt:
            payload["system"] = system_prompt
        if tools:
            anth_tools = _to_anthropic_tools(tools)
            if anth_tools:
                payload["tools"] = anth_tools
        if enable_thinking:
            budget = max(1024, min(limit - 256, 4096))
            if limit > 1280:
                payload["thinking"] = {"type": "enabled", "budget_tokens": budget}
        else:
            payload["temperature"] = temp
        resp = http.post(endpoint, headers=headers, json=payload, timeout=timeout, allow_redirects=False)
        _ensure_utf8_encoding(resp)
        if 300 <= resp.status_code < 400:
            raise ModelCallError("模型服务返回了重定向响应，已拒绝跟随", status_code=resp.status_code, retryable=False)
        if not resp.ok:
            raise _format_http_error(resp, api_key=api_key)
        data = resp.json()
        text_parts: List[str] = []
        reasoning_parts: List[str] = []
        for idx, block in enumerate(data.get("content", [])):
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                text_parts.append(str(block.get("text") or ""))
            elif btype == "thinking":
                reasoning_parts.append(str(block.get("thinking") or ""))
            elif btype == "tool_use" and block.get("name"):
                tool_calls.append({
                    "id": str(block.get("id") or f"call_{idx + 1}"),
                    "name": str(block["name"]),
                    "arguments": _parse_tool_arguments(block.get("input")),
                })
        content = "".join(text_parts).strip()
        reasoning = "\n".join(reasoning_parts).strip()
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}

    elif protocol == "openai_responses":
        endpoint = _normalize_endpoint(base_url, "/responses", allow_local=allow_local)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        instructions, input_items = _to_openai_responses_input(messages)
        payload = {
            "model": runtime_model,
            "input": input_items,
            "max_output_tokens": limit,
        }
        if instructions:
            payload["instructions"] = instructions
        if tools:
            resp_tools = _to_responses_tools(tools)
            if resp_tools:
                payload["tools"] = resp_tools
        if enable_thinking:
            payload["reasoning"] = {"effort": thinking_effort}
        else:
            payload["temperature"] = temp
        resp = http.post(endpoint, headers=headers, json=payload, timeout=timeout, allow_redirects=False)
        _ensure_utf8_encoding(resp)
        if 300 <= resp.status_code < 400:
            raise ModelCallError("模型服务返回了重定向响应，已拒绝跟随", status_code=resp.status_code, retryable=False)
        if not resp.ok:
            raise _format_http_error(resp, api_key=api_key)
        data = resp.json()
        if data.get("error"):
            msg, err_code, retryable = _analyze_llm_error(None, data, "", api_key)
            raise ModelCallError(msg, retryable=retryable, error_code=err_code)
        content = str(data.get("output_text") or "").strip()
        reasoning_parts = []
        if isinstance(data.get("output"), list):
            parts = []
            for idx, item in enumerate(data["output"]):
                if not isinstance(item, dict):
                    continue
                itype = item.get("type")
                if itype == "reasoning":
                    for s in item.get("summary") or []:
                        if isinstance(s, dict) and s.get("text"):
                            reasoning_parts.append(str(s["text"]))
                elif itype == "message":
                    parts.append(_join_text_parts(item.get("content")))
                elif itype == "function_call" and item.get("name"):
                    tool_calls.append({
                        "id": str(item.get("call_id") or item.get("id") or f"call_{idx + 1}"),
                        "name": str(item["name"]),
                        "arguments": _parse_tool_arguments(item.get("arguments")),
                    })
            if not content:
                content = "".join(parts).strip()
        reasoning = "\n".join(reasoning_parts).strip()
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}

    else:
        endpoint = _normalize_endpoint(base_url, "/chat/completions", allow_local=allow_local)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        lower_model = runtime_model.lower()
        uses_max_completion_tokens = lower_model.startswith(("o1", "o3", "o4", "gpt-5", "gpt-6"))
        payload = {
            "model": runtime_model,
            "messages": _to_openai_chat_messages(messages),
            "stream": False,
            ("max_completion_tokens" if uses_max_completion_tokens else "max_tokens"): limit,
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        is_o_series = lower_model.startswith(("o1", "o3", "o4")) or "reasoner" in lower_model
        if enable_thinking:
            if not is_o_series:
                payload["reasoning_effort"] = thinking_effort
        else:
            payload["temperature"] = temp
        resp = http.post(endpoint, headers=headers, json=payload, timeout=timeout, allow_redirects=False)
        _ensure_utf8_encoding(resp)
        if 300 <= resp.status_code < 400:
            raise ModelCallError("模型服务返回了重定向响应，已拒绝跟随", status_code=resp.status_code, retryable=False)
        if not resp.ok:
            raise _format_http_error(resp, api_key=api_key)
        data = resp.json()
        if data.get("error"):
            msg, err_code, retryable = _analyze_llm_error(None, data, "", api_key)
            raise ModelCallError(msg, retryable=retryable, error_code=err_code)
        choices = data.get("choices") or []
        if not choices or not isinstance(choices[0], dict):
            raise ModelCallError("模型未返回有效 choices", retryable=True)
        message = choices[0].get("message") or {}
        content = _join_text_parts(message.get("content")).strip()
        reasoning = str(
            message.get("reasoning_content")
            or message.get("reasoning")
            or ""
        ).strip()
        for idx, tc in enumerate(message.get("tool_calls") or []):
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
            name = str(fn.get("name") or tc.get("name") or "").strip()
            if name:
                tool_calls.append({
                    "id": str(tc.get("id") or f"call_{idx + 1}"),
                    "name": name,
                    "arguments": _parse_tool_arguments(fn.get("arguments")),
                })
        usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}

    content, reasoning = _extract_think_tags(content, reasoning)
    elapsed_ms = int((time.monotonic() - started) * 1000)
    return ModelCallResult(
        content=content,
        reasoning=reasoning,
        model_id=str(model.get("id") or runtime_model),
        model_name=str(model.get("displayName") or runtime_model),
        platform_name=str(platform.get("displayName") or platform.get("name") or ""),
        duration_ms=elapsed_ms,
        usage=usage,
        tool_calls=tool_calls,
    )


def _cancellable_sleep(
    seconds: float,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> None:
    remaining = max(0.0, float(seconds))
    if cancel_check is None:
        if remaining > 0:
            time.sleep(remaining)
        return
    if cancel_check():
        raise ModelCallError("任务已取消", retryable=False)
    deadline = time.monotonic() + remaining
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            break
        time.sleep(min(0.05, left))
        if cancel_check():
            raise ModelCallError("任务已取消", retryable=False)


def call_model(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    timeout: int = 45,
    retry_count: int = 2,
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    session: Optional[requests.Session] = None,
    rate_limiter: Optional[ProviderRateLimiter] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    on_delta: Optional[Callable[[str, str], None]] = None,
    on_stream_reset: Optional[Callable[[], None]] = None,
) -> ModelCallResult:
    limiter = rate_limiter if rate_limiter is not None else default_rate_limiters.get_for_platform(platform)
    configured_retries = max(0, int(retry_count))
    max_general_attempts = configured_retries + 1
    max_rate_limit_retries = MAX_RATE_LIMIT_RETRIES if configured_retries > 0 else 0
    general_attempt = 0
    rate_limit_attempt = 0

    def _safe_stream_reset() -> None:
        if on_stream_reset is not None:
            try:
                on_stream_reset()
            except Exception as reset_exc:
                logger.debug("流式重置回调执行失败: {}", redact(reset_exc))

    while True:
        if cancel_check is not None and cancel_check():
            raise ModelCallError("任务已取消", retryable=False)
        try:
            limiter.wait_before_request(cancel_check=cancel_check)
            with limiter.acquire_slot(cancel_check=cancel_check):
                if on_delta is not None:
                    res = _call_once_stream(
                        platform,
                        model,
                        messages,
                        timeout=timeout,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        tools=tools,
                        session=session,
                        on_delta=on_delta,
                        on_stream_reset=on_stream_reset,
                        cancel_check=cancel_check,
                    )
                else:
                    res = _call_once(
                        platform,
                        model,
                        messages,
                        timeout=timeout,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        tools=tools,
                        session=session,
                    )
                limiter.record_success()
                return res
        except InterruptedError as exc:
            raise ModelCallError("任务已取消", retryable=False) from exc
        except ModelCallError as exc:
            if cancel_check is not None and cancel_check():
                raise ModelCallError("任务已取消", retryable=False) from exc
            if exc.status_code == 429 and exc.retryable:
                delay = limiter.record_rate_limit(exc.retry_after, attempt=rate_limit_attempt)
                if rate_limit_attempt >= max_rate_limit_retries:
                    raise
                rate_limit_attempt += 1
                logger.warning(
                    "AI 模型触发限流 429，将在 {:.2f}s 后重试 ({}/{}) {}",
                    delay,
                    rate_limit_attempt,
                    max_rate_limit_retries,
                    model.get("displayName"),
                )
                continue
            general_attempt += 1
            if not exc.retryable or general_attempt >= max_general_attempts:
                raise
            if exc.error_code == "stream_interrupted":
                _safe_stream_reset()
            logger.warning(
                "AI 模型重试 ({}/{}) {}: {}",
                general_attempt,
                max_general_attempts,
                model.get("displayName"),
                redact(exc),
            )
            _cancellable_sleep(min(2.0, 0.4 * general_attempt), cancel_check)
        except requests.Timeout as exc:
            general_attempt += 1
            err = ModelCallError(f"请求超时（{timeout}秒）", retryable=True)
            if general_attempt >= max_general_attempts:
                raise err from exc
            _cancellable_sleep(min(2.0, 0.4 * general_attempt), cancel_check)
        except requests.RequestException as exc:
            general_attempt += 1
            err = ModelCallError(f"网络请求失败: {redact(exc)}", retryable=True)
            if general_attempt >= max_general_attempts:
                raise err from exc
            _cancellable_sleep(min(2.0, 0.4 * general_attempt), cancel_check)


def validate_ollama_base_url(base_url: str) -> str:
    """Validate Ollama service base URL against SSRF and malformed URL risks."""
    if not isinstance(base_url, str):
        raise ValueError("Ollama 服务地址无效")
    raw = base_url.strip()
    if not raw or len(raw) > 2048 or _UNSAFE_URL_RE.search(raw):
        raise ValueError("Ollama 服务地址格式无效")
    try:
        parts = urlsplit(raw)
        _ = parts.port
    except ValueError:
        raise ValueError("Ollama 服务地址端口无效") from None
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError("Ollama 服务地址仅支持 http 或 https 协议")
    if parts.username is not None or parts.password is not None:
        raise ValueError("Ollama 服务地址不允许包含认证凭据")
    if parts.query or parts.fragment:
        raise ValueError("Ollama 服务地址不允许包含查询参数或锚点")
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError("Ollama 服务地址缺少主机名")
    if host in _CLOUD_METADATA_HOSTS or host.endswith(".metadata.google.internal"):
        raise ValueError("拒绝访问不受信任的网络地址")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if _OBFUSCATED_IPV4_RE.fullmatch(host):
            raise ValueError("拒绝访问不受信任的网络地址") from None
    else:
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip in _CLOUD_METADATA_IPS or ip.is_unspecified or ip.is_link_local or ip.is_multicast:
            raise ValueError("拒绝访问不受信任的网络地址")
    path = (parts.path or "").rstrip("/")
    if ".." in path.split("/"):
        raise ValueError("Ollama 服务路径无效")
    if path and not (
        path in ("/v1", "/api", "/api/tags")
        or path.startswith("/api/")
    ):
        raise ValueError("Ollama 服务路径不受支持，请使用根地址或 /v1、/api 路径")
    return urlunsplit((scheme, parts.netloc, path, "", ""))


def ollama_tags_url(base_url: str) -> str:
    """Resolve the Ollama `/api/tags` endpoint from a validated base URL."""
    canonical = validate_ollama_base_url(base_url)
    parts = urlsplit(canonical)
    return urlunsplit((parts.scheme, parts.netloc, "/api/tags", "", ""))


def list_ollama_models(
    base_url: str,
    *,
    timeout: int = 5,
    session: Optional[requests.Session] = None,
) -> List[Dict[str, Any]]:
    """Fetch installed models from a local/self-hosted Ollama `/api/tags` endpoint."""
    endpoint = ollama_tags_url(base_url)
    http = session if session is not None else get_llm_http_session()
    try:
        resp = http.get(endpoint, timeout=timeout, allow_redirects=False)
        _ensure_utf8_encoding(resp)
    except requests.Timeout as exc:
        raise ModelCallError(f"连接 Ollama 超时（{timeout}秒），请确认 Ollama 服务已启动", retryable=False) from exc
    except requests.RequestException as exc:
        raise ModelCallError(f"无法连接 Ollama 服务: {redact(exc)}", retryable=False) from exc

    if 300 <= resp.status_code < 400:
        raise ModelCallError("Ollama 服务返回了重定向响应，已拒绝跟随", status_code=resp.status_code, retryable=False)
    if not resp.ok:
        raise _format_http_error(resp)

    try:
        payload = resp.json()
    except Exception as exc:
        raise ModelCallError("Ollama 返回的响应不是有效 JSON", retryable=False) from exc

    raw_models = payload.get("models") if isinstance(payload, dict) else None
    if not isinstance(raw_models, list):
        raise ModelCallError("Ollama /api/tags 响应缺少 models 字段", retryable=False)

    models: List[Dict[str, Any]] = []
    seen = set()
    for item in raw_models:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("model") or item.get("name") or "").strip()
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        details = item.get("details") if isinstance(item.get("details"), dict) else {}
        param_size = str(details.get("parameter_size") or "").strip()
        display_name = f"{model_id} ({param_size})" if param_size else model_id
        lower_id = model_id.lower()
        has_vision = any(
            tok in lower_id
            for tok in ("vl", "vision", "llava", "minicpm-v", "moondream", "bakllava", "qwen3.5", "qwen4", "gemma3", "gemma4")
        )
        enable_thinking = any(tok in lower_id for tok in ("deepseek-r1", "deepseek-v4", "qwq", "r1:", "thinking"))
        models.append(
            {
                "modelId": model_id,
                "displayName": display_name,
                "hasVision": has_vision,
                "enableThinking": enable_thinking,
                "size": item.get("size"),
                "modifiedAt": str(item.get("modified_at") or ""),
                "details": details,
            }
        )
    return models


def effective_answer_text(res: ModelCallResult) -> str:
    """返回模型可解析文本：优先正文 content，正文为空时回退 reasoning。"""
    content = (res.content or "").strip()
    if content:
        return content
    return (res.reasoning or "").strip()


def test_model_connection(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    *,
    timeout: int = 20,
    session: Optional[requests.Session] = None,
) -> Dict[str, Any]:
    started = time.monotonic()
    try:
        res = call_model(
            platform,
            model,
            [{"role": "user", "content": "请回复 OK"}],
            timeout=timeout,
            retry_count=0,
            max_tokens=256,
            session=session,
        )
        reply_text = effective_answer_text(res)
        if not reply_text and not res.tool_calls:
            return {
                "ok": False,
                "latencyMs": res.duration_ms,
                "error": "模型返回空响应（正文与思考内容均为空）",
                "modelName": res.model_name,
                "platformName": res.platform_name,
            }
        return {
            "ok": True,
            "latencyMs": res.duration_ms,
            "reply": reply_text[:120],
            "modelName": res.model_name,
            "platformName": res.platform_name,
        }
    except Exception as exc:
        elapsed = int((time.monotonic() - started) * 1000)
        return {
            "ok": False,
            "latencyMs": elapsed,
            "error": redact(exc),
            "modelName": str(model.get("displayName") or model.get("modelId") or ""),
            "platformName": str(platform.get("displayName") or platform.get("name") or ""),
        }
