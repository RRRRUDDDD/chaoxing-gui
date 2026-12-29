"""Local / LAN LLM service discovery and chat-model filtering.

Probes common OpenAI-compatible and Ollama local LLM ports concurrently with
strict SSRF boundaries, forced system-proxy bypass, and short timeouts.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import ipaddress
import re
import time
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import urlsplit

import requests

from api.logger import logger
from api.privacy import redact

DEFAULT_LOCAL_HOST = "127.0.0.1"
DEFAULT_LOCAL_PORTS: Tuple[int, ...] = (11434, 1234, 8000, 8080, 5001)
DEFAULT_SCAN_TIMEOUT: float = 1.5
MAX_SCAN_PORTS = 16

_UNSAFE_HOST_RE = re.compile(r"[\x00-\x20\x7f\\]")
_SUBNET_OR_MULTI_HOST_RE = re.compile(r"[*,;]")
_IPV4_RANGE_RE = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}-\d{1,3}$")
_HOST_PORT_RE = re.compile(r"^([^:/]+):(\d+)$")
_OBFUSCATED_IPV4_RE = re.compile(
    r"^(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|[0-9]+)){0,3}$",
    re.I,
)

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

_ALLOWED_IPV4_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)
_ALLOWED_IPV6_NETWORKS = (
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
)

_PORT_SERVICE_HINTS: Dict[int, Tuple[str, str]] = {
    11434: ("ollama", "Ollama"),
    1234: ("lmstudio", "LM Studio"),
    8000: ("vllm", "vLLM / llama.cpp"),
    8080: ("llamacpp", "llama.cpp"),
    5001: ("openai_compatible", "Kobold / OpenAI-Compatible"),
}

# Filters out non-chat models (embedding, rerank, speech/audio, image/video gen, moderation).
NON_CHAT_MODEL_RE = re.compile(
    r"(?:"
    # Embeddings & retrieval / rerankers
    r"embed(?:ding)?s?|"
    r"rerank(?:er)?|"
    r"(?:^|[^a-z0-9])(?:bge|gte|e5)[-_](?:small|base|large|m3|multilingual|reranker)|"
    r"(?:^|[^a-z0-9])bge-m3(?:$|[^a-z0-9])|"
    # Speech / TTS / STT / ASR
    r"(?:^|[^a-z0-9])(?:tts|asr|stt)(?:$|[^a-z0-9])|"
    r"whisper|kokoro|cosyvoice|sensevoice|funasr|paraformer|fish-speech|text-to-speech|speech-to-text|"
    # Image generation & diffusion
    r"(?:^|[^a-z0-9])flux(?:$|[^a-z0-9])|"
    r"dall-?e|stable-?diffusion|sdxl|"
    r"(?:^|[^a-z0-9])sd-(?:v?\d|xl|turbo|base|refiner|inpaint)|"
    r"midjourney|imagen|kolors|kandinsky|controlnet|inpaint|real-?esrgan|"
    # Video generation
    r"(?:^|[^a-z0-9])(?:video|sora|kling|cogvideo\w*|runway|veo)(?:$|[^a-z0-9])|"
    r"wan2\.?\d*-?(?:t2v|i2v)|"
    # Moderation / safety classifiers
    r"moderation|llama-?guard|shieldgemma"
    r")",
    re.IGNORECASE,
)

_VISION_TOKENS = (
    "vl",
    "vision",
    "llava",
    "minicpm-v",
    "moondream",
    "bakllava",
    "qwen3.5",
    "qwen4",
    "gemma3",
    "gemma4",
    "pixtral",
    "internvl",
)
_THINKING_TOKENS = (
    "deepseek-r1",
    "deepseek-v4",
    "qwq",
    "r1:",
    "thinking",
    "reasoner",
)


def is_chat_model(model_id: str) -> bool:
    """Return True if the model ID appears to be a chat/text LLM rather than embedding/media/moderation."""
    cleaned = str(model_id or "").strip()
    if not cleaned:
        return False
    return NON_CHAT_MODEL_RE.search(cleaned) is None


def filter_chat_models(models: Sequence[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], int]:
    """Filter a list of model metadata dicts to chat models only; returns (kept, filtered_out_count)."""
    kept: List[Dict[str, Any]] = []
    filtered_out = 0
    seen = set()
    for item in models:
        if not isinstance(item, dict):
            continue
        mid = str(item.get("id") or item.get("modelId") or "").strip()
        if not mid or mid in seen:
            continue
        seen.add(mid)
        if not is_chat_model(mid):
            filtered_out += 1
            continue
        kept.append(item)
    return kept, filtered_out


def _is_allowed_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip in _CLOUD_METADATA_IPS or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
        return False
    if isinstance(ip, ipaddress.IPv4Address):
        return any(ip in net for net in _ALLOWED_IPV4_NETWORKS)
    return any(ip in net for net in _ALLOWED_IPV6_NETWORKS)


def validate_scan_host(raw_host: Optional[str]) -> Tuple[str, str, Optional[int]]:
    """Validate and normalize a local/LAN scan target host or single HTTP(S) endpoint.

    Default (None / empty) strictly targets loopback 127.0.0.1.
    Explicitly provided hosts must be localhost or a single loopback / RFC1918 / IPv6 ULA IP.
    Rejects non-HTTP(S) schemes, cloud metadata endpoints, public IPs/domains, and subnet ranges.
    """
    if raw_host is None:
        return "http", DEFAULT_LOCAL_HOST, None
    if not isinstance(raw_host, str):
        raise ValueError("host 参数必须为字符串")

    raw = raw_host.strip()
    if not raw:
        return "http", DEFAULT_LOCAL_HOST, None
    if len(raw) > 256 or _UNSAFE_HOST_RE.search(raw):
        raise ValueError("主机地址格式无效")
    if _SUBNET_OR_MULTI_HOST_RE.search(raw) or _IPV4_RANGE_RE.match(raw):
        raise ValueError("不允许网段或批量扫描，请输入单个本地或局域网主机地址")

    scheme = "http"
    explicit_port: Optional[int] = None
    hostname = ""

    if "://" in raw:
        try:
            parts = urlsplit(raw)
            explicit_port = parts.port
        except ValueError:
            raise ValueError("主机地址端口无效") from None
        scheme = (parts.scheme or "").lower()
        if scheme not in ("http", "https"):
            raise ValueError("仅支持 http 或 https 协议")
        if parts.username is not None or parts.password is not None:
            raise ValueError("主机地址不允许包含认证凭据")
        if parts.query or parts.fragment:
            raise ValueError("主机地址不允许包含查询参数或锚点")
        path = (parts.path or "").rstrip("/")
        if ".." in path.split("/"):
            raise ValueError("主机地址路径无效")
        if path and path not in ("/v1", "/api", "/api/tags", "/v1/models"):
            raise ValueError("不支持的主机路径，请输入主机地址或 /v1 根地址")
        hostname = (parts.hostname or "").strip().lower().rstrip(".")
    else:
        if "/" in raw:
            raise ValueError("不允许 CIDR 网段或包含路径的主机名，请仅输入单个主机地址或 http(s):// 地址")
        # Check bare IPv6 literal first (e.g. "::1", "fd00::1")
        bare_ip: Optional[ipaddress.IPv4Address | ipaddress.IPv6Address] = None
        try:
            bare_ip = ipaddress.ip_address(raw)
        except ValueError:
            bare_ip = None

        if bare_ip is not None:
            hostname = str(bare_ip).lower()
        elif raw.startswith("["):
            try:
                parts = urlsplit(f"http://{raw}")
                explicit_port = parts.port
            except ValueError:
                raise ValueError("IPv6 主机或端口格式无效") from None
            hostname = (parts.hostname or "").strip().lower().rstrip(".")
        elif ":" in raw:
            match = _HOST_PORT_RE.match(raw)
            if not match:
                raise ValueError("仅支持单个本地/局域网主机或 http(s):// 地址")
            hostname = match.group(1).strip().lower().rstrip(".")
            explicit_port = int(match.group(2))
        else:
            hostname = raw.lower().rstrip(".")

    if explicit_port is not None and not (1 <= explicit_port <= 65535):
        raise ValueError("端口号必须在 1 到 65535 之间")
    if not hostname:
        raise ValueError("主机地址不能为空")
    if hostname in _CLOUD_METADATA_HOSTS or hostname.endswith(".metadata.google.internal"):
        raise ValueError("拒绝访问云元数据地址")

    try:
        ip = ipaddress.ip_address(hostname)
    except ValueError:
        if _OBFUSCATED_IPV4_RE.fullmatch(hostname):
            raise ValueError("不支持的数字或进制主机名") from None
        if hostname != "localhost":
            raise ValueError("仅允许扫描本机 (127.0.0.1 / localhost) 或显式指定的私网局域网 IP")
        return scheme, "localhost", explicit_port

    if not _is_allowed_ip(ip):
        raise ValueError("仅允许扫描本机回环或局域网私有 IP 地址，已拒绝公网或受限地址")
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return scheme, str(ip.ipv4_mapped), explicit_port
    return scheme, str(ip), explicit_port


def validate_scan_ports(
    ports: Optional[Iterable[Any]] = None,
    *,
    explicit_port: Optional[int] = None,
) -> List[int]:
    """Validate optional custom port list for local scanning."""
    if ports is None:
        if explicit_port is not None:
            return [explicit_port]
        return list(DEFAULT_LOCAL_PORTS)
    if isinstance(ports, (str, bytes, dict)) or not isinstance(ports, Iterable):
        raise ValueError("ports 参数必须为端口号数组")

    validated: List[int] = []
    seen = set()
    for raw_port in ports:
        if isinstance(raw_port, bool):
            raise ValueError("ports 中包含无效端口号")
        try:
            port = int(raw_port)
        except (TypeError, ValueError):
            raise ValueError("ports 中包含无效端口号") from None
        if not (1 <= port <= 65535):
            raise ValueError("端口号必须在 1 到 65535 之间")
        if port not in seen:
            seen.add(port)
            validated.append(port)
        if len(validated) > MAX_SCAN_PORTS:
            raise ValueError(f"单次最多允许扫描 {MAX_SCAN_PORTS} 个端口")
    if not validated:
        raise ValueError("ports 不能为空")
    return validated


def create_direct_session() -> requests.Session:
    """Create a requests.Session that strictly bypasses all environment/system proxies."""
    session = requests.Session()
    session.trust_env = False
    session.proxies = {"http": None, "https": None}
    return session


def _format_host_for_url(host: str) -> str:
    return f"[{host}]" if ":" in host else host


def _infer_model_capabilities(model_id: str) -> Tuple[bool, bool]:
    lower = model_id.lower()
    has_vision = any(tok in lower for tok in _VISION_TOKENS)
    enable_thinking = any(tok in lower for tok in _THINKING_TOKENS)
    return has_vision, enable_thinking


def _detect_openai_service_type(
    port: int,
    headers: Any,
    raw_items: Sequence[Dict[str, Any]],
) -> Tuple[str, str]:
    server_hdr = ""
    if hasattr(headers, "get"):
        server_hdr = " ".join(
            str(headers.get(k) or "")
            for k in ("Server", "server", "X-Powered-By", "x-powered-by")
        ).lower()
    owners = " ".join(str(item.get("owned_by") or "").lower() for item in raw_items if isinstance(item, dict))

    if "ollama" in server_hdr or "library" in owners or port == 11434:
        return "ollama", "Ollama"
    if "lm studio" in server_hdr or "lmstudio" in server_hdr or "organization_owner" in owners or port == 1234:
        return "lmstudio", "LM Studio"
    if "vllm" in server_hdr or "vllm" in owners:
        return "vllm", "vLLM"
    if "llama.cpp" in server_hdr or "llamacpp" in server_hdr or "llama-server" in server_hdr or "llamacpp" in owners:
        return "llamacpp", "llama.cpp"
    if port in _PORT_SERVICE_HINTS:
        return _PORT_SERVICE_HINTS[port]
    return "openai_compatible", "OpenAI-Compatible"


def _parse_ollama_tags(payload: Any) -> Optional[List[Dict[str, Any]]]:
    if not isinstance(payload, dict):
        return None
    raw_models = payload.get("models")
    if not isinstance(raw_models, list):
        return None
    parsed: List[Dict[str, Any]] = []
    for item in raw_models:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("model") or item.get("name") or "").strip()
        if not model_id:
            continue
        details = item.get("details") if isinstance(item.get("details"), dict) else {}
        param_size = str(details.get("parameter_size") or "").strip()
        display_name = f"{model_id} ({param_size})" if param_size else model_id
        has_vision, enable_thinking = _infer_model_capabilities(model_id)
        parsed.append(
            {
                "id": model_id,
                "display_name": display_name,
                "has_vision": has_vision,
                "enable_thinking": enable_thinking,
            }
        )
    return parsed


def _parse_openai_models(payload: Any) -> Optional[Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]]:
    if not isinstance(payload, dict):
        return None
    raw_items = payload.get("data")
    if not isinstance(raw_items, list):
        return None
    parsed: List[Dict[str, Any]] = []
    valid_raw: List[Dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("id") or "").strip()
        if not model_id:
            continue
        valid_raw.append(item)
        has_vision, enable_thinking = _infer_model_capabilities(model_id)
        parsed.append(
            {
                "id": model_id,
                "display_name": model_id,
                "has_vision": has_vision,
                "enable_thinking": enable_thinking,
            }
        )
    return parsed, valid_raw


def _probe_single_port(
    scheme: str,
    host: str,
    port: int,
    *,
    timeout: float,
    session_factory=create_direct_session,
) -> Optional[Dict[str, Any]]:
    started = time.monotonic()
    url_host = _format_host_for_url(host)
    root = f"{scheme}://{url_host}:{port}"
    probe_order = ("ollama", "openai") if port == 11434 else ("openai", "ollama")

    session = session_factory()
    try:
        for kind in probe_order:
            url = f"{root}/api/tags" if kind == "ollama" else f"{root}/v1/models"
            try:
                resp = session.get(
                    url,
                    timeout=(timeout, timeout),
                    allow_redirects=False,
                    proxies={"http": None, "https": None},
                )
            except requests.RequestException:
                # Port unreachable / refused / timed out — do not spend another timeout on fallback.
                return None

            if resp.status_code != 200:
                continue

            try:
                payload = resp.json()
            except Exception:
                continue

            if kind == "ollama":
                parsed_models = _parse_ollama_tags(payload)
                if parsed_models is None:
                    continue
                chat_models, filtered_out = filter_chat_models(parsed_models)
                latency_ms = int((time.monotonic() - started) * 1000)
                return {
                    "service_type": "ollama",
                    "name": "Ollama",
                    "host": host,
                    "port": port,
                    "base_url": f"{root}/v1",
                    "api_protocol": "openai_chat",
                    "requires_api_key": False,
                    "default_api_key": "ollama",
                    "models": chat_models,
                    "filtered_out_count": filtered_out,
                    "latency_ms": latency_ms,
                }

            parsed_openai = _parse_openai_models(payload)
            if parsed_openai is None:
                continue
            parsed_models, valid_raw = parsed_openai
            service_type, service_name = _detect_openai_service_type(port, resp.headers, valid_raw)
            chat_models, filtered_out = filter_chat_models(parsed_models)
            latency_ms = int((time.monotonic() - started) * 1000)
            return {
                "service_type": service_type,
                "name": service_name,
                "host": host,
                "port": port,
                "base_url": f"{root}/v1",
                "api_protocol": "openai_chat",
                "requires_api_key": False,
                "default_api_key": "ollama" if service_type == "ollama" else "local",
                "models": chat_models,
                "filtered_out_count": filtered_out,
                "latency_ms": latency_ms,
            }
    finally:
        try:
            session.close()
        except Exception as exc:
            logger.debug("关闭本地模型探测 Session 失败: {}", redact(exc))
    return None


def scan_local_llm_services(
    *,
    host: Optional[str] = None,
    ports: Optional[Iterable[Any]] = None,
    timeout: float = DEFAULT_SCAN_TIMEOUT,
    session_factory=create_direct_session,
) -> Dict[str, Any]:
    """Concurrently discover local/LAN LLM services and return filtered chat models."""
    scheme, normalized_host, explicit_port = validate_scan_host(host)
    port_list = validate_scan_ports(ports, explicit_port=explicit_port)
    effective_timeout = max(0.2, min(5.0, float(timeout)))

    started = time.monotonic()
    found_by_port: Dict[int, Dict[str, Any]] = {}

    max_workers = min(len(port_list), 8)
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        future_map = {
            pool.submit(
                _probe_single_port,
                scheme,
                normalized_host,
                port,
                timeout=effective_timeout,
                session_factory=session_factory,
            ): port
            for port in port_list
        }
        for future in as_completed(future_map):
            port = future_map[future]
            try:
                svc = future.result()
            except Exception as exc:
                logger.debug("探测本地模型端口 {}:{} 异常: {}", normalized_host, port, redact(exc))
                svc = None
            if svc is not None:
                found_by_port[port] = svc

    ordered_services = [found_by_port[p] for p in port_list if p in found_by_port]
    duration_ms = int((time.monotonic() - started) * 1000)
    return {
        "services": ordered_services,
        "scanned_host": normalized_host,
        "scanned_ports": port_list,
        "duration_ms": duration_ms,
    }
