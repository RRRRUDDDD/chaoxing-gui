//! Controlled local HTTP video proxy for read-only live video preview.
//!
//! Security boundaries:
//! - Strictly binds to `127.0.0.1:0` (loopback only, ephemeral port).
//! - Not an open proxy: only serves `GET /stream/<token>` and `HEAD /stream/<token>`
//!   for cryptographically random 32-byte (64 lowercase hex char) tokens registered
//!   by the host.
//! - Enforces a strict upstream host allowlist (`chaoxing.com`, `*.chaoxing.com`,
//!   `cldisk.com`, `*.cldisk.com`) on registration, updates, referer headers, and
//!   every manually followed HTTP redirect hop.
//! - Bounded concurrent connections and socket timeouts prevent stalled streams
//!   from exhausting threads or memory; response bodies are streamed in 64 KiB
//!   chunks directly to the local client without buffering whole videos in memory.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// Default Chaoxing referer injected when callers do not supply one.
pub const DEFAULT_REFERER: &str = "https://mooc1.chaoxing.com/";

/// Desktop browser User-Agent injected on upstream CDN requests.
pub const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Tauri event name emitted when consecutive upstream failures reach the threshold.
pub const REFRESH_NEEDED_EVENT: &str = "video-proxy-refresh-needed";

/// Default consecutive upstream failure count before emitting a refresh signal.
pub const DEFAULT_REFRESH_FAILURE_THRESHOLD: u32 = 2;

/// Maximum concurrent local proxy connections handled at once.
const MAX_CONCURRENT_CONNECTIONS: usize = 16;

/// Maximum number of tokens retained simultaneously to bound memory usage.
const MAX_REGISTERED_TOKENS: usize = 64;

/// Maximum number of mirror URLs allowed per registration.
const MAX_MIRRORS: usize = 16;

/// Maximum URL length accepted for upstream targets and referers.
const MAX_URL_LEN: usize = 4096;

/// Maximum client HTTP request header block size (16 KiB).
const MAX_REQUEST_HEADER_BYTES: usize = 16 * 1024;

/// Maximum length of forwarded client `Range` / `If-Range` header values.
const MAX_CLIENT_HEADER_VALUE_LEN: usize = 256;

/// Maximum length of forwarded upstream response header values.
const MAX_UPSTREAM_HEADER_VALUE_LEN: usize = 1024;

/// Maximum redirect hops followed manually per upstream candidate.
const MAX_REDIRECTS: usize = 5;

/// Streaming copy buffer size (64 KiB).
const STREAM_CHUNK_SIZE: usize = 64 * 1024;

/// Local client socket timeouts so stalled/half-open connections cannot wedge workers.
const CLIENT_READ_TIMEOUT: Duration = Duration::from_secs(5);
const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const REJECT_WRITE_TIMEOUT: Duration = Duration::from_millis(200);

/// Upstream HTTP client timeouts.
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_READ_TIMEOUT: Duration = Duration::from_secs(20);

/// Registration payload returned to the renderer by `video_proxy_register`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VideoProxyRegistration {
    pub token: String,
    pub proxy_url: String,
}

/// Payload emitted via `video-proxy-refresh-needed` when upstream failures
/// reach the configured consecutive failure threshold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VideoProxyRefreshEvent {
    pub token: String,
    pub video_id: Option<String>,
    pub consecutive_failures: u32,
}

type RefreshCallback = Arc<dyn Fn(VideoProxyRefreshEvent) + Send + Sync>;

#[derive(Debug, Clone)]
struct StreamEntry {
    primary_url: String,
    mirrors: Vec<String>,
    video_id: Option<String>,
    referer: String,
    consecutive_failures: u32,
    created_seq: u64,
}

#[derive(Default)]
struct TokenRegistry {
    entries: HashMap<String, StreamEntry>,
    next_seq: u64,
}

impl TokenRegistry {
    fn insert(&mut self, token: String, mut entry: StreamEntry) {
        self.next_seq = self.next_seq.saturating_add(1);
        entry.created_seq = self.next_seq;
        if !self.entries.contains_key(&token) && self.entries.len() >= MAX_REGISTERED_TOKENS {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, item)| item.created_seq)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(token, entry);
    }
}

struct ProxyRuntime {
    port: u16,
    shutdown: Arc<AtomicBool>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl ProxyRuntime {
    fn stop(&self) {
        if !self.shutdown.swap(true, Ordering::AcqRel) {
            // Wake the blocking `TcpListener::accept` loop immediately.
            let _ = TcpStream::connect_timeout(
                &SocketAddr::from((Ipv4Addr::LOCALHOST, self.port)),
                Duration::from_millis(200),
            );
        }
        if let Some(handle) = self
            .accept_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = handle.join();
        }
    }
}

struct SharedProxyCore {
    registry: Mutex<TokenRegistry>,
    active_connections: AtomicUsize,
    max_connections: usize,
    failure_threshold: u32,
    refresh_callback: Option<RefreshCallback>,
    #[cfg(test)]
    allow_loopback_upstream: bool,
}

impl SharedProxyCore {
    fn try_acquire_slot(self: &Arc<Self>) -> Option<ConnectionGuard> {
        let mut current = self.active_connections.load(Ordering::Acquire);
        loop {
            if current >= self.max_connections {
                return None;
            }
            match self.active_connections.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Some(ConnectionGuard {
                        core: Arc::clone(self),
                    });
                }
                Err(actual) => current = actual,
            }
        }
    }

    fn allow_loopback_policy(&self) -> bool {
        #[cfg(test)]
        {
            self.allow_loopback_upstream
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    fn validate_url(&self, raw: &str) -> Result<String, String> {
        validate_url_with_policy(raw, self.allow_loopback_policy())
    }
}

struct ConnectionGuard {
    core: Arc<SharedProxyCore>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.core.active_connections.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Tauri-managed state for the controlled local video proxy.
///
/// The ephemeral loopback listener is started lazily on first registration and
/// stopped cleanly on `shutdown()` or `Drop`.
pub struct VideoProxyState {
    core: Arc<SharedProxyCore>,
    runtime: Mutex<Option<ProxyRuntime>>,
    closed: AtomicBool,
}

impl Default for VideoProxyState {
    fn default() -> Self {
        Self::new()
    }
}

impl VideoProxyState {
    /// Create a new video proxy state without an external refresh callback.
    pub fn new() -> Self {
        Self::with_options(
            None,
            DEFAULT_REFRESH_FAILURE_THRESHOLD,
            MAX_CONCURRENT_CONNECTIONS,
        )
    }

    /// Create a new video proxy state with a callback invoked whenever a token's
    /// consecutive upstream failures reach `DEFAULT_REFRESH_FAILURE_THRESHOLD`.
    pub fn new_with_refresh_callback<F>(callback: F) -> Self
    where
        F: Fn(VideoProxyRefreshEvent) + Send + Sync + 'static,
    {
        Self::with_options(
            Some(Arc::new(callback)),
            DEFAULT_REFRESH_FAILURE_THRESHOLD,
            MAX_CONCURRENT_CONNECTIONS,
        )
    }

    fn with_options(
        refresh_callback: Option<RefreshCallback>,
        failure_threshold: u32,
        max_connections: usize,
    ) -> Self {
        Self {
            core: Arc::new(SharedProxyCore {
                registry: Mutex::new(TokenRegistry::default()),
                active_connections: AtomicUsize::new(0),
                max_connections: max_connections.max(1),
                failure_threshold: failure_threshold.max(1),
                refresh_callback,
                #[cfg(test)]
                allow_loopback_upstream: false,
            }),
            runtime: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    #[cfg(test)]
    fn new_for_test(
        refresh_callback: Option<RefreshCallback>,
        failure_threshold: u32,
        max_connections: usize,
        allow_loopback_upstream: bool,
    ) -> Self {
        Self {
            core: Arc::new(SharedProxyCore {
                registry: Mutex::new(TokenRegistry::default()),
                active_connections: AtomicUsize::new(0),
                max_connections: max_connections.max(1),
                failure_threshold: failure_threshold.max(1),
                refresh_callback,
                allow_loopback_upstream,
            }),
            runtime: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    /// Register a primary stream URL (plus optional mirrors, video id, and
    /// validated Chaoxing referer) and return `{ token, proxy_url }`.
    pub fn register(
        &self,
        url: String,
        mirrors: Option<Vec<String>>,
        video_id: Option<String>,
        referer: Option<String>,
    ) -> Result<VideoProxyRegistration, String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("视频代理服务已停止".into());
        }
        let primary_url = self.core.validate_url(&url)?;
        let validated_mirrors = self.validate_mirrors(mirrors, &primary_url)?;
        let validated_referer = match referer.as_deref().map(str::trim) {
            None | Some("") => DEFAULT_REFERER.to_string(),
            Some(custom) => validate_referer_url(custom)?,
        };
        let normalized_video_id = video_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty());

        let port = self.ensure_started()?;
        let token = generate_token()?;
        let entry = StreamEntry {
            primary_url,
            mirrors: validated_mirrors,
            video_id: normalized_video_id,
            referer: validated_referer,
            consecutive_failures: 0,
            created_seq: 0,
        };
        self.core
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(token.clone(), entry);

        Ok(VideoProxyRegistration {
            proxy_url: format!("http://127.0.0.1:{port}/stream/{token}"),
            token,
        })
    }

    /// Replace the upstream URL and optional mirrors for an existing token and
    /// reset its consecutive failure count.
    pub fn update(
        &self,
        token: &str,
        url: String,
        mirrors: Option<Vec<String>>,
    ) -> Result<(), String> {
        if self.closed.load(Ordering::Acquire) {
            return Err("视频代理服务已停止".into());
        }
        if !is_valid_token_format(token) {
            return Err("视频代理令牌无效".into());
        }
        let primary_url = self.core.validate_url(&url)?;
        let validated_mirrors = self.validate_mirrors(mirrors, &primary_url)?;

        let mut registry = self.core.registry.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = registry.entries.get_mut(token) else {
            return Err("视频代理令牌不存在或已撤销".into());
        };
        entry.primary_url = primary_url;
        entry.mirrors = validated_mirrors;
        entry.consecutive_failures = 0;
        Ok(())
    }

    /// Revoke an active token immediately. Idempotent if the token was already
    /// revoked, while still rejecting malformed token strings.
    pub fn revoke(&self, token: &str) -> Result<(), String> {
        if !is_valid_token_format(token) {
            return Err("视频代理令牌无效".into());
        }
        self.core
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .remove(token);
        Ok(())
    }

    /// Return the bound loopback port if the local listener has been started.
    pub fn port(&self) -> Option<u16> {
        self.runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|rt| rt.port)
    }

    /// Stop the local listener and clear all active tokens.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        self.core
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .clear();
        let runtime = self
            .runtime
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(rt) = runtime {
            rt.stop();
        }
    }

    fn validate_mirrors(
        &self,
        mirrors: Option<Vec<String>>,
        primary_url: &str,
    ) -> Result<Vec<String>, String> {
        let Some(raw_mirrors) = mirrors else {
            return Ok(Vec::new());
        };
        if raw_mirrors.len() > MAX_MIRRORS {
            return Err("镜像地址数量超过上限".into());
        }
        let mut out = Vec::with_capacity(raw_mirrors.len());
        for raw in raw_mirrors {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let valid = self.core.validate_url(trimmed)?;
            if valid != primary_url && !out.contains(&valid) {
                out.push(valid);
            }
        }
        Ok(out)
    }

    fn ensure_started(&self) -> Result<u16, String> {
        let mut guard = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
        if self.closed.load(Ordering::Acquire) {
            return Err("视频代理服务已停止".into());
        }
        if let Some(rt) = guard.as_ref() {
            return Ok(rt.port);
        }

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| format!("无法启动本地视频代理监听: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("无法获取本地视频代理端口: {e}"))?
            .port();
        let shutdown = Arc::new(AtomicBool::new(false));
        let thread_shutdown = Arc::clone(&shutdown);
        let thread_core = Arc::clone(&self.core);

        let handle = std::thread::Builder::new()
            .name("video-proxy-accept".into())
            .spawn(move || accept_loop(listener, thread_core, thread_shutdown))
            .map_err(|e| format!("无法创建本地视频代理线程: {e}"))?;

        *guard = Some(ProxyRuntime {
            port,
            shutdown,
            accept_thread: Mutex::new(Some(handle)),
        });
        Ok(port)
    }
}

impl Drop for VideoProxyState {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Strictly validate an upstream video URL against the production Chaoxing /
/// cldisk host allowlist.
///
/// Allowed hosts: `chaoxing.com`, `*.chaoxing.com`, `cldisk.com`, `*.cldisk.com`.
/// Rejects non-http(s) schemes, embedded credentials, IP literals, loopback /
/// metadata hosts, lookalike domains, and control characters.
pub fn validate_upstream_url(raw: &str) -> Result<String, String> {
    validate_url_with_policy(raw, false)
}

/// Strictly validate a Chaoxing `Referer` URL (only `http`/`https` on
/// `chaoxing.com` or `*.chaoxing.com`, with no credentials or control chars).
pub fn validate_referer_url(raw: &str) -> Result<String, String> {
    let parsed = parse_safe_http_url(raw, "视频 Referer 地址无效")?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "视频 Referer 缺少主机名".to_string())?;
    if !is_allowed_domain(host, &["chaoxing.com"]) {
        return Err("视频 Referer 域名不在允许白名单内".into());
    }
    Ok(parsed.into())
}

fn validate_url_with_policy(raw: &str, allow_loopback: bool) -> Result<String, String> {
    let parsed = parse_safe_http_url(raw, "视频流地址无效")?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "视频流地址缺少主机名".to_string())?;
    if is_allowed_domain(host, &["chaoxing.com", "cldisk.com"]) {
        return Ok(parsed.into());
    }
    if allow_loopback && parsed.scheme() == "http" && host == "127.0.0.1" && parsed.port().is_some()
    {
        return Ok(parsed.into());
    }
    Err("视频流域名不在允许白名单内".into())
}

fn parse_safe_http_url(raw: &str, invalid_msg: &str) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN || !has_no_unsafe_url_chars(trimmed) {
        return Err(invalid_msg.into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| invalid_msg.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 http 或 https 视频流地址".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("视频流地址不允许包含内嵌凭据".into());
    }
    Ok(parsed)
}

fn has_no_unsafe_url_chars(input: &str) -> bool {
    input
        .bytes()
        .all(|b| b > 0x20 && b != 0x7f && !matches!(b, b'\r' | b'\n'))
}

fn is_allowed_domain(host: &str, suffixes: &[&str]) -> bool {
    if host.is_empty() || host.len() > 253 || host.starts_with('.') || host.ends_with('.') {
        return false;
    }
    let lower = host.to_ascii_lowercase();
    if lower.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    // Validate every DNS label strictly (ASCII alnum or internal hyphen).
    if !lower.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    }) {
        return false;
    }
    suffixes.iter().any(|suffix| {
        lower == *suffix
            || (lower.len() > suffix.len() + 1
                && lower.ends_with(suffix)
                && lower.as_bytes()[lower.len() - suffix.len() - 1] == b'.')
    })
}

fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("生成视频代理令牌失败: {e}"))?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

pub fn is_valid_token_format(token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn accept_loop(listener: TcpListener, core: Arc<SharedProxyCore>, shutdown: Arc<AtomicBool>) {
    for incoming in listener.incoming() {
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        let Ok(stream) = incoming else {
            continue;
        };
        if shutdown.load(Ordering::Acquire) {
            let _ = stream.shutdown(Shutdown::Both);
            break;
        }
        let Some(guard) = core.try_acquire_slot() else {
            let _ = send_empty_status_fast(stream, 503, "Service Unavailable");
            continue;
        };
        let worker_core = Arc::clone(&core);
        if std::thread::Builder::new()
            .name("video-proxy-conn".into())
            .spawn(move || {
                let _guard = guard;
                handle_connection(stream, &worker_core);
            })
            .is_err()
        {
            // Guard drops automatically here, freeing the connection slot.
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClientMethod {
    Get,
    Head,
}

struct ParsedClientRequest {
    method: ClientMethod,
    token: String,
    range: Option<String>,
    if_range: Option<String>,
}

enum ParseError {
    BadRequest,
    Forbidden,
    MethodNotAllowed,
}

fn handle_connection(mut stream: TcpStream, core: &SharedProxyCore) {
    let _ = stream.set_read_timeout(Some(CLIENT_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CLIENT_WRITE_TIMEOUT));

    let req = match read_client_request(&mut stream) {
        Ok(req) => req,
        Err(ParseError::Forbidden) => {
            let _ = write_empty_response(&mut stream, 403, "Forbidden", &[]);
            return;
        }
        Err(ParseError::MethodNotAllowed) => {
            let _ = write_empty_response(
                &mut stream,
                405,
                "Method Not Allowed",
                &[("Allow", "GET, HEAD")],
            );
            return;
        }
        Err(ParseError::BadRequest) => {
            let _ = write_empty_response(&mut stream, 400, "Bad Request", &[]);
            return;
        }
    };

    let entry = {
        let registry = core.registry.lock().unwrap_or_else(|e| e.into_inner());
        registry.entries.get(&req.token).cloned()
    };
    let Some(entry) = entry else {
        let _ = write_empty_response(&mut stream, 403, "Forbidden", &[]);
        return;
    };

    proxy_to_upstream(&mut stream, core, &req, &entry);
}

fn read_client_request(stream: &mut TcpStream) -> Result<ParsedClientRequest, ParseError> {
    let mut raw = Vec::with_capacity(1024);
    let mut buf = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_header_end(&raw) {
            break pos;
        }
        if raw.len() >= MAX_REQUEST_HEADER_BYTES {
            return Err(ParseError::BadRequest);
        }
        let n = stream.read(&mut buf).map_err(|_| ParseError::BadRequest)?;
        if n == 0 {
            return Err(ParseError::BadRequest);
        }
        let remaining = MAX_REQUEST_HEADER_BYTES - raw.len();
        raw.extend_from_slice(&buf[..n.min(remaining)]);
    };

    let header_text =
        std::str::from_utf8(&raw[..header_end]).map_err(|_| ParseError::BadRequest)?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().ok_or(ParseError::BadRequest)?;
    let mut parts = request_line.split_ascii_whitespace();
    let method_str = parts.next().ok_or(ParseError::BadRequest)?;
    let target = parts.next().ok_or(ParseError::BadRequest)?;
    let version = parts.next().ok_or(ParseError::BadRequest)?;
    if parts.next().is_some() || !version.starts_with("HTTP/1.") {
        return Err(ParseError::BadRequest);
    }

    // Validate the `/stream/<token>` path BEFORE checking the method so
    // non-stream paths (e.g. open-proxy `CONNECT host:443` or `GET http://...`)
    // always receive a uniform `403 Forbidden`.
    let token = target
        .strip_prefix("/stream/")
        .filter(|tok| is_valid_token_format(tok))
        .ok_or(ParseError::Forbidden)?
        .to_string();

    let method = match method_str {
        "GET" => ClientMethod::Get,
        "HEAD" => ClientMethod::Head,
        _ => return Err(ParseError::MethodNotAllowed),
    };

    let mut range = None;
    let mut if_range = None;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let trimmed = value.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_CLIENT_HEADER_VALUE_LEN
            || !is_safe_header_value(trimmed)
        {
            continue;
        }
        if name.eq_ignore_ascii_case("range") {
            range = Some(trimmed.to_string());
        } else if name.eq_ignore_ascii_case("if-range") {
            if_range = Some(trimmed.to_string());
        }
    }

    Ok(ParsedClientRequest {
        method,
        token,
        range,
        if_range,
    })
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn is_safe_header_value(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b == b'\t' || (0x20..=0x7e).contains(&b))
}

enum CandidateOutcome {
    Response(Box<ureq::Response>),
    RangeNotSatisfiable(Option<String>),
    ForbiddenTarget,
    UpstreamFailed,
}

fn build_upstream_agent() -> Result<ureq::Agent, String> {
    let tls = native_tls::TlsConnector::new().map_err(|e| format!("TLS init failed: {e}"))?;
    Ok(ureq::AgentBuilder::new()
        .tls_connector(Arc::new(tls))
        .redirects(0)
        .timeout_connect(UPSTREAM_CONNECT_TIMEOUT)
        .timeout_read(UPSTREAM_READ_TIMEOUT)
        .build())
}

fn fetch_candidate_with_redirects(
    agent: &ureq::Agent,
    core: &SharedProxyCore,
    req: &ParsedClientRequest,
    entry: &StreamEntry,
    initial_url: &str,
) -> CandidateOutcome {
    let Ok(mut current_url) = core.validate_url(initial_url) else {
        return CandidateOutcome::ForbiddenTarget;
    };

    for hop in 0..=MAX_REDIRECTS {
        let mut upstream_req = match req.method {
            ClientMethod::Get => agent.get(&current_url),
            ClientMethod::Head => agent.head(&current_url),
        };
        upstream_req = upstream_req
            .set("Referer", &entry.referer)
            .set("User-Agent", DEFAULT_USER_AGENT);
        if let Some(ref range) = req.range {
            upstream_req = upstream_req.set("Range", range);
        }
        if let Some(ref if_range) = req.if_range {
            upstream_req = upstream_req.set("If-Range", if_range);
        }

        match upstream_req.call() {
            Ok(resp) => {
                let status = resp.status();
                if matches!(status, 301 | 302 | 303 | 307 | 308) {
                    if hop == MAX_REDIRECTS {
                        return CandidateOutcome::UpstreamFailed;
                    }
                    let Some(location) = resp.header("location") else {
                        return CandidateOutcome::UpstreamFailed;
                    };
                    let Ok(next_url) = resolve_redirect_url(&current_url, location) else {
                        return CandidateOutcome::ForbiddenTarget;
                    };
                    if core.validate_url(&next_url).is_err() {
                        return CandidateOutcome::ForbiddenTarget;
                    }
                    current_url = next_url;
                    continue;
                }
                if matches!(status, 200 | 206) {
                    return CandidateOutcome::Response(Box::new(resp));
                }
                return CandidateOutcome::UpstreamFailed;
            }
            Err(ureq::Error::Status(416, resp)) => {
                let content_range = resp
                    .header("content-range")
                    .filter(|v| v.len() <= MAX_UPSTREAM_HEADER_VALUE_LEN && is_safe_header_value(v))
                    .map(str::to_string);
                return CandidateOutcome::RangeNotSatisfiable(content_range);
            }
            Err(ureq::Error::Status(_, _)) | Err(ureq::Error::Transport(_)) => {
                return CandidateOutcome::UpstreamFailed;
            }
        }
    }

    CandidateOutcome::UpstreamFailed
}

fn resolve_redirect_url(current_url: &str, location: &str) -> Result<String, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN || !has_no_unsafe_url_chars(trimmed) {
        return Err("invalid redirect location".into());
    }
    let base = tauri::Url::parse(current_url).map_err(|_| "invalid base url".to_string())?;
    let next = base
        .join(trimmed)
        .map_err(|_| "failed to resolve redirect".to_string())?;
    Ok(next.into())
}

fn proxy_to_upstream(
    stream: &mut TcpStream,
    core: &SharedProxyCore,
    req: &ParsedClientRequest,
    entry: &StreamEntry,
) {
    let Ok(agent) = build_upstream_agent() else {
        let _ = write_empty_response(stream, 502, "Bad Gateway", &[]);
        return;
    };

    let candidates =
        std::iter::once(entry.primary_url.as_str()).chain(entry.mirrors.iter().map(String::as_str));

    for candidate in candidates {
        match fetch_candidate_with_redirects(&agent, core, req, entry, candidate) {
            CandidateOutcome::Response(resp) => {
                reset_failures(core, &req.token);
                stream_upstream_response(stream, req.method, *resp);
                return;
            }
            CandidateOutcome::RangeNotSatisfiable(content_range) => {
                let mut headers = Vec::new();
                if let Some(ref cr) = content_range {
                    headers.push(("Content-Range", cr.as_str()));
                }
                let _ = write_empty_response(stream, 416, "Range Not Satisfiable", &headers);
                return;
            }
            CandidateOutcome::ForbiddenTarget => {
                let _ = write_empty_response(stream, 403, "Forbidden", &[]);
                return;
            }
            CandidateOutcome::UpstreamFailed => continue,
        }
    }

    // All candidates failed: increment consecutive failures and notify when threshold met.
    record_failure_and_notify(core, &req.token);
    let _ = write_empty_response(stream, 502, "Bad Gateway", &[]);
}

fn reset_failures(core: &SharedProxyCore, token: &str) {
    let mut registry = core.registry.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = registry.entries.get_mut(token) {
        entry.consecutive_failures = 0;
    }
}

fn record_failure_and_notify(core: &SharedProxyCore, token: &str) {
    let event = {
        let mut registry = core.registry.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = registry.entries.get_mut(token) else {
            return;
        };
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        if entry.consecutive_failures >= core.failure_threshold {
            Some(VideoProxyRefreshEvent {
                token: token.to_string(),
                video_id: entry.video_id.clone(),
                consecutive_failures: entry.consecutive_failures,
            })
        } else {
            None
        }
    };

    if let (Some(payload), Some(callback)) = (event, core.refresh_callback.as_ref()) {
        callback(payload);
    }
}

fn stream_upstream_response(
    stream: &mut TcpStream,
    method: ClientMethod,
    response: ureq::Response,
) {
    let status = response.status();
    let reason = match status {
        200 => "OK",
        206 => "Partial Content",
        _ => "OK",
    };

    let mut head = String::with_capacity(512);
    use std::fmt::Write as _;
    let _ = write!(&mut head, "HTTP/1.1 {status} {reason}\r\n");

    let mut expected_len: Option<u64> = None;
    for header_name in [
        "Content-Type",
        "Content-Length",
        "Content-Range",
        "Accept-Ranges",
        "ETag",
        "Last-Modified",
    ] {
        let Some(val) = response.header(header_name) else {
            continue;
        };
        let trimmed = val.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_UPSTREAM_HEADER_VALUE_LEN
            || !is_safe_header_value(trimmed)
        {
            continue;
        }
        if header_name == "Content-Length" {
            let Ok(parsed_len) = trimmed.parse::<u64>() else {
                continue;
            };
            expected_len = Some(parsed_len);
        }
        let _ = write!(&mut head, "{header_name}: {trimmed}\r\n");
    }

    head.push_str(
        "Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cross-Origin-Resource-Policy: cross-origin\r\n\
         Connection: close\r\n\r\n",
    );

    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }

    if method == ClientMethod::Head {
        let _ = stream.flush();
        return;
    }

    let mut reader = response.into_reader();
    let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
    let mut remaining = expected_len;

    loop {
        let max_read = match remaining {
            Some(0) => break,
            Some(rem) => (rem as usize).min(buf.len()),
            None => buf.len(),
        };
        match reader.read(&mut buf[..max_read]) {
            Ok(0) => break,
            Ok(n) => {
                if let Err(err) = stream.write_all(&buf[..n]) {
                    // Client disconnects during seek/unmount are expected.
                    if matches!(
                        err.kind(),
                        ErrorKind::BrokenPipe
                            | ErrorKind::ConnectionReset
                            | ErrorKind::ConnectionAborted
                    ) {
                        return;
                    }
                    return;
                }
                if let Some(ref mut rem) = remaining {
                    *rem = rem.saturating_sub(n as u64);
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let _ = stream.flush();
}

fn write_empty_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {status} {reason}\r\n");
    for (k, v) in extra_headers {
        use std::fmt::Write as _;
        let _ = write!(&mut head, "{k}: {v}\r\n");
    }
    head.push_str(
        "Content-Length: 0\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n\r\n",
    );
    stream.write_all(head.as_bytes())?;
    stream.flush()
}

fn send_empty_status_fast(mut stream: TcpStream, status: u16, reason: &str) -> std::io::Result<()> {
    let _ = stream.set_write_timeout(Some(REJECT_WRITE_TIMEOUT));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let res = write_empty_response(&mut stream, status, reason, &[]);
    let _ = stream.shutdown(Shutdown::Write);
    // Briefly drain already-buffered request bytes so Windows Winsock closes
    // with FIN instead of RST before the client reads the 503 response.
    let mut drain = [0u8; 512];
    let _ = stream.read(&mut drain);
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    /// Minimal HTTP/1.1 mock upstream server bound strictly to `127.0.0.1:0`
    /// for exercising the real local TCP proxy end-to-end.
    struct MockUpstream {
        port: u16,
        shutdown: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    #[derive(Debug, Clone)]
    struct RecordedRequest {
        method: String,
        path: String,
        headers: HashMap<String, String>,
    }

    struct MockResponse {
        status: u16,
        reason: &'static str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    }

    impl MockUpstream {
        fn start<F>(handler: F) -> Self
        where
            F: Fn(RecordedRequest) -> MockResponse + Send + Sync + 'static,
        {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let shutdown = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&shutdown);
            let handler = Arc::new(handler);

            let handle = std::thread::spawn(move || {
                for incoming in listener.incoming() {
                    if flag.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(mut stream) = incoming else { continue };
                    if flag.load(Ordering::Acquire) {
                        break;
                    }
                    let h = Arc::clone(&handler);
                    std::thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
                        let mut raw = Vec::new();
                        let mut buf = [0u8; 1024];
                        let end = loop {
                            if let Some(pos) = find_header_end(&raw) {
                                break pos;
                            }
                            match stream.read(&mut buf) {
                                Ok(0) | Err(_) => return,
                                Ok(n) => raw.extend_from_slice(&buf[..n]),
                            }
                        };
                        let text = String::from_utf8_lossy(&raw[..end]);
                        let mut lines = text.split("\r\n");
                        let req_line = lines.next().unwrap_or("");
                        let mut parts = req_line.split_ascii_whitespace();
                        let method = parts.next().unwrap_or("").to_string();
                        let path = parts.next().unwrap_or("").to_string();
                        let mut headers = HashMap::new();
                        for line in lines {
                            if let Some((k, v)) = line.split_once(':') {
                                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                            }
                        }
                        let resp = h(RecordedRequest {
                            method: method.clone(),
                            path,
                            headers,
                        });
                        let mut out = format!("HTTP/1.1 {} {}\r\n", resp.status, resp.reason);
                        let has_cl = resp
                            .headers
                            .iter()
                            .any(|(k, _)| k.eq_ignore_ascii_case("content-length"));
                        for (k, v) in &resp.headers {
                            use std::fmt::Write as _;
                            let _ = write!(&mut out, "{k}: {v}\r\n");
                        }
                        if !has_cl {
                            use std::fmt::Write as _;
                            let _ = write!(&mut out, "Content-Length: {}\r\n", resp.body.len());
                        }
                        out.push_str("Connection: close\r\n\r\n");
                        let _ = stream.write_all(out.as_bytes());
                        if method != "HEAD" {
                            let _ = stream.write_all(&resp.body);
                        }
                        let _ = stream.flush();
                    });
                }
            });

            Self {
                port,
                shutdown,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://127.0.0.1:{}{path}", self.port)
        }
    }

    impl Drop for MockUpstream {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Release);
            let _ = TcpStream::connect_timeout(
                &SocketAddr::from((Ipv4Addr::LOCALHOST, self.port)),
                Duration::from_millis(100),
            );
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    struct RawHttpResponse {
        status: u16,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    fn send_raw_http(port: u16, request: &str) -> RawHttpResponse {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        stream.flush().unwrap();

        let mut data = Vec::new();
        stream.read_to_end(&mut data).unwrap();
        let header_end = find_header_end(&data).expect("HTTP response missing header terminator");
        let head = std::str::from_utf8(&data[..header_end]).unwrap();
        let mut lines = head.split("\r\n");
        let status_line = lines.next().unwrap();
        let status: u16 = status_line
            .split_ascii_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap();
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        RawHttpResponse {
            status,
            headers,
            body: data[header_end + 4..].to_vec(),
        }
    }

    #[test]
    fn allowlist_accepts_chaoxing_and_cldisk_domains_only() {
        for allowed in [
            "https://chaoxing.com/video.mp4",
            "http://chaoxing.com/video.mp4",
            "https://mooc1.chaoxing.com/ananas/video.mp4",
            "https://s1.ananas.chaoxing.com/sv-w7/video.mp4?k=1",
            "https://MOOC1.CHAOXING.COM/upper.mp4",
            "https://cldisk.com/video.mp4",
            "https://d0.cldisk.com/stream/123.mp4",
            "http://s1.d0.cldisk.com:8080/stream.mp4",
        ] {
            assert!(
                validate_upstream_url(allowed).is_ok(),
                "expected allowed URL: {allowed}"
            );
        }

        for rejected in [
            "",
            "   ",
            "https://example.com/video.mp4",
            "https://evilchaoxing.com/video.mp4",
            "https://chaoxing.com.evil.com/video.mp4",
            "https://notcldisk.com/video.mp4",
            "https://cldisk.com.attacker.test/video.mp4",
            "http://127.0.0.1:8080/video.mp4",
            "http://localhost/video.mp4",
            "http://[::1]/video.mp4",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.mp4",
            "file:///C:/Windows/win.ini",
            "ftp://mooc1.chaoxing.com/video.mp4",
            "javascript:alert(1)",
            "https://user:pass@mooc1.chaoxing.com/video.mp4",
            "https://user@mooc1.chaoxing.com/video.mp4",
            "https://mooc1.chaoxing.com@evil.com/video.mp4",
            "https://.chaoxing.com/video.mp4",
            "https://a..chaoxing.com/video.mp4",
            "https://mooc1.chaoxing.com./video.mp4",
            "https://mooc1.chaoxing.com/video.mp4\r\nX-Injected: 1",
        ] {
            assert!(
                validate_upstream_url(rejected).is_err(),
                "expected rejected URL: {rejected:?}"
            );
        }
    }

    #[test]
    fn referer_validator_accepts_chaoxing_and_rejects_untrusted_or_injected() {
        assert!(validate_referer_url("https://mooc1.chaoxing.com/").is_ok());
        assert!(validate_referer_url("https://mooc1-1.chaoxing.com/mycourse/studentstudy").is_ok());
        assert!(validate_referer_url("https://evil.example.com/").is_err());
        assert!(validate_referer_url("http://127.0.0.1:8080/").is_err());
        assert!(validate_referer_url("https://mooc1.chaoxing.com/\r\nEvil: 1").is_err());
        assert!(validate_referer_url("https://user:pass@mooc1.chaoxing.com/").is_err());
    }

    #[test]
    fn invalid_unknown_and_revoked_tokens_return_403_with_empty_body() {
        let upstream = MockUpstream::start(|_| MockResponse {
            status: 200,
            reason: "OK",
            headers: vec![("Content-Type".into(), "video/mp4".into())],
            body: b"hello-video".to_vec(),
        });
        let proxy = VideoProxyState::new_for_test(None, 2, 8, true);
        let reg = proxy
            .register(upstream.url("/v.mp4"), None, Some("vid-1".into()), None)
            .unwrap();
        let port = proxy.port().unwrap();
        assert_eq!(reg.token.len(), 64);
        assert!(is_valid_token_format(&reg.token));
        assert_eq!(
            reg.proxy_url,
            format!("http://127.0.0.1:{port}/stream/{}", reg.token)
        );

        // Unknown 64-hex token -> 403
        let unknown = "0".repeat(64);
        let r1 = send_raw_http(
            port,
            &format!("GET /stream/{unknown} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        );
        assert_eq!(r1.status, 403);
        assert!(r1.body.is_empty());

        // Malformed paths / open-proxy attempts -> 403
        for path in [
            "/",
            "/stream/",
            "/stream/short",
            "/stream/../etc/passwd",
            &format!("/stream/{}?foo=bar", reg.token),
            &format!("/stream/{}/extra", reg.token),
            "http://example.com/secret",
        ] {
            let r = send_raw_http(
                port,
                &format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            );
            assert_eq!(r.status, 403, "expected 403 for path {path}");
            assert!(r.body.is_empty());
        }

        // Valid token works before revocation
        let ok_resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(ok_resp.status, 200);
        assert_eq!(ok_resp.body, b"hello-video");

        // Revoke token -> 403
        proxy.revoke(&reg.token).unwrap();
        let after_revoke = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(after_revoke.status, 403);
        assert!(after_revoke.body.is_empty());
    }

    #[test]
    fn injects_referer_user_agent_and_forwards_range_if_range_and_head() {
        let payload: Vec<u8> = (0u8..64u8).collect();
        let captured = Arc::new(Mutex::new(Vec::<RecordedRequest>::new()));
        let captured_clone = Arc::clone(&captured);
        let payload_clone = payload.clone();

        let upstream = MockUpstream::start(move |req| {
            captured_clone.lock().unwrap().push(req.clone());
            if let Some(range) = req.headers.get("range") {
                if range == "bytes=0-15" {
                    return MockResponse {
                        status: 206,
                        reason: "Partial Content",
                        headers: vec![
                            ("Content-Type".into(), "video/mp4".into()),
                            ("Content-Range".into(), "bytes 0-15/64".into()),
                            ("Accept-Ranges".into(), "bytes".into()),
                            ("ETag".into(), "\"v1\"".into()),
                            (
                                "Last-Modified".into(),
                                "Mon, 28 Dec 2026 00:00:00 GMT".into(),
                            ),
                        ],
                        body: payload_clone[0..16].to_vec(),
                    };
                }
            }
            MockResponse {
                status: 200,
                reason: "OK",
                headers: vec![
                    ("Content-Type".into(), "video/mp4".into()),
                    ("Accept-Ranges".into(), "bytes".into()),
                    ("ETag".into(), "\"v1\"".into()),
                ],
                body: payload_clone.clone(),
            }
        });

        let custom_referer = "https://mooc1.chaoxing.com/mycourse/studentstudy";
        let proxy = VideoProxyState::new_for_test(None, 2, 8, true);
        let reg = proxy
            .register(
                upstream.url("/movie.mp4"),
                None,
                Some("vid-range".into()),
                Some(custom_referer.into()),
            )
            .unwrap();
        let port = proxy.port().unwrap();

        // Range + If-Range -> 206 Partial Content with exact 16-byte slice
        let range_resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-15\r\nIf-Range: \"v1\"\r\nCookie: secret=leak\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(range_resp.status, 206);
        assert_eq!(
            range_resp.headers.get("content-range").map(String::as_str),
            Some("bytes 0-15/64")
        );
        assert_eq!(
            range_resp.headers.get("content-type").map(String::as_str),
            Some("video/mp4")
        );
        assert_eq!(
            range_resp.headers.get("content-length").map(String::as_str),
            Some("16")
        );
        assert_eq!(
            range_resp.headers.get("accept-ranges").map(String::as_str),
            Some("bytes")
        );
        assert_eq!(
            range_resp.headers.get("etag").map(String::as_str),
            Some("\"v1\"")
        );
        assert_eq!(
            range_resp.headers.get("last-modified").map(String::as_str),
            Some("Mon, 28 Dec 2026 00:00:00 GMT")
        );
        assert_eq!(range_resp.body, &payload[0..16]);

        // HEAD -> headers forwarded, empty body
        let head_resp = send_raw_http(
            port,
            &format!(
                "HEAD /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(head_resp.status, 200);
        assert_eq!(
            head_resp.headers.get("content-length").map(String::as_str),
            Some("64")
        );
        assert!(head_resp.body.is_empty());

        // Inspect captured upstream requests
        let recorded = captured.lock().unwrap();
        assert_eq!(recorded.len(), 2);
        assert_eq!(recorded[0].method, "GET");
        assert_eq!(
            recorded[0].headers.get("referer").map(String::as_str),
            Some(custom_referer)
        );
        assert_eq!(
            recorded[0].headers.get("user-agent").map(String::as_str),
            Some(DEFAULT_USER_AGENT)
        );
        assert_eq!(
            recorded[0].headers.get("range").map(String::as_str),
            Some("bytes=0-15")
        );
        assert_eq!(
            recorded[0].headers.get("if-range").map(String::as_str),
            Some("\"v1\"")
        );
        assert!(
            !recorded[0].headers.contains_key("cookie"),
            "proxy must not forward webview cookies upstream"
        );
        assert_eq!(recorded[1].method, "HEAD");
    }

    #[test]
    fn redirects_are_validated_against_allowlist_and_disallowed_targets_return_403() {
        let final_target = MockUpstream::start(|_| MockResponse {
            status: 200,
            reason: "OK",
            headers: vec![("Content-Type".into(), "video/mp4".into())],
            body: b"redirected-ok".to_vec(),
        });
        let allowed_dest = final_target.url("/final.mp4");
        let redirector = MockUpstream::start(move |req| {
            if req.path == "/good-redirect" {
                MockResponse {
                    status: 302,
                    reason: "Found",
                    headers: vec![("Location".into(), allowed_dest.clone())],
                    body: Vec::new(),
                }
            } else {
                MockResponse {
                    status: 302,
                    reason: "Found",
                    headers: vec![("Location".into(), "https://evil.example.com/pwn.mp4".into())],
                    body: Vec::new(),
                }
            }
        });

        let proxy = VideoProxyState::new_for_test(None, 2, 8, true);
        let good_reg = proxy
            .register(redirector.url("/good-redirect"), None, None, None)
            .unwrap();
        let bad_reg = proxy
            .register(redirector.url("/bad-redirect"), None, None, None)
            .unwrap();
        let port = proxy.port().unwrap();

        let good_resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                good_reg.token
            ),
        );
        assert_eq!(good_resp.status, 200);
        assert_eq!(good_resp.body, b"redirected-ok");

        let bad_resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                bad_reg.token
            ),
        );
        assert_eq!(bad_resp.status, 403);
        assert!(bad_resp.body.is_empty());
    }

    #[test]
    fn mirror_fallback_succeeds_when_primary_fails() {
        let primary_hits = Arc::new(AtomicUsize::new(0));
        let p_hits = Arc::clone(&primary_hits);
        let primary = MockUpstream::start(move |_| {
            p_hits.fetch_add(1, Ordering::AcqRel);
            MockResponse {
                status: 403,
                reason: "Forbidden",
                headers: vec![],
                body: b"expired".to_vec(),
            }
        });
        let mirror = MockUpstream::start(|_| MockResponse {
            status: 200,
            reason: "OK",
            headers: vec![("Content-Type".into(), "video/mp4".into())],
            body: b"from-mirror".to_vec(),
        });

        let events = Arc::new(Mutex::new(Vec::<VideoProxyRefreshEvent>::new()));
        let events_cb = Arc::clone(&events);
        let proxy = VideoProxyState::new_for_test(
            Some(Arc::new(move |ev| events_cb.lock().unwrap().push(ev))),
            2,
            8,
            true,
        );
        let reg = proxy
            .register(
                primary.url("/expired.mp4"),
                Some(vec![mirror.url("/backup.mp4")]),
                Some("vid-mirror".into()),
                None,
            )
            .unwrap();
        let port = proxy.port().unwrap();

        let resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, b"from-mirror");
        assert_eq!(primary_hits.load(Ordering::Acquire), 1);
        assert!(
            events.lock().unwrap().is_empty(),
            "mirror recovery must not fire refresh signal"
        );
    }

    #[test]
    fn consecutive_failures_fire_refresh_signal_and_update_resets_counter() {
        let failing = MockUpstream::start(|_| MockResponse {
            status: 503,
            reason: "Service Unavailable",
            headers: vec![],
            body: Vec::new(),
        });
        let healthy = MockUpstream::start(|_| MockResponse {
            status: 200,
            reason: "OK",
            headers: vec![("Content-Type".into(), "video/mp4".into())],
            body: b"fresh-cdn".to_vec(),
        });

        let events = Arc::new(Mutex::new(Vec::<VideoProxyRefreshEvent>::new()));
        let events_cb = Arc::clone(&events);
        let proxy = VideoProxyState::new_for_test(
            Some(Arc::new(move |ev| events_cb.lock().unwrap().push(ev))),
            2,
            8,
            true,
        );
        let reg = proxy
            .register(
                failing.url("/broken.mp4"),
                None,
                Some("vid-42".into()),
                None,
            )
            .unwrap();
        let port = proxy.port().unwrap();

        // Failure #1: below threshold (2), no refresh signal yet
        let r1 = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(r1.status, 502);
        assert!(events.lock().unwrap().is_empty());

        // Failure #2: reaches threshold -> emits refresh signal
        let r2 = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(r2.status, 502);
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            assert_eq!(
                recorded[0],
                VideoProxyRefreshEvent {
                    token: reg.token.clone(),
                    video_id: Some("vid-42".into()),
                    consecutive_failures: 2,
                }
            );
        }

        // Update token with fresh CDN URL -> resets counter and streams cleanly
        proxy
            .update(&reg.token, healthy.url("/fresh.mp4"), None)
            .unwrap();
        let r3 = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(r3.status, 200);
        assert_eq!(r3.body, b"fresh-cdn");
    }

    #[test]
    fn production_state_rejects_loopback_upstream_urls() {
        let proxy = VideoProxyState::new();
        assert!(proxy
            .register("http://127.0.0.1:8080/video.mp4".into(), None, None, None)
            .is_err());
        assert!(proxy
            .register(
                "https://mooc1.chaoxing.com/v.mp4".into(),
                Some(vec!["http://127.0.0.1:8080/mirror.mp4".into()]),
                None,
                None,
            )
            .is_err());
    }

    #[test]
    fn streams_multi_chunk_payload_with_default_referer_and_forwards_416() {
        let big_payload: Vec<u8> = (0..(STREAM_CHUNK_SIZE * 3 + 123))
            .map(|i| (i % 251) as u8)
            .collect();
        let captured_referer = Arc::new(Mutex::new(None::<String>));
        let cap_ref = Arc::clone(&captured_referer);
        let big_clone = big_payload.clone();

        let upstream = MockUpstream::start(move |req| {
            *cap_ref.lock().unwrap() = req.headers.get("referer").cloned();
            if req.headers.get("range").map(String::as_str) == Some("bytes=9999999-") {
                return MockResponse {
                    status: 416,
                    reason: "Range Not Satisfiable",
                    headers: vec![(
                        "Content-Range".into(),
                        format!("bytes */{}", big_clone.len()),
                    )],
                    body: Vec::new(),
                };
            }
            MockResponse {
                status: 200,
                reason: "OK",
                headers: vec![("Content-Type".into(), "video/mp4".into())],
                body: big_clone.clone(),
            }
        });

        let events = Arc::new(Mutex::new(Vec::<VideoProxyRefreshEvent>::new()));
        let events_cb = Arc::clone(&events);
        let proxy = VideoProxyState::new_for_test(
            Some(Arc::new(move |ev| events_cb.lock().unwrap().push(ev))),
            1,
            8,
            true,
        );
        let reg = proxy
            .register(
                upstream.url("/large.mp4"),
                None,
                Some("vid-big".into()),
                None,
            )
            .unwrap();
        let port = proxy.port().unwrap();

        let resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, big_payload);
        assert_eq!(
            captured_referer.lock().unwrap().as_deref(),
            Some(DEFAULT_REFERER)
        );

        let r416 = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=9999999-\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(r416.status, 416);
        assert_eq!(
            r416.headers.get("content-range").map(String::as_str),
            Some(format!("bytes */{}", big_payload.len()).as_str())
        );
        assert!(
            events.lock().unwrap().is_empty(),
            "416 client range error must not fire refresh signal"
        );
    }

    #[test]
    fn bounded_connection_limit_rejects_excess_connections_with_503() {
        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let entered_srv = Arc::clone(&entered);
        let release_srv = Arc::clone(&release);

        let upstream = MockUpstream::start(move |_| {
            entered_srv.store(true, Ordering::Release);
            while !release_srv.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_millis(10));
            }
            MockResponse {
                status: 200,
                reason: "OK",
                headers: vec![("Content-Type".into(), "video/mp4".into())],
                body: b"slow-ok".to_vec(),
            }
        });

        let proxy = VideoProxyState::new_for_test(None, 2, 1, true);
        let reg = proxy
            .register(upstream.url("/slow.mp4"), None, None, None)
            .unwrap();
        let port = proxy.port().unwrap();
        let token = reg.token.clone();

        let first = std::thread::spawn(move || {
            send_raw_http(
                port,
                &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
            )
        });

        // Wait until the first request occupies the sole connection slot.
        for _ in 0..200 {
            if entered.load(Ordering::Acquire) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(entered.load(Ordering::Acquire));

        let second = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(second.status, 503);
        assert!(second.body.is_empty());

        release.store(true, Ordering::Release);
        let first_resp = first.join().unwrap();
        assert_eq!(first_resp.status, 200);
        assert_eq!(first_resp.body, b"slow-ok");
    }

    #[test]
    fn redirect_to_metadata_ip_is_blocked_with_403() {
        let redirector = MockUpstream::start(|_| MockResponse {
            status: 307,
            reason: "Temporary Redirect",
            headers: vec![(
                "Location".into(),
                "http://169.254.169.254/latest/meta-data/".into(),
            )],
            body: Vec::new(),
        });
        let proxy = VideoProxyState::new_for_test(None, 2, 8, true);
        let reg = proxy
            .register(redirector.url("/meta"), None, None, None)
            .unwrap();
        let port = proxy.port().unwrap();

        let resp = send_raw_http(
            port,
            &format!(
                "GET /stream/{} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
                reg.token
            ),
        );
        assert_eq!(resp.status, 403);
        assert!(resp.body.is_empty());
    }
}
