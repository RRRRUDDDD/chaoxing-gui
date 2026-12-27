//! Auto-update: fetch the latest release metadata from GitHub Releases, resolve
//! and enforce SHA256 checksums, detect portable vs NSIS installation mode,
//! stream downloads with throttled progress and phase-locked cancellation, and
//! launch verified NSIS installers with `/UPDATE /P /R`.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The current application version, compiled from Cargo.toml.
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Default GitHub API endpoint for the latest release.
const GITHUB_API_LATEST: &str =
    "https://api.github.com/repos/RRRRUDDDD/chaoxing-gui/releases/latest";

/// Default GitHub Releases web base URL used as a rate-limit-free fallback when
/// `api.github.com` returns HTTP 403/429 or is temporarily unavailable.
const GITHUB_WEB_RELEASES_BASE: &str = "https://github.com/RRRRUDDDD/chaoxing-gui/releases";

/// Default GitHub Releases web page opened for portable builds.
pub const DEFAULT_RELEASE_PAGE_URL: &str =
    "https://github.com/RRRRUDDDD/chaoxing-gui/releases/latest";

/// Minimum and maximum backoff window when GitHub API reports rate limiting.
const MIN_RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(60);
const DEFAULT_RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(600);
/// Escalating persisted backoff ladder for consecutive 403/429 hits:
/// 1st hit -> 1h, 2nd consecutive hit -> 12h (exceeds 6h startup cooldown),
/// 3rd+ consecutive hit -> 24h (spans multiple startup cooldown cycles).
const RATE_LIMIT_BACKOFF_STEPS_SECS: [u64; 3] = [
    60 * 60,      // 1 hour
    12 * 60 * 60, // 12 hours
    24 * 60 * 60, // 24 hours
];
const MAX_RATE_LIMIT_BACKOFF: Duration = Duration::from_secs(24 * 60 * 60);

/// Persistent disk cache filename stored in the preferences directory (sibling
/// of `data/`, never inside `data/` so legacy migration stays unaffected).
pub const UPDATE_CACHE_FILE: &str = "update-cache.json";

/// Upper bound when reading `update-cache.json` from disk.
const MAX_CACHE_BYTES: u64 = 512 * 1024;

/// Cooldown for automatic startup checks before hitting external endpoints again.
const AUTO_CHECK_COOLDOWN_SECS: u64 = 6 * 60 * 60;

/// Short-term debounce window to coalesce duplicate rapid calls.
const CHECK_DEBOUNCE: Duration = Duration::from_secs(10);

/// Allowed prefix for release page URLs opened in the system browser.
const ALLOWED_RELEASE_PAGE_PREFIX: &str = "https://github.com/RRRRUDDDD/chaoxing-gui/releases/";
const ALLOWED_RELEASE_PAGE_PATH_PREFIX: &str = "/RRRRUDDDD/chaoxing-gui/releases/";

/// Allowed prefix for official release asset download URLs.
const ALLOWED_DOWNLOAD_URL_PREFIX: &str =
    "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/";
const ALLOWED_DOWNLOAD_PATH_PREFIX: &str = "/RRRRUDDDD/chaoxing-gui/releases/download/";

/// Maximum number of HTTP redirect hops allowed when downloading update assets.
const MAX_DOWNLOAD_REDIRECTS: usize = 5;

#[cfg(any(test, debug_assertions))]
const ALLOW_LOOPBACK_HTTP: bool = true;
#[cfg(not(any(test, debug_assertions)))]
const ALLOW_LOOPBACK_HTTP: bool = false;

/// Optional environment variable overriding the release metadata endpoint
/// for offline/CI mock testing (strictly disabled in release builds).
pub const UPDATE_ENDPOINT_ENV: &str = "CHAOXING_UPDATE_ENDPOINT";

/// Tauri event name emitted to the main window during update downloads.
pub const PROGRESS_EVENT: &str = "update-download-progress";

/// Streaming download chunk size (64 KiB).
const DOWNLOAD_CHUNK_SIZE: usize = 64 * 1024;

/// Upper bound for release metadata JSON response (2 MiB).
const MAX_METADATA_BYTES: usize = 2 * 1024 * 1024;

/// Upper bound for checksum file response (256 KiB).
const MAX_CHECKSUM_BYTES: usize = 256 * 1024;

/// Minimum interval between consecutive progress events unless percentage advances.
const PROGRESS_THROTTLE: Duration = Duration::from_millis(100);

/// Installation mode detected from the executable directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallMode {
    Portable,
    Nsis,
    Manual,
}

/// Lifecycle phase of an in-flight update installation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdatePhase {
    Idle,
    Downloading,
    Verifying,
    Launching,
}

/// Progress payload pushed to the frontend via `update-download-progress`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
    pub phase: UpdatePhase,
}

/// Outcome returned by `install_update`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum InstallOutcome {
    Launched,
    Cancelled,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// On-disk snapshot persisted to `update-cache.json` so restarts reuse ETag,
/// cooldown state, rate-limit backoff deadlines, and the latest release metadata.
#[derive(Clone, Default, Serialize, serde::Deserialize)]
struct PersistedUpdateCache {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    endpoint: String,
    #[serde(default)]
    etag: Option<String>,
    #[serde(default)]
    checked_at_unix: Option<u64>,
    #[serde(default)]
    rate_limited_until_unix: Option<u64>,
    #[serde(default)]
    rate_limit_streak: u32,
    #[serde(default)]
    latest_release: Option<GitHubRelease>,
    #[serde(default)]
    latest_version: Option<String>,
    #[serde(default)]
    latest_info: Option<UpdateInfo>,
}

/// In-memory & disk-backed cache for GitHub API conditional requests (`ETag`),
/// cooldown snapshots, short-term debounce, and rate-limit backoff so repeated
/// checks and app restarts avoid exhausting the 60 req/hr unauthenticated quota.
#[derive(Default)]
struct ApiCache {
    endpoint: String,
    etag: Option<String>,
    release: Option<GitHubRelease>,
    checked_at_unix: Option<u64>,
    rate_limited_until: Option<Instant>,
    rate_limited_until_unix: Option<u64>,
    rate_limit_streak: u32,
    latest_version: Option<String>,
    latest_info: Option<UpdateInfo>,
    last_check_monotonic: Option<Instant>,
    last_check_endpoint: String,
    last_check_version: String,
    last_check_mode: Option<InstallMode>,
    last_check_result: Option<Option<UpdateInfo>>,
}

impl ApiCache {
    fn from_persisted(persisted: PersistedUpdateCache) -> Self {
        let now_unix = now_unix_secs();
        let (rate_limited_until, rate_limited_until_unix) = match persisted.rate_limited_until_unix
        {
            Some(until_unix) if until_unix > now_unix => {
                let remaining = (until_unix - now_unix).min(MAX_RATE_LIMIT_BACKOFF.as_secs());
                (
                    Some(Instant::now() + Duration::from_secs(remaining)),
                    Some(now_unix.saturating_add(remaining)),
                )
            }
            _ => (None, None),
        };
        // Legacy caches created before `rate_limit_streak` existed only stored
        // `rate_limited_until_unix`; preserve a streak of at least 1 so the next
        // consecutive 403 escalates past the 6h startup cooldown immediately.
        let rate_limit_streak = persisted
            .rate_limit_streak
            .max(u32::from(persisted.rate_limited_until_unix.is_some()));
        Self {
            endpoint: persisted.endpoint,
            etag: persisted.etag,
            release: persisted.latest_release,
            checked_at_unix: persisted.checked_at_unix,
            rate_limited_until,
            rate_limited_until_unix,
            rate_limit_streak,
            latest_version: persisted.latest_version,
            latest_info: persisted.latest_info,
            ..Self::default()
        }
    }

    fn to_persisted(&self) -> PersistedUpdateCache {
        PersistedUpdateCache {
            version: 1,
            endpoint: self.endpoint.clone(),
            etag: self.etag.clone(),
            checked_at_unix: self.checked_at_unix,
            rate_limited_until_unix: self.rate_limited_until_unix,
            rate_limit_streak: self.rate_limit_streak,
            latest_release: self.release.clone(),
            latest_version: self.latest_version.clone(),
            latest_info: self.latest_info.clone(),
        }
    }
}

fn load_persisted_cache(path: &Path) -> ApiCache {
    let Ok(file) = std::fs::File::open(path) else {
        return ApiCache::default();
    };
    let mut bytes = Vec::new();
    if file
        .take(MAX_CACHE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_CACHE_BYTES
    {
        return ApiCache::default();
    }
    match serde_json::from_slice::<PersistedUpdateCache>(&bytes) {
        Ok(persisted) if persisted.version == 1 => ApiCache::from_persisted(persisted),
        _ => ApiCache::default(),
    }
}

/// Shared Tauri-managed state tracking active update downloads, phase locking,
/// cancellation, API cache/rate-limit state, and the most recently checked release.
pub struct UpdaterState {
    pub cancel_flag: Arc<AtomicBool>,
    pub in_progress: AtomicBool,
    phase: Mutex<UpdatePhase>,
    last_checked: Mutex<Option<UpdateInfo>>,
    api_cache: Mutex<ApiCache>,
    cache_path: Option<PathBuf>,
    check_lock: Mutex<()>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdaterState {
    pub fn new() -> Self {
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            in_progress: AtomicBool::new(false),
            phase: Mutex::new(UpdatePhase::Idle),
            last_checked: Mutex::new(None),
            api_cache: Mutex::new(ApiCache::default()),
            cache_path: None,
            check_lock: Mutex::new(()),
        }
    }

    /// Create an `UpdaterState` backed by `<dir>/update-cache.json`, loading any
    /// previously persisted ETag, release snapshot, and rate-limit backoff.
    pub fn new_with_cache_dir(dir: &Path) -> Self {
        let path = dir.join(UPDATE_CACHE_FILE);
        let initial_cache = load_persisted_cache(&path);
        Self {
            cancel_flag: Arc::new(AtomicBool::new(false)),
            in_progress: AtomicBool::new(false),
            phase: Mutex::new(UpdatePhase::Idle),
            last_checked: Mutex::new(initial_cache.latest_info.clone()),
            api_cache: Mutex::new(initial_cache),
            cache_path: Some(path),
            check_lock: Mutex::new(()),
        }
    }

    fn persist_snapshot(&self, snapshot: &PersistedUpdateCache) {
        if let Some(ref path) = self.cache_path {
            let _ = crate::session_store::write_atomic(path, snapshot);
        }
    }

    fn cached_api_entry(&self, endpoint: &str) -> (Option<String>, Option<GitHubRelease>) {
        let guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
        if guard.endpoint != endpoint {
            return (None, None);
        }
        (guard.etag.clone(), guard.release.clone())
    }

    fn store_api_release(&self, endpoint: &str, etag: Option<String>, release: GitHubRelease) {
        let snapshot = {
            let mut guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.endpoint.is_empty() && guard.endpoint != endpoint {
                guard.latest_version = None;
                guard.latest_info = None;
                guard.checked_at_unix = None;
            }
            guard.endpoint = endpoint.to_string();
            guard.etag = etag;
            guard.release = Some(release);
            guard.rate_limited_until = None;
            guard.rate_limited_until_unix = None;
            guard.rate_limit_streak = 0;
            guard.to_persisted()
        };
        self.persist_snapshot(&snapshot);
    }

    fn record_api_not_modified(&self, endpoint: &str, etag: Option<String>) {
        let snapshot = {
            let mut guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
            if guard.endpoint != endpoint {
                return;
            }
            let mut changed = guard.rate_limited_until.is_some()
                || guard.rate_limited_until_unix.is_some()
                || guard.rate_limit_streak > 0;
            if let Some(new_etag) = etag {
                if guard.etag.as_deref() != Some(new_etag.as_str()) {
                    guard.etag = Some(new_etag);
                    changed = true;
                }
            }
            guard.rate_limited_until = None;
            guard.rate_limited_until_unix = None;
            guard.rate_limit_streak = 0;
            if !changed {
                return;
            }
            guard.to_persisted()
        };
        self.persist_snapshot(&snapshot);
    }

    fn mark_api_rate_limited(&self, endpoint: &str, server_hint: Duration) -> (u32, Duration) {
        let (streak, backoff, snapshot) = {
            let mut guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
            if guard.endpoint.is_empty() || guard.endpoint == endpoint {
                guard.endpoint = endpoint.to_string();
            } else {
                guard.endpoint = endpoint.to_string();
                guard.etag = None;
                guard.release = None;
                guard.latest_version = None;
                guard.latest_info = None;
                guard.checked_at_unix = None;
                guard.rate_limit_streak = 0;
            }
            let streak = guard.rate_limit_streak.saturating_add(1);
            let backoff = escalated_rate_limit_backoff(server_hint, streak);
            guard.rate_limit_streak = streak;
            guard.rate_limited_until = Some(Instant::now() + backoff);
            guard.rate_limited_until_unix = Some(now_unix_secs().saturating_add(backoff.as_secs()));
            (streak, backoff, guard.to_persisted())
        };
        self.persist_snapshot(&snapshot);
        (streak, backoff)
    }

    fn api_rate_limit_remaining_secs(&self, endpoint: &str) -> Option<u64> {
        let guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
        if guard.endpoint != endpoint {
            return None;
        }
        guard
            .rate_limited_until
            .and_then(|until| until.checked_duration_since(Instant::now()))
            .filter(|remaining| !remaining.is_zero())
            .map(|remaining| remaining.as_secs().max(1))
    }

    fn record_check_success(
        &self,
        endpoint: &str,
        current_version: &str,
        install_mode: InstallMode,
        latest_version: String,
        info: Option<UpdateInfo>,
    ) {
        let snapshot = {
            let mut guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.endpoint.is_empty() && guard.endpoint != endpoint {
                guard.etag = None;
                guard.release = None;
                guard.rate_limited_until = None;
                guard.rate_limited_until_unix = None;
                guard.rate_limit_streak = 0;
            }
            guard.endpoint = endpoint.to_string();
            guard.checked_at_unix = Some(now_unix_secs());
            guard.latest_version = Some(latest_version);
            if let Some(ref resolved) = info {
                guard.latest_info = Some(resolved.clone());
            } else {
                guard.latest_info = None;
            }
            guard.last_check_monotonic = Some(Instant::now());
            guard.last_check_endpoint = endpoint.to_string();
            guard.last_check_version = current_version.to_string();
            guard.last_check_mode = Some(install_mode);
            guard.last_check_result = Some(info);
            guard.to_persisted()
        };
        self.persist_snapshot(&snapshot);
    }

    fn try_cached_check(
        &self,
        endpoint: &str,
        current_version: &str,
        install_mode: InstallMode,
        force: bool,
        cooldown_secs: u64,
    ) -> Option<(&'static str, Option<UpdateInfo>)> {
        if force {
            return None;
        }
        let guard = self.api_cache.lock().unwrap_or_else(|e| e.into_inner());

        // 1. Short-term in-memory debounce coalesces rapid duplicate calls.
        if let Some(last_at) = guard.last_check_monotonic {
            if last_at.elapsed() < CHECK_DEBOUNCE
                && guard.last_check_endpoint == endpoint
                && guard.last_check_version == current_version
                && guard.last_check_mode == Some(install_mode)
            {
                if let Some(ref cached_result) = guard.last_check_result {
                    return Some(("debounce", cached_result.clone()));
                }
            }
        }

        // 2. Persistent startup cooldown avoids hitting external endpoints on every restart.
        if cooldown_secs > 0 && guard.endpoint == endpoint {
            if let Some(checked_at) = guard.checked_at_unix {
                let now = now_unix_secs();
                if now >= checked_at && now.saturating_sub(checked_at) < cooldown_secs {
                    if let Some(ref latest_ver) = guard.latest_version {
                        if !is_newer(latest_ver, current_version) {
                            return Some(("disk-cache-up-to-date", None));
                        }
                        if let Some(ref info) = guard.latest_info {
                            if info.install_mode == install_mode
                                && (info.install_mode != InstallMode::Nsis
                                    || is_allowed_download_url(&info.download_url))
                            {
                                let mut cloned = info.clone();
                                cloned.current_version = current_version.to_string();
                                return Some(("disk-cache-available", Some(cloned)));
                            }
                        }
                    }
                }
            }
        }

        None
    }

    pub fn current_phase(&self) -> UpdatePhase {
        *self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Request cancellation of an in-flight download. Only takes effect while
    /// in `UpdatePhase::Downloading`; once `Verifying` or `Launching` begins,
    /// cancellation is locked out to avoid installer launch races.
    pub fn request_cancel(&self) -> bool {
        let phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        if *phase == UpdatePhase::Downloading {
            self.cancel_flag.store(true, Ordering::Release);
            true
        } else {
            false
        }
    }

    pub fn record_checked(&self, info: Option<UpdateInfo>) {
        *self.last_checked.lock().unwrap_or_else(|e| e.into_inner()) = info;
    }

    /// Verify that renderer-supplied install parameters strictly match the
    /// host's most recently checked update record, returning the authoritative
    /// `(version, download_url, sha256)` extracted from `last_checked`.
    pub fn resolve_verified_install_target(
        &self,
        version: &str,
        download_url: &str,
        expected_sha256: &str,
    ) -> Result<VerifiedInstallTarget, String> {
        let guard = self.last_checked.lock().unwrap_or_else(|e| e.into_inner());
        let checked = guard
            .as_ref()
            .ok_or_else(|| "未检测到已核验的更新记录，请先检查更新".to_string())?;
        let req_sha256 = normalize_sha256(expected_sha256)
            .ok_or_else(|| "缺少有效的 SHA256 校验值，已拒绝安装未校验文件".to_string())?;
        let checked_sha256 = normalize_sha256(&checked.sha256).ok_or_else(|| {
            "已核验的更新记录缺少有效的 SHA256 校验值，请重新检查更新".to_string()
        })?;
        if checked.install_mode != InstallMode::Nsis {
            return Err("当前更新记录不支持自动覆盖安装，请前往发布页手动下载".to_string());
        }
        if checked.version.trim().is_empty() || !is_allowed_download_url(&checked.download_url) {
            return Err("更新下载地址无效或不受信任".to_string());
        }
        if version != checked.version
            || download_url != checked.download_url
            || req_sha256 != checked_sha256
        {
            return Err("更新安装参数与已核验的更新记录不匹配，已拒绝安装".to_string());
        }
        Ok(VerifiedInstallTarget {
            version: checked.version.clone(),
            download_url: checked.download_url.clone(),
            sha256: checked_sha256,
        })
    }

    /// Return the last checked release page URL if it is a verified GitHub
    /// release URL for this repository, otherwise fall back to the default page.
    pub fn last_release_page_url(&self) -> String {
        let guard = self.last_checked.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some(info) if is_allowed_release_page_url(&info.release_page_url) => {
                info.release_page_url.clone()
            }
            _ => DEFAULT_RELEASE_PAGE_URL.to_string(),
        }
    }

    fn try_begin_download(&self) -> Result<DownloadGuard<'_>, String> {
        if self
            .in_progress
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("更新下载已在进行中".to_string());
        }
        self.cancel_flag.store(false, Ordering::Release);
        *self.phase.lock().unwrap_or_else(|e| e.into_inner()) = UpdatePhase::Downloading;
        Ok(DownloadGuard { state: self })
    }

    /// Atomically lock out cancellation and transition from `Downloading` to
    /// `Verifying`. Returns `Err(())` if cancellation was already requested.
    fn try_enter_verifying(&self) -> Result<(), ()> {
        let mut phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        if self.cancel_flag.load(Ordering::Acquire) {
            return Err(());
        }
        *phase = UpdatePhase::Verifying;
        Ok(())
    }

    fn enter_launching(&self) {
        *self.phase.lock().unwrap_or_else(|e| e.into_inner()) = UpdatePhase::Launching;
    }
}

struct DownloadGuard<'a> {
    state: &'a UpdaterState,
}

impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        *self.state.phase.lock().unwrap_or_else(|e| e.into_inner()) = UpdatePhase::Idle;
        self.state.cancel_flag.store(false, Ordering::Release);
        self.state.in_progress.store(false, Ordering::Release);
    }
}

/// Detect whether the application in `dir` is running as a portable package or
/// an NSIS installation.
///
/// NSIS installations always include `uninstall.exe` (even though they also
/// bundle helper scripts from `portable/`), whereas portable packages ship
/// `Start-Chaoxing.cmd` / `package-manifest.json` without `uninstall.exe`.
pub fn detect_install_mode_in_dir(dir: &Path) -> InstallMode {
    if dir.join("uninstall.exe").is_file() {
        return InstallMode::Nsis;
    }
    if dir.join("Start-Chaoxing.cmd").is_file()
        || dir.join("package-manifest.json").is_file()
        || dir.join(".portable").is_file()
    {
        return InstallMode::Portable;
    }
    InstallMode::Nsis
}

/// Detect the current executable's install mode.
pub fn detect_install_mode() -> InstallMode {
    #[cfg(windows)]
    {
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(detect_install_mode_in_dir))
            .unwrap_or(InstallMode::Nsis)
    }
    #[cfg(not(windows))]
    {
        InstallMode::Manual
    }
}

fn has_no_unsafe_url_chars(url: &str) -> bool {
    !url.is_empty()
        && !url.contains('\\')
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn is_loopback_http_url(parsed: &tauri::Url) -> bool {
    parsed.scheme() == "http"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))
}

fn is_trusted_github_https_host(host: &str) -> bool {
    if host.is_empty() || host.starts_with('.') || host.ends_with('.') || host.contains("..") {
        return false;
    }
    host == "github.com"
        || host.ends_with(".github.com")
        || host == "githubusercontent.com"
        || host.ends_with(".githubusercontent.com")
}

/// Check whether a URL is safe to open as a GitHub Releases page.
pub fn is_allowed_release_page_url(url: &str) -> bool {
    if !has_no_unsafe_url_chars(url) || !url.starts_with(ALLOWED_RELEASE_PAGE_PREFIX) {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.host_str() == Some("github.com")
        && parsed.port().is_none()
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.path().starts_with(ALLOWED_RELEASE_PAGE_PATH_PREFIX)
}

fn is_dot_segment(seg: &str) -> bool {
    let lower = seg.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "." | ".." | "%2e" | "%2e." | ".%2e" | "%2e%2e"
    )
}

fn is_allowed_download_url_with_policy(url: &str, allow_loopback: bool) -> bool {
    if !has_no_unsafe_url_chars(url) {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if parsed.scheme() == "https" {
        if parsed.host_str() != Some("github.com") || parsed.port().is_some() {
            return false;
        }
        let path = parsed.path();
        if !url.starts_with(ALLOWED_DOWNLOAD_URL_PREFIX)
            || !path.starts_with(ALLOWED_DOWNLOAD_PATH_PREFIX)
        {
            return false;
        }
        let raw_after_prefix = &url[ALLOWED_DOWNLOAD_URL_PREFIX.len()..];
        let raw_path = raw_after_prefix
            .split(['?', '#'])
            .next()
            .unwrap_or(raw_after_prefix);
        if raw_path.is_empty() || raw_path.split('/').any(is_dot_segment) {
            return false;
        }
        let remainder = &path[ALLOWED_DOWNLOAD_PATH_PREFIX.len()..];
        return !remainder.is_empty() && !remainder.split('/').any(is_dot_segment);
    }
    allow_loopback && is_loopback_http_url(&parsed)
}

fn is_allowed_redirect_target_url_with_policy(url: &str, allow_loopback: bool) -> bool {
    if !has_no_unsafe_url_chars(url) {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if parsed.scheme() == "https" {
        return parsed.port().is_none()
            && parsed.host_str().is_some_and(is_trusted_github_https_host);
    }
    allow_loopback && is_loopback_http_url(&parsed)
}

fn is_allowed_download_url(url: &str) -> bool {
    is_allowed_download_url_with_policy(url, ALLOW_LOOPBACK_HTTP)
}

fn resolve_update_endpoint_policy(env_override: Option<&str>, allow_override: bool) -> String {
    if allow_override {
        if let Some(value) = env_override {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    GITHUB_API_LATEST.to_string()
}

/// Resolve the update metadata endpoint. Release builds always use the official
/// GitHub Releases API URL; `CHAOXING_UPDATE_ENDPOINT` is only honored in test
/// and debug builds.
pub fn resolve_update_endpoint() -> String {
    #[cfg(any(test, debug_assertions))]
    {
        let env_val = std::env::var(UPDATE_ENDPOINT_ENV).ok();
        resolve_update_endpoint_policy(env_val.as_deref(), true)
    }
    #[cfg(not(any(test, debug_assertions)))]
    {
        resolve_update_endpoint_policy(None, false)
    }
}

/// A simple semver comparison: parse "major.minor.patch" and compare numerically.
/// Pre-release / build metadata segments are ignored for simplicity.
fn parse_semver(version: &str) -> Option<(u32, u32, u32)> {
    let clean = version.strip_prefix('v').unwrap_or(version);
    let mut parts = clean.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    let patch_str = parts.next().unwrap_or("0");
    let patch_raw = patch_str
        .split_once(['-', '+'])
        .map(|(p, _)| p)
        .unwrap_or(patch_str);
    let patch: u32 = patch_raw.parse().ok()?;
    Some((major, minor, patch))
}

/// Returns true if `latest` is strictly newer than `current`.
fn is_newer(latest: &str, current: &str) -> bool {
    let current = parse_semver(current).unwrap_or((0, 0, 0));
    let latest = parse_semver(latest).unwrap_or((0, 0, 0));
    latest > current
}

/// Strip a leading 'v' (e.g. "v1.3.0" -> "1.3.0") used by GitHub release tags.
fn normalize_tag(tag: &str) -> &str {
    tag.strip_prefix('v').unwrap_or(tag)
}

fn is_valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn normalize_sha256(value: &str) -> Option<String> {
    let trimmed = value.trim();
    is_valid_sha256(trimmed).then(|| trimmed.to_ascii_lowercase())
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn sanitize_filename_segment(input: &str) -> String {
    let cleaned: String = input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

/// Parse an expected SHA256 hex digest for `asset_name` from either a dedicated
/// `.sha256` sidecar file (`allow_bare_hash = true`) or a multi-line
/// `SHA256SUMS.txt` manifest (`allow_bare_hash = false`).
fn parse_sha256_for_asset(
    content: &str,
    asset_name: &str,
    allow_bare_hash: bool,
) -> Option<String> {
    let text = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut bare_fallback: Option<String> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let Some(hash_token) = parts.next() else {
            continue;
        };
        let Some(normalized) = normalize_sha256(hash_token) else {
            continue;
        };
        let remainder = parts.next().map(str::trim).unwrap_or("");
        if remainder.is_empty() {
            if allow_bare_hash && bare_fallback.is_none() {
                bare_fallback = Some(normalized);
            }
            continue;
        }
        let cleaned_name = remainder
            .trim_start_matches('*')
            .trim_start_matches("./")
            .trim_start_matches(".\\");
        let leaf = cleaned_name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(cleaned_name);
        if leaf.eq_ignore_ascii_case(asset_name) {
            return Some(normalized);
        }
    }

    bare_fallback
}

/// Shape of the GitHub releases API response, only the fields we use.
#[derive(Clone, Serialize, serde::Deserialize)]
struct GitHubRelease {
    #[serde(rename = "tag_name")]
    tag: String,
    #[serde(default, rename = "html_url")]
    html_url: Option<String>,
    #[serde(default, rename = "prerelease")]
    _prerelease: bool,
    #[serde(default, rename = "draft")]
    _draft: bool,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Clone, Serialize, serde::Deserialize)]
struct GitHubAsset {
    name: String,
    #[serde(rename = "browser_download_url")]
    browser_download_url: String,
    size: u64,
}

/// Shape of `chaoxing-gui-artifacts-<version>-windows-x64.json` attached to each
/// GitHub Release, used by the web fallback when `api.github.com` is rate-limited.
#[derive(serde::Deserialize)]
struct ReleaseArtifactManifest {
    #[serde(default)]
    artifacts: Vec<ReleaseArtifactEntry>,
}

#[derive(serde::Deserialize)]
struct ReleaseArtifactEntry {
    name: String,
    #[serde(default)]
    bytes: u64,
    #[serde(default)]
    sha256: String,
}

/// Authoritative update installation target extracted from the host's
/// `UpdaterState::last_checked` record after strict match verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedInstallTarget {
    pub version: String,
    pub download_url: String,
    pub sha256: String,
}

/// What the frontend receives from `check_update`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// The latest version tag without leading 'v', e.g. "1.5.0".
    pub version: String,
    /// The currently running application version.
    pub current_version: String,
    /// The release notes / changelog body.
    pub notes: String,
    /// Download URL for the NSIS installer (`chaoxing-gui-setup-*.exe`).
    pub download_url: String,
    /// File size in bytes.
    pub size: u64,
    /// Expected lowercase hex SHA256 digest of the installer.
    pub sha256: String,
    /// Detected installation mode (`"portable"` or `"nsis"`).
    pub install_mode: InstallMode,
    /// Release web page URL (used directly by portable builds).
    pub release_page_url: String,
}

fn updater_agent_with_redirects(max_redirects: u32) -> Result<ureq::Agent, String> {
    let tls_connector =
        native_tls::TlsConnector::new().map_err(|e| format!("初始化 TLS 后端失败: {e}"))?;
    Ok(ureq::AgentBuilder::new()
        .tls_connector(Arc::new(tls_connector))
        .redirects(max_redirects)
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent(&format!("chaoxing-gui/{CURRENT_VERSION}"))
        .build())
}

fn updater_agent() -> Result<ureq::Agent, String> {
    updater_agent_with_redirects(MAX_DOWNLOAD_REDIRECTS as u32)
}

fn resolve_redirect_url(current_url: &str, location: &str) -> Result<String, String> {
    let location = location.trim();
    if !has_no_unsafe_url_chars(location) {
        return Err("更新下载重定向地址无效".to_string());
    }
    let base = tauri::Url::parse(current_url).map_err(|_| "更新下载地址无效".to_string())?;
    let next = base
        .join(location)
        .map_err(|_| "更新下载重定向地址无效".to_string())?;
    Ok(next.into())
}

fn get_with_validated_redirects(
    initial_url: &str,
    accept: Option<&str>,
    allow_loopback: bool,
    err_prefix: &str,
) -> Result<ureq::Response, String> {
    let initial_is_https = initial_url.starts_with("https://");
    let redirect_allow_loopback = allow_loopback && !initial_is_https;
    let agent = updater_agent_with_redirects(0)?;
    let mut current_url = initial_url.to_string();

    for hop in 0..=MAX_DOWNLOAD_REDIRECTS {
        let mut req = agent.get(&current_url);
        if let Some(accept_header) = accept {
            req = req.set("Accept", accept_header);
        }
        let resp = req.call().map_err(|e| format!("{err_prefix}: {e}"))?;
        let status = resp.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_DOWNLOAD_REDIRECTS {
                return Err(format!("{err_prefix}: 重定向次数过多"));
            }
            let location = resp
                .header("location")
                .ok_or_else(|| "更新下载重定向缺少目标地址".to_string())?;
            let next_url = resolve_redirect_url(&current_url, location)?;
            if !is_allowed_redirect_target_url_with_policy(&next_url, redirect_allow_loopback) {
                return Err("更新下载重定向目标不受信任".to_string());
            }
            current_url = next_url;
            continue;
        }

        let final_url = resp.get_url();
        if !is_allowed_redirect_target_url_with_policy(final_url, redirect_allow_loopback) {
            return Err("更新下载终址不受信任".to_string());
        }
        return Ok(resp);
    }

    Err(format!("{err_prefix}: 重定向次数过多"))
}

fn get_validated_download(
    initial_url: &str,
    allow_loopback: bool,
    err_prefix: &str,
) -> Result<ureq::Response, String> {
    if !is_allowed_download_url_with_policy(initial_url, allow_loopback) {
        return Err("更新下载地址无效或不受信任".to_string());
    }
    get_with_validated_redirects(initial_url, None, allow_loopback, err_prefix)
}

fn read_bounded_string(mut reader: impl Read, max_bytes: usize) -> Result<String, String> {
    let mut buf = Vec::new();
    reader
        .by_ref()
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取响应内容失败: {e}"))?;
    if buf.len() > max_bytes {
        return Err("更新服务器响应体超出大小限制".to_string());
    }
    String::from_utf8(buf).map_err(|e| format!("更新响应编码错误: {e}"))
}

fn find_checksum_asset<'a>(
    assets: &'a [GitHubAsset],
    installer_name: &str,
) -> Option<(&'a GitHubAsset, bool)> {
    let sidecar_name = format!("{installer_name}.sha256");
    if let Some(asset) = assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(&sidecar_name))
    {
        return Some((asset, true));
    }
    assets
        .iter()
        .find(|a| {
            a.name.eq_ignore_ascii_case("SHA256SUMS.txt")
                || a.name.eq_ignore_ascii_case("SHA256SUMS")
        })
        .map(|a| (a, false))
}

fn fetch_expected_sha256(assets: &[GitHubAsset], installer_name: &str) -> Result<String, String> {
    let Some((checksum_asset, allow_bare_hash)) = find_checksum_asset(assets, installer_name)
    else {
        return Err(format!(
            "更新校验信息缺失：未找到 {installer_name}.sha256 或 SHA256SUMS.txt，已拒绝未校验安装包"
        ));
    };

    if !is_allowed_download_url(&checksum_asset.browser_download_url) {
        return Err("更新校验文件地址不受信任".to_string());
    }

    let response = get_validated_download(
        &checksum_asset.browser_download_url,
        ALLOW_LOOPBACK_HTTP,
        "下载 SHA256 校验文件失败",
    )?;
    if response.status() != 200 {
        return Err(format!(
            "下载 SHA256 校验文件失败: HTTP {}",
            response.status()
        ));
    }

    let body = read_bounded_string(response.into_reader(), MAX_CHECKSUM_BYTES)?;
    parse_sha256_for_asset(&body, installer_name, allow_bare_hash).ok_or_else(|| {
        format!(
            "SHA256 校验文件 {} 中未包含有效的 {installer_name} 摘要，已拒绝未校验安装包",
            checksum_asset.name
        )
    })
}

/// Fetch the latest release info from the configured endpoint. Returns
/// `Ok(None)` when the current version is already up-to-date.
pub fn fetch_latest(
    state: &crate::BackendState,
    updater_state: &UpdaterState,
) -> Result<Option<UpdateInfo>, String> {
    fetch_latest_with_force(state, updater_state, false)
}

fn resolve_web_releases_base(endpoint: &str) -> Option<&'static str> {
    (endpoint == GITHUB_API_LATEST).then_some(GITHUB_WEB_RELEASES_BASE)
}

/// Fetch the latest release info with optional `force` bypass of the startup
/// cooldown. Even when `force == true`, persisted `ETag` (`If-None-Match`) and
/// rate-limit backoff deadlines are honored.
pub fn fetch_latest_with_force(
    state: &crate::BackendState,
    updater_state: &UpdaterState,
    force: bool,
) -> Result<Option<UpdateInfo>, String> {
    let endpoint = resolve_update_endpoint();
    let fallback_base = resolve_web_releases_base(&endpoint);
    let install_mode = detect_install_mode();
    let result = fetch_latest_checked(
        &endpoint,
        fallback_base,
        CURRENT_VERSION,
        install_mode,
        updater_state,
        force,
        AUTO_CHECK_COOLDOWN_SECS,
        |line| {
            state.host_log(line);
        },
    )?;
    updater_state.record_checked(result.clone());
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
fn fetch_latest_checked<F>(
    endpoint: &str,
    web_releases_base: Option<&str>,
    current_version: &str,
    install_mode: InstallMode,
    updater_state: &UpdaterState,
    force: bool,
    cooldown_secs: u64,
    mut log: F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    let _check_guard = updater_state
        .check_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some((source, cached)) = updater_state.try_cached_check(
        endpoint,
        current_version,
        install_mode,
        force,
        cooldown_secs,
    ) {
        log(&format!(
            "[updater] reusing cached update check ({source}; version={})",
            cached
                .as_ref()
                .map(|info| info.version.as_str())
                .unwrap_or("up-to-date")
        ));
        return Ok(cached);
    }
    fetch_latest_with_fallback(
        endpoint,
        web_releases_base,
        current_version,
        install_mode,
        Some(updater_state),
        log,
    )
}

#[cfg(test)]
fn fetch_latest_from_endpoint<F>(
    endpoint: &str,
    current_version: &str,
    install_mode: InstallMode,
    log: F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    fetch_latest_with_fallback(endpoint, None, current_version, install_mode, None, log)
}

enum ApiFetchError {
    FallbackEligible(String),
    Fatal(String),
}

fn escalated_rate_limit_backoff(server_hint: Duration, consecutive_hits: u32) -> Duration {
    let idx = consecutive_hits
        .saturating_sub(1)
        .min((RATE_LIMIT_BACKOFF_STEPS_SECS.len() - 1) as u32) as usize;
    let step = Duration::from_secs(RATE_LIMIT_BACKOFF_STEPS_SECS[idx]);
    server_hint
        .max(step)
        .clamp(MIN_RATE_LIMIT_BACKOFF, MAX_RATE_LIMIT_BACKOFF)
}

fn parse_rate_limit_backoff(response: &ureq::Response) -> Duration {
    if let Some(retry_after) = response
        .header("retry-after")
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        return Duration::from_secs(retry_after)
            .clamp(MIN_RATE_LIMIT_BACKOFF, MAX_RATE_LIMIT_BACKOFF);
    }
    if let Some(reset_epoch) = response
        .header("x-ratelimit-reset")
        .and_then(|v| v.trim().parse::<u64>().ok())
    {
        if let Ok(now_epoch) = SystemTime::now().duration_since(UNIX_EPOCH) {
            if reset_epoch > now_epoch.as_secs() {
                let delta = reset_epoch - now_epoch.as_secs();
                return Duration::from_secs(delta)
                    .clamp(MIN_RATE_LIMIT_BACKOFF, MAX_RATE_LIMIT_BACKOFF);
            }
        }
    }
    DEFAULT_RATE_LIMIT_BACKOFF
}

fn fetch_release_from_api<F>(
    agent: &ureq::Agent,
    endpoint: &str,
    updater_state: Option<&UpdaterState>,
    log: &mut F,
) -> Result<GitHubRelease, ApiFetchError>
where
    F: FnMut(&str),
{
    let cached = updater_state.map(|s| s.cached_api_entry(endpoint));
    let mut request = agent
        .get(endpoint)
        .set("Accept", "application/vnd.github+json")
        .set("X-GitHub-Api-Version", "2022-11-28");

    if let Some((Some(ref etag), Some(_))) = cached {
        request = request.set("If-None-Match", etag);
    }

    match request.call() {
        Ok(response) => {
            if response.status() == 304 {
                let response_etag = response
                    .header("etag")
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
                if let Some((_, Some(release))) = cached {
                    if let Some(state) = updater_state {
                        state.record_api_not_modified(endpoint, response_etag);
                    }
                    log("[updater] GitHub API returned 304 Not Modified; reusing cached metadata");
                    return Ok(release);
                }
                return Err(ApiFetchError::FallbackEligible(
                    "更新服务器返回 304 但缺少本地缓存".to_string(),
                ));
            }
            if response.status() != 200 {
                return Err(ApiFetchError::Fatal(format!(
                    "更新服务器返回错误: HTTP {}",
                    response.status()
                )));
            }
            let etag = response
                .header("etag")
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
            let body = read_bounded_string(response.into_reader(), MAX_METADATA_BYTES)
                .map_err(ApiFetchError::Fatal)?;
            let release: GitHubRelease = serde_json::from_str(&body)
                .map_err(|e| ApiFetchError::Fatal(format!("更新响应格式错误: {e}")))?;
            if let Some(state) = updater_state {
                state.store_api_release(endpoint, etag, release.clone());
            }
            Ok(release)
        }
        Err(ureq::Error::Status(status, response)) => {
            if status == 403 || status == 429 {
                let remaining_zero = response
                    .header("x-ratelimit-remaining")
                    .map(str::trim)
                    .is_some_and(|v| v == "0");
                let server_hint = parse_rate_limit_backoff(&response);
                if let Some(state) = updater_state {
                    let (streak, backoff) = state.mark_api_rate_limited(endpoint, server_hint);
                    log(&format!(
                        "[updater] GitHub API rate-limited (HTTP {status}; streak={streak}, backoff={}s)",
                        backoff.as_secs()
                    ));
                }
                let message = if remaining_zero || status == 429 {
                    format!("GitHub API 触发频率限制 (HTTP {status})")
                } else {
                    format!("更新服务器拒绝访问 (HTTP {status}，可能触发了频率限制)")
                };
                Err(ApiFetchError::FallbackEligible(message))
            } else if status >= 500 {
                Err(ApiFetchError::FallbackEligible(format!(
                    "更新服务器返回错误: HTTP {status}"
                )))
            } else {
                Err(ApiFetchError::Fatal(format!(
                    "更新服务器返回错误: HTTP {status}"
                )))
            }
        }
        Err(ureq::Error::Transport(e)) => Err(ApiFetchError::FallbackEligible(format!(
            "无法连接到更新服务器: {e}"
        ))),
    }
}

fn is_setup_installer_name(name: &str) -> bool {
    name.starts_with("chaoxing-gui-setup-") && name.ends_with(".exe")
}

fn build_update_info_from_release<F>(
    release: GitHubRelease,
    current_version: &str,
    install_mode: InstallMode,
    log: &mut F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    let latest_version = normalize_tag(&release.tag).to_string();
    log(&format!(
        "[updater] latest release: {latest_version} (mode: {install_mode:?})"
    ));

    if !is_newer(&latest_version, current_version) {
        log(&format!(
            "[updater] current version {current_version} is up-to-date"
        ));
        return Ok(None);
    }

    let release_page_url = release
        .html_url
        .filter(|url| !url.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELEASE_PAGE_URL.to_string());
    let notes = release.body.unwrap_or_default();

    let installer = release
        .assets
        .iter()
        .find(|asset| is_setup_installer_name(&asset.name));

    match (install_mode, installer) {
        (InstallMode::Manual, _) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url: String::new(),
            size: 0,
            sha256: String::new(),
            install_mode,
            release_page_url,
        })),
        (InstallMode::Portable, Some(asset)) => {
            let sha256 = fetch_expected_sha256(&release.assets, &asset.name).unwrap_or_default();
            Ok(Some(UpdateInfo {
                version: latest_version,
                current_version: current_version.to_string(),
                notes,
                download_url: asset.browser_download_url.clone(),
                size: asset.size,
                sha256,
                install_mode,
                release_page_url,
            }))
        }
        (InstallMode::Portable, None) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url: String::new(),
            size: 0,
            sha256: String::new(),
            install_mode,
            release_page_url,
        })),
        (InstallMode::Nsis, None) => {
            log(&format!(
                "[updater] release {latest_version} has no setup installer asset"
            ));
            Err(format!(
                "更新资产缺失：版本 {latest_version} 未提供 Windows 安装程序"
            ))
        }
        (InstallMode::Nsis, Some(asset)) => {
            if !is_allowed_download_url(&asset.browser_download_url) {
                return Err("更新下载地址无效或不受信任".to_string());
            }
            let sha256 = fetch_expected_sha256(&release.assets, &asset.name)?;
            Ok(Some(UpdateInfo {
                version: latest_version,
                current_version: current_version.to_string(),
                notes,
                download_url: asset.browser_download_url.clone(),
                size: asset.size,
                sha256,
                install_mode,
                release_page_url,
            }))
        }
    }
}

fn extract_tag_from_release_url(url: &str) -> Option<String> {
    let (_, after) = url.split_once("/releases/tag/")?;
    let tag = after.split(['?', '#', '/']).next().unwrap_or("").trim();
    if tag.is_empty() || tag.chars().any(|c| c.is_whitespace() || c.is_control()) {
        None
    } else {
        Some(tag.to_string())
    }
}

fn extract_tag_from_release_html(html: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let mut rest = html;
    while let Some(pos) = rest.find(marker) {
        let after = &rest[pos + marker.len()..];
        let tag_end = after
            .find(|c: char| {
                matches!(
                    c,
                    '"' | '\'' | '?' | '#' | '/' | '<' | '>' | ' ' | '\n' | '\r'
                )
            })
            .unwrap_or(after.len());
        let candidate = after[..tag_end].trim();
        if parse_semver(candidate).is_some() {
            return Some(candidate.to_string());
        }
        rest = after;
    }
    None
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

fn extract_html_attr(tag_attrs: &str, attr_name: &str) -> Option<String> {
    let bytes = tag_attrs.as_bytes();
    let needle = attr_name.as_bytes();
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        let boundary_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
        if boundary_ok && bytes[i..i + needle.len()].eq_ignore_ascii_case(needle) {
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() {
                    return None;
                }
                if bytes[j] == b'"' || bytes[j] == b'\'' {
                    let quote = bytes[j];
                    let start = j + 1;
                    let mut end = start;
                    while end < bytes.len() && bytes[end] != quote {
                        end += 1;
                    }
                    return Some(tag_attrs[start..end].to_string());
                } else {
                    let start = j;
                    let mut end = start;
                    while end < bytes.len()
                        && !bytes[end].is_ascii_whitespace()
                        && bytes[end] != b'>'
                    {
                        end += 1;
                    }
                    return Some(tag_attrs[start..end].to_string());
                }
            }
        }
        i += 1;
    }
    None
}

fn has_css_class(tag_attrs: &str, target_class: &str) -> bool {
    extract_html_attr(tag_attrs, "class")
        .is_some_and(|classes| classes.split_whitespace().any(|c| c == target_class))
}

fn extract_markdown_body_inner_html(html: &str) -> Option<&str> {
    let mut search_from = 0;
    while let Some(rel_pos) = find_ascii_case_insensitive(&html[search_from..], "<div") {
        let div_start = search_from + rel_pos;
        let after_div = div_start + 4;
        let next_byte = html.as_bytes().get(after_div).copied();
        if !matches!(next_byte, Some(b' ' | b'\t' | b'\n' | b'\r' | b'>')) {
            search_from = after_div;
            continue;
        }
        let rel_gt = html[after_div..].find('>')?;
        let attrs = &html[after_div..after_div + rel_gt];
        let content_start = after_div + rel_gt + 1;
        if !has_css_class(attrs, "markdown-body") {
            search_from = content_start;
            continue;
        }

        // Track balanced nested <div> ... </div> tags to extract the complete release body.
        let mut depth: usize = 1;
        let mut cursor = content_start;
        while cursor < html.len() {
            let Some(rel_lt) = html[cursor..].find('<') else {
                break;
            };
            let lt = cursor + rel_lt;
            let tail = &html[lt..];
            let tail_bytes = tail.as_bytes();
            if tail_bytes
                .get(..5)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"</div"))
            {
                let next = tail_bytes.get(5).copied();
                if matches!(next, Some(b' ' | b'\t' | b'\n' | b'\r' | b'>')) {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&html[content_start..lt]);
                    }
                }
            } else if tail_bytes
                .get(..4)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"<div"))
            {
                let next = tail_bytes.get(4).copied();
                if matches!(next, Some(b' ' | b'\t' | b'\n' | b'\r' | b'>')) {
                    if let Some(gt) = tail.find('>') {
                        let self_closing = tail[..gt].trim_end().ends_with('/');
                        if !self_closing {
                            depth += 1;
                        }
                        cursor = lt + gt + 1;
                        continue;
                    }
                }
            }
            cursor = lt + 1;
        }
        return None;
    }
    None
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after_amp = &rest[amp + 1..];
        if let Some(semi) = after_amp.find(';').filter(|&idx| idx > 0 && idx <= 12) {
            let entity = &after_amp[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" | "#39" | "#x27" | "#X27" => Some('\''),
                "nbsp" => Some(' '),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &after_amp[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after_amp;
    }
    out.push_str(rest);
    out
}

#[derive(Clone, Copy)]
enum HtmlListKind {
    Unordered,
    Ordered(usize),
}

fn push_text_collapsed(target: &mut String, text: &str, preserve_whitespace: bool) {
    let decoded = decode_html_entities(text);
    if preserve_whitespace {
        target.push_str(&decoded);
        return;
    }
    let mut prev_space = target.ends_with([' ', '\n', '\t']) || target.is_empty();
    for ch in decoded.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                target.push(' ');
                prev_space = true;
            }
        } else {
            target.push(ch);
            prev_space = false;
        }
    }
}

fn ensure_newline(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

fn ensure_blank_line(out: &mut String) {
    if out.is_empty() {
        return;
    }
    if !out.ends_with('\n') {
        out.push_str("\n\n");
    } else if !out.ends_with("\n\n") {
        out.push('\n');
    }
}

fn resolve_release_href(raw_href: &str) -> Option<String> {
    let href = decode_html_entities(raw_href.trim());
    if href.starts_with("https://") || href.starts_with("http://") {
        Some(href)
    } else if href.starts_with('/') && !href.starts_with("//") {
        Some(format!("https://github.com{href}"))
    } else {
        None
    }
}

/// Convert GitHub's rendered `<div class="markdown-body">` HTML fragment back
/// into clean Markdown so the frontend Markdown renderer displays consistent
/// formatting even when falling back from `api.github.com`.
fn html_to_markdown(html: &str) -> String {
    let mut out = String::new();
    let mut in_pre = false;
    let mut in_blockquote: usize = 0;
    let mut skip_tag: Option<(&'static str, usize)> = None;
    let mut list_stack: Vec<HtmlListKind> = Vec::new();
    let mut active_link: Option<(Option<String>, String)> = None;
    let mut cursor = 0;

    while cursor < html.len() {
        let Some(rel_lt) = html[cursor..].find('<') else {
            if skip_tag.is_none() {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                push_text_collapsed(target, &html[cursor..], in_pre);
            }
            break;
        };

        if rel_lt > 0 && skip_tag.is_none() {
            let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
            push_text_collapsed(target, &html[cursor..cursor + rel_lt], in_pre);
        }

        let tag_start = cursor + rel_lt;
        let Some(rel_gt) = html[tag_start..].find('>') else {
            break;
        };
        let raw_tag = html[tag_start + 1..tag_start + rel_gt].trim();
        cursor = tag_start + rel_gt + 1;

        if raw_tag.is_empty() || raw_tag.starts_with('!') || raw_tag.starts_with('?') {
            continue;
        }

        let is_closing = raw_tag.starts_with('/');
        let self_closing = !is_closing && raw_tag.ends_with('/');
        let tag_body = raw_tag.trim_start_matches('/').trim_end_matches('/').trim();
        let mut split = tag_body.splitn(2, |c: char| c.is_ascii_whitespace());
        let tag_name = split.next().unwrap_or("").to_ascii_lowercase();
        let attrs = split.next().unwrap_or("");

        if let Some((skipped, depth)) = skip_tag.as_mut() {
            if tag_name == *skipped && !self_closing {
                if is_closing {
                    *depth = depth.saturating_sub(1);
                    if *depth == 0 {
                        skip_tag = None;
                    }
                } else {
                    *depth += 1;
                }
            }
            continue;
        }

        if !is_closing {
            let start_skip = match tag_name.as_str() {
                "svg" => Some("svg"),
                "script" => Some("script"),
                "style" => Some("style"),
                "a" if has_css_class(attrs, "anchor") => Some("a"),
                _ => None,
            };
            if let Some(name) = start_skip {
                if !self_closing {
                    skip_tag = Some((name, 1));
                }
                continue;
            }
        }

        match tag_name.as_str() {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                if !is_closing {
                    let level = tag_name.as_bytes()[1].saturating_sub(b'0') as usize;
                    ensure_blank_line(&mut out);
                    for _ in 0..level {
                        out.push('#');
                    }
                    out.push(' ');
                } else {
                    ensure_blank_line(&mut out);
                }
            }
            "p" => {
                if !is_closing {
                    if in_blockquote > 0 {
                        if !out.ends_with("> ") {
                            ensure_newline(&mut out);
                            out.push_str("> ");
                        }
                    } else if list_stack.is_empty() {
                        ensure_blank_line(&mut out);
                    } else if !(out.ends_with("- ") || out.ends_with(". ")) {
                        ensure_newline(&mut out);
                    }
                } else if in_blockquote > 0 || !list_stack.is_empty() {
                    ensure_newline(&mut out);
                } else {
                    ensure_blank_line(&mut out);
                }
            }
            "br" => {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                target.push('\n');
            }
            "hr" => {
                ensure_blank_line(&mut out);
                out.push_str("---\n\n");
            }
            "ul" => {
                if !is_closing {
                    ensure_newline(&mut out);
                    list_stack.push(HtmlListKind::Unordered);
                } else {
                    list_stack.pop();
                    if list_stack.is_empty() {
                        ensure_blank_line(&mut out);
                    }
                }
            }
            "ol" => {
                if !is_closing {
                    ensure_newline(&mut out);
                    list_stack.push(HtmlListKind::Ordered(0));
                } else {
                    list_stack.pop();
                    if list_stack.is_empty() {
                        ensure_blank_line(&mut out);
                    }
                }
            }
            "li" => {
                if !is_closing {
                    ensure_newline(&mut out);
                    let indent = "  ".repeat(list_stack.len().saturating_sub(1));
                    out.push_str(&indent);
                    match list_stack.last_mut() {
                        Some(HtmlListKind::Ordered(n)) => {
                            *n += 1;
                            out.push_str(&format!("{n}. "));
                        }
                        _ => out.push_str("- "),
                    }
                } else {
                    ensure_newline(&mut out);
                }
            }
            "blockquote" => {
                if !is_closing {
                    in_blockquote += 1;
                    ensure_blank_line(&mut out);
                    out.push_str("> ");
                } else {
                    in_blockquote = in_blockquote.saturating_sub(1);
                    ensure_blank_line(&mut out);
                }
            }
            "pre" => {
                if !is_closing {
                    ensure_blank_line(&mut out);
                    out.push_str("```\n");
                    in_pre = true;
                } else {
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str("```\n\n");
                    in_pre = false;
                }
            }
            "code" if !in_pre => {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                target.push('`');
            }
            "strong" | "b" if !in_pre => {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                target.push_str("**");
            }
            "em" | "i" if !in_pre => {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                target.push('*');
            }
            "del" | "s" if !in_pre => {
                let target = active_link.as_mut().map(|(_, buf)| buf).unwrap_or(&mut out);
                target.push_str("~~");
            }
            "a" if !in_pre => {
                if !is_closing {
                    let href =
                        extract_html_attr(attrs, "href").and_then(|raw| resolve_release_href(&raw));
                    active_link = Some((href, String::new()));
                } else if let Some((href, text)) = active_link.take() {
                    let label = text.trim();
                    match (href, label.is_empty()) {
                        (Some(url), false) if label == url => out.push_str(&url),
                        (Some(url), false) => out.push_str(&format!("[{label}]({url})")),
                        (Some(url), true) => out.push_str(&url),
                        (None, false) => out.push_str(label),
                        (None, true) => {}
                    }
                }
            }
            _ => {}
        }
    }

    if let Some((_, text)) = active_link {
        out.push_str(text.trim());
    }

    let mut normalized = String::with_capacity(out.len());
    let mut consecutive_blank = 0usize;
    for raw_line in out.lines() {
        let line = raw_line.trim_end();
        if line.is_empty() {
            consecutive_blank += 1;
            if consecutive_blank <= 1 && !normalized.is_empty() {
                normalized.push('\n');
            }
        } else {
            consecutive_blank = 0;
            normalized.push_str(line);
            normalized.push('\n');
        }
    }
    normalized.trim().to_string()
}

fn extract_release_notes_from_html(html: &str) -> String {
    extract_markdown_body_inner_html(html)
        .map(html_to_markdown)
        .unwrap_or_default()
}

/// Parse the Windows NSIS setup installer filename and SHA256 digest from a
/// `SHA256SUMS.txt` file when `api.github.com` asset listing is unavailable.
fn parse_installer_from_sha256sums(content: &str) -> Option<(String, String)> {
    let text = content.strip_prefix('\u{feff}').unwrap_or(content);
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let Some(hash_token) = parts.next() else {
            continue;
        };
        let Some(normalized_hash) = normalize_sha256(hash_token) else {
            continue;
        };
        let remainder = parts.next().map(str::trim).unwrap_or("");
        if remainder.is_empty() {
            continue;
        }
        let cleaned_name = remainder
            .trim_start_matches('*')
            .trim_start_matches("./")
            .trim_start_matches(".\\");
        let leaf = cleaned_name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(cleaned_name);
        if is_setup_installer_name(leaf) {
            return Some((leaf.to_string(), normalized_hash));
        }
    }
    None
}

fn fetch_installer_asset_from_web_release(
    download_base: &str,
    version: &str,
) -> Option<(String, u64, String)> {
    // 1. Prefer the structured artifact manifest which includes exact file size and SHA256.
    let manifest_url = format!("{download_base}/chaoxing-gui-artifacts-{version}-windows-x64.json");
    if is_allowed_download_url(&manifest_url) {
        if let Ok(resp) =
            get_validated_download(&manifest_url, ALLOW_LOOPBACK_HTTP, "下载更新清单失败")
        {
            if resp.status() == 200 {
                if let Ok(body) = read_bounded_string(resp.into_reader(), MAX_CHECKSUM_BYTES) {
                    if let Ok(manifest) = serde_json::from_str::<ReleaseArtifactManifest>(&body) {
                        if let Some(entry) = manifest
                            .artifacts
                            .into_iter()
                            .find(|a| is_setup_installer_name(&a.name))
                        {
                            if let Some(sha256) = normalize_sha256(&entry.sha256) {
                                let url = format!("{download_base}/{}", entry.name);
                                if is_allowed_download_url(&url) {
                                    return Some((url, entry.bytes, sha256));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Fallback to SHA256SUMS.txt for older releases without the JSON manifest.
    let sums_url = format!("{download_base}/SHA256SUMS.txt");
    if is_allowed_download_url(&sums_url) {
        if let Ok(resp) = get_validated_download(&sums_url, ALLOW_LOOPBACK_HTTP, "下载校验文件失败")
        {
            if resp.status() == 200 {
                if let Ok(body) = read_bounded_string(resp.into_reader(), MAX_CHECKSUM_BYTES) {
                    if let Some((name, sha256)) = parse_installer_from_sha256sums(&body) {
                        let url = format!("{download_base}/{name}");
                        if is_allowed_download_url(&url) {
                            return Some((url, 0, sha256));
                        }
                    }
                }
            }
        }
    }

    None
}

fn fetch_latest_from_web_releases<F>(
    web_releases_base: &str,
    current_version: &str,
    install_mode: InstallMode,
    log: &mut F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    let latest_url = format!("{}/latest", web_releases_base.trim_end_matches('/'));
    if !is_allowed_redirect_target_url_with_policy(&latest_url, ALLOW_LOOPBACK_HTTP) {
        return Err("备用更新通道地址不受信任".to_string());
    }
    let response = get_with_validated_redirects(
        &latest_url,
        Some("text/html,application/xhtml+xml"),
        ALLOW_LOOPBACK_HTTP,
        "备用更新通道请求失败",
    )?;

    if response.status() != 200 {
        return Err(format!("备用更新通道返回错误: HTTP {}", response.status()));
    }

    let final_url = response.get_url().to_string();
    let html = read_bounded_string(response.into_reader(), MAX_METADATA_BYTES)?;
    let tag = extract_tag_from_release_url(&final_url)
        .or_else(|| extract_tag_from_release_html(&html))
        .ok_or_else(|| "无法从发布页面解析最新版本号".to_string())?;

    let latest_version = normalize_tag(&tag).to_string();
    log(&format!(
        "[updater] latest release via web fallback: {latest_version} (mode: {install_mode:?})"
    ));

    if !is_newer(&latest_version, current_version) {
        log(&format!(
            "[updater] current version {current_version} is up-to-date (web fallback)"
        ));
        return Ok(None);
    }

    let base = web_releases_base.trim_end_matches('/');
    let release_page_url = if is_allowed_release_page_url(&final_url) {
        final_url
    } else {
        format!("{base}/tag/{tag}")
    };
    let notes = extract_release_notes_from_html(&html);
    let download_base = format!("{base}/download/{tag}");
    let resolved_installer =
        fetch_installer_asset_from_web_release(&download_base, &latest_version);

    match (install_mode, resolved_installer) {
        (InstallMode::Manual, _) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url: String::new(),
            size: 0,
            sha256: String::new(),
            install_mode,
            release_page_url,
        })),
        (InstallMode::Portable, Some((download_url, size, sha256))) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url,
            size,
            sha256,
            install_mode,
            release_page_url,
        })),
        (InstallMode::Portable, None) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url: String::new(),
            size: 0,
            sha256: String::new(),
            install_mode,
            release_page_url,
        })),
        (InstallMode::Nsis, Some((download_url, size, sha256))) => Ok(Some(UpdateInfo {
            version: latest_version,
            current_version: current_version.to_string(),
            notes,
            download_url,
            size,
            sha256,
            install_mode,
            release_page_url,
        })),
        (InstallMode::Nsis, None) => Err(format!(
            "更新校验信息缺失：版本 {latest_version} 未找到有效的 Windows 安装程序或 SHA256 摘要，已拒绝未校验安装包"
        )),
    }
}

fn fetch_latest_with_fallback<F>(
    endpoint: &str,
    web_releases_base: Option<&str>,
    current_version: &str,
    install_mode: InstallMode,
    updater_state: Option<&UpdaterState>,
    mut log: F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    let agent = updater_agent()?;

    if let Some(base) = web_releases_base {
        if let Some(remaining_secs) =
            updater_state.and_then(|s| s.api_rate_limit_remaining_secs(endpoint))
        {
            log(&format!(
                "[updater] GitHub API is in persisted rate-limit backoff ({remaining_secs}s remaining); using web release fallback"
            ));
            let result =
                fetch_latest_from_web_releases(base, current_version, install_mode, &mut log)?;
            if let Some(state) = updater_state {
                let latest_ver = result
                    .as_ref()
                    .map(|info| info.version.clone())
                    .unwrap_or_else(|| current_version.to_string());
                state.record_check_success(
                    endpoint,
                    current_version,
                    install_mode,
                    latest_ver,
                    result.clone(),
                );
            }
            return Ok(result);
        }
    }

    match fetch_release_from_api(&agent, endpoint, updater_state, &mut log) {
        Ok(release) => {
            let latest_ver = normalize_tag(&release.tag).to_string();
            let result =
                build_update_info_from_release(release, current_version, install_mode, &mut log)?;
            if let Some(state) = updater_state {
                state.record_check_success(
                    endpoint,
                    current_version,
                    install_mode,
                    latest_ver,
                    result.clone(),
                );
            }
            Ok(result)
        }
        Err(ApiFetchError::Fatal(msg)) => Err(msg),
        Err(ApiFetchError::FallbackEligible(api_err)) => {
            let Some(base) = web_releases_base else {
                return Err(api_err);
            };
            log(&format!(
                "[updater] primary API check failed ({api_err}); falling back to web release page"
            ));
            let result =
                fetch_latest_from_web_releases(base, current_version, install_mode, &mut log)
                    .map_err(|fallback_err| {
                        format!("{api_err}；备用更新通道也失败: {fallback_err}")
                    })?;
            if let Some(state) = updater_state {
                let latest_ver = result
                    .as_ref()
                    .map(|info| info.version.clone())
                    .unwrap_or_else(|| current_version.to_string());
                state.record_check_success(
                    endpoint,
                    current_version,
                    install_mode,
                    latest_ver,
                    result.clone(),
                );
            }
            Ok(result)
        }
    }
}

/// Download the installer with streaming SHA256 verification and progress
/// events, then relaunch the verified NSIS package with `/UPDATE /P /R`.
pub fn perform_install<P>(
    state: &crate::BackendState,
    updater_state: &UpdaterState,
    download_url: &str,
    version: &str,
    expected_sha256: &str,
    on_progress: P,
) -> Result<InstallOutcome, String>
where
    P: FnMut(UpdateProgress),
{
    match detect_install_mode() {
        InstallMode::Portable => {
            return Err(
                "当前为便携版，不支持自动覆盖安装，请前往发布页手动下载新版压缩包".to_string(),
            );
        }
        InstallMode::Manual => {
            return Err("当前平台不支持应用内自动覆盖安装，请前往发布页下载新版安装包".to_string());
        }
        InstallMode::Nsis => {}
    }

    let instance = state
        .instance_id
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let temp_dir = std::env::temp_dir();

    perform_install_with_hooks(
        updater_state,
        &temp_dir,
        &instance,
        download_url,
        version,
        expected_sha256,
        |line| state.host_log(line),
        on_progress,
        launch_nsis_installer,
    )
}

#[allow(clippy::too_many_arguments)]
fn perform_install_with_hooks<L, P, R>(
    updater_state: &UpdaterState,
    work_dir: &Path,
    instance_id: &str,
    download_url: &str,
    version: &str,
    expected_sha256: &str,
    mut log: L,
    mut on_progress: P,
    launcher: R,
) -> Result<InstallOutcome, String>
where
    L: FnMut(&str),
    P: FnMut(UpdateProgress),
    R: FnOnce(&Path) -> Result<(), String>,
{
    let verified =
        updater_state.resolve_verified_install_target(version, download_url, expected_sha256)?;

    let _guard = updater_state.try_begin_download()?;
    log(&format!(
        "[updater] downloading installer from {}",
        verified.download_url
    ));

    let safe_version = sanitize_filename_segment(&verified.version);
    let safe_instance = sanitize_filename_segment(instance_id);
    let part_path: PathBuf = work_dir.join(format!(
        "chaoxing-gui-setup-{safe_version}-{safe_instance}.exe.part"
    ));
    let final_path: PathBuf = work_dir.join(format!(
        "chaoxing-gui-setup-{safe_version}-{safe_instance}.exe"
    ));
    let _ = std::fs::remove_file(&part_path);
    let _ = std::fs::remove_file(&final_path);

    let resp = get_validated_download(
        &verified.download_url,
        ALLOW_LOOPBACK_HTTP,
        "下载更新文件失败",
    )?;

    if resp.status() != 200 {
        return Err(format!("下载更新文件失败: HTTP {}", resp.status()));
    }

    if updater_state.cancel_flag.load(Ordering::Acquire) {
        log("[updater] download cancelled before reading body");
        return Ok(InstallOutcome::Cancelled);
    }

    let total: u64 = resp
        .header("Content-Length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);

    on_progress(UpdateProgress {
        downloaded: 0,
        total,
        percent: 0,
        phase: UpdatePhase::Downloading,
    });

    let mut file =
        std::fs::File::create(&part_path).map_err(|e| format!("无法创建临时文件: {e}"))?;
    let mut reader = resp.into_reader();
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; DOWNLOAD_CHUNK_SIZE];
    let mut downloaded: u64 = 0;
    let mut last_percent: u8 = 0;
    let mut last_emit = Instant::now();

    loop {
        if updater_state.cancel_flag.load(Ordering::Acquire) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            log("[updater] download cancelled by user; temporary file removed");
            return Ok(InstallOutcome::Cancelled);
        }

        let read_bytes = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                if updater_state.cancel_flag.load(Ordering::Acquire) {
                    log("[updater] download cancelled during read; temporary file removed");
                    return Ok(InstallOutcome::Cancelled);
                }
                return Err(format!("读取下载流失败: {e}"));
            }
        };

        if let Err(e) = file.write_all(&buf[..read_bytes]) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            return Err(format!("写入下载文件失败: {e}"));
        }
        hasher.update(&buf[..read_bytes]);
        downloaded = downloaded.saturating_add(read_bytes as u64);

        if updater_state.cancel_flag.load(Ordering::Acquire) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            log("[updater] download cancelled after chunk; temporary file removed");
            return Ok(InstallOutcome::Cancelled);
        }

        let percent = compute_percent(downloaded, total);
        let now = Instant::now();
        if now.duration_since(last_emit) >= PROGRESS_THROTTLE
            || (total > 0 && percent > last_percent)
        {
            on_progress(UpdateProgress {
                downloaded,
                total,
                percent,
                phase: UpdatePhase::Downloading,
            });
            last_emit = now;
            last_percent = percent;
        }
    }

    if let Err(e) = file.flush() {
        drop(file);
        let _ = std::fs::remove_file(&part_path);
        return Err(format!("刷新下载文件失败: {e}"));
    }
    drop(file);

    // Lock out cancellation atomically before entering verification.
    if updater_state.try_enter_verifying().is_err() {
        let _ = std::fs::remove_file(&part_path);
        log("[updater] download cancelled before verification; temporary file removed");
        return Ok(InstallOutcome::Cancelled);
    }

    let final_total = total.max(downloaded);
    on_progress(UpdateProgress {
        downloaded,
        total: final_total,
        percent: 100,
        phase: UpdatePhase::Verifying,
    });

    let actual_sha256 = hex_lower(&hasher.finalize());
    if actual_sha256 != verified.sha256 {
        let _ = std::fs::remove_file(&part_path);
        log(&format!(
            "[updater] SHA256 mismatch: expected {}, actual {actual_sha256}",
            verified.sha256
        ));
        return Err(format!(
            "安装包 SHA256 校验失败，已删除临时文件（预期 {}，实际 {actual_sha256}）",
            verified.sha256
        ));
    }

    if let Err(e) = std::fs::rename(&part_path, &final_path) {
        let _ = std::fs::remove_file(&part_path);
        return Err(format!("准备安装程序失败: {e}"));
    }

    log(&format!(
        "[updater] SHA256 verified ({actual_sha256}); installer ready at {}",
        final_path.display()
    ));

    updater_state.enter_launching();
    on_progress(UpdateProgress {
        downloaded,
        total: final_total,
        percent: 100,
        phase: UpdatePhase::Launching,
    });

    if let Err(e) = launcher(&final_path) {
        let _ = std::fs::remove_file(&final_path);
        return Err(e);
    }

    log("[updater] installer launched, exiting host");
    Ok(InstallOutcome::Launched)
}

fn compute_percent(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        return 0;
    }
    ((downloaded.saturating_mul(100)) / total).min(100) as u8
}

fn launch_nsis_installer(path: &Path) -> Result<(), String> {
    let installer_str = path
        .to_str()
        .ok_or_else(|| String::from("临时路径包含非法字符"))?;

    // Launch the NSIS installer with /UPDATE /P /R
    // /UPDATE  – suppress the reinstall page, proceed in-place upgrade
    // /P       – passive mode (progress bar, no prompts)
    // /R       – restart the app after install
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;

        std::process::Command::new(installer_str)
            .args(["/UPDATE", "/P", "/R"])
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("无法启动安装程序: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = installer_str;
        Err(String::from("自动更新仅在 Windows 平台上可用"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicUsize;

    struct MockResponse {
        status: u16,
        content_type: &'static str,
        body: Vec<u8>,
        headers: Vec<(String, String)>,
        chunk_delay: Duration,
        chunk_size: usize,
    }

    impl MockResponse {
        fn json(body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: 200,
                content_type: "application/json",
                body: body.into(),
                headers: Vec::new(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn html(body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: 200,
                content_type: "text/html; charset=utf-8",
                body: body.into(),
                headers: Vec::new(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn text(body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: 200,
                content_type: "text/plain; charset=utf-8",
                body: body.into(),
                headers: Vec::new(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn binary(body: Vec<u8>) -> Self {
            Self {
                status: 200,
                content_type: "application/octet-stream",
                body,
                headers: Vec::new(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn status(code: u16, body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: code,
                content_type: "text/plain",
                body: body.into(),
                headers: Vec::new(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn redirect(location: impl Into<String>) -> Self {
            Self {
                status: 302,
                content_type: "text/plain",
                body: Vec::new(),
                headers: vec![("Location".to_string(), location.into())],
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
            self.headers.push((name.into(), value.into()));
            self
        }

        fn with_streaming(mut self, chunk_size: usize, chunk_delay: Duration) -> Self {
            self.chunk_size = chunk_size;
            self.chunk_delay = chunk_delay;
            self
        }
    }

    struct MockServer {
        base_url: String,
        stop: Arc<AtomicBool>,
        requests: Arc<AtomicUsize>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl MockServer {
        fn start(routes: HashMap<String, MockResponse>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
            listener
                .set_nonblocking(true)
                .expect("set nonblocking listener");
            let addr = listener.local_addr().expect("mock server addr");
            let stop = Arc::new(AtomicBool::new(false));
            let requests = Arc::new(AtomicUsize::new(0));
            let stop_thread = stop.clone();
            let requests_thread = requests.clone();
            let routes = Arc::new(routes);

            let handle = std::thread::spawn(move || {
                while !stop_thread.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let routes = routes.clone();
                            let stop_conn = stop_thread.clone();
                            let requests_conn = requests_thread.clone();
                            std::thread::spawn(move || {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                                let mut reader = BufReader::new(stream.try_clone().unwrap());
                                let mut request_line = String::new();
                                if reader.read_line(&mut request_line).is_err() {
                                    return;
                                }
                                let mut if_none_match: Option<String> = None;
                                // Drain request headers
                                let mut header_line = String::new();
                                loop {
                                    header_line.clear();
                                    match reader.read_line(&mut header_line) {
                                        Ok(0) | Err(_) => break,
                                        Ok(_) if header_line == "\r\n" || header_line == "\n" => {
                                            break
                                        }
                                        Ok(_) => {
                                            if let Some((name, val)) = header_line.split_once(':') {
                                                if name.trim().eq_ignore_ascii_case("if-none-match")
                                                {
                                                    if_none_match = Some(val.trim().to_string());
                                                }
                                            }
                                        }
                                    }
                                }
                                requests_conn.fetch_add(1, Ordering::Relaxed);
                                let path = request_line
                                    .split_whitespace()
                                    .nth(1)
                                    .unwrap_or("/")
                                    .to_string();
                                let mut stream = stream;
                                let Some(resp) = routes.get(&path) else {
                                    let _ = write!(
                                        stream,
                                        "HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nnot found"
                                    );
                                    return;
                                };
                                let matched_etag = if_none_match.as_deref().is_some_and(|inm| {
                                    resp.headers.iter().any(|(k, v)| {
                                        k.eq_ignore_ascii_case("etag") && v.trim() == inm
                                    })
                                });
                                if resp.status == 200 && matched_etag {
                                    let _ = write!(
                                        stream,
                                        "HTTP/1.1 304 Not Modified\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                    );
                                    let _ = stream.flush();
                                    return;
                                }
                                let reason = match resp.status {
                                    200 => "OK",
                                    302 => "Found",
                                    304 => "Not Modified",
                                    403 => "Forbidden",
                                    404 => "Not Found",
                                    429 => "Too Many Requests",
                                    500 => "Internal Server Error",
                                    _ => "Error",
                                };
                                let mut header = format!(
                                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n",
                                    resp.status,
                                    reason,
                                    resp.content_type,
                                    resp.body.len()
                                );
                                for (k, v) in &resp.headers {
                                    header.push_str(&format!("{k}: {v}\r\n"));
                                }
                                header.push_str("Connection: close\r\n\r\n");
                                if stream.write_all(header.as_bytes()).is_err() {
                                    return;
                                }
                                if resp.chunk_size > 0 {
                                    for chunk in resp.body.chunks(resp.chunk_size) {
                                        if stop_conn.load(Ordering::Acquire) {
                                            break;
                                        }
                                        if stream.write_all(chunk).is_err() {
                                            break;
                                        }
                                        let _ = stream.flush();
                                        if !resp.chunk_delay.is_zero() {
                                            std::thread::sleep(resp.chunk_delay);
                                        }
                                    }
                                } else {
                                    let _ = stream.write_all(&resp.body);
                                    let _ = stream.flush();
                                }
                            });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                base_url: format!("http://127.0.0.1:{}", addr.port()),
                stop,
                requests,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("{}{}", self.base_url, path)
        }

        fn request_count(&self) -> usize {
            self.requests.load(Ordering::Relaxed)
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "chaoxing-updater-test-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create test temp dir");
        dir
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(data);
        hex_lower(&hasher.finalize())
    }

    fn checked_nsis_info(version: &str, download_url: String, sha256: String) -> UpdateInfo {
        UpdateInfo {
            version: version.to_string(),
            current_version: CURRENT_VERSION.to_string(),
            notes: String::new(),
            download_url,
            size: 0,
            sha256,
            install_mode: InstallMode::Nsis,
            release_page_url: format!(
                "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v{version}"
            ),
        }
    }

    #[test]
    fn parse_semver_extracts_triple() {
        assert_eq!(parse_semver("1.3.0"), Some((1, 3, 0)));
        assert_eq!(parse_semver("v1.3.0"), Some((1, 3, 0)));
        assert_eq!(parse_semver("2.0.1"), Some((2, 0, 1)));
        assert_eq!(parse_semver("1.3.0-beta.1"), Some((1, 3, 0)));
        assert_eq!(parse_semver("invalid"), None);
        assert_eq!(parse_semver(""), None);
    }

    #[test]
    fn is_newer_compares_semver() {
        assert!(is_newer("1.3.1", "1.3.0"));
        assert!(is_newer("1.4.0", "1.3.0"));
        assert!(is_newer("2.0.0", "1.9.9"));
        assert!(!is_newer("1.3.0", "1.3.0"));
        assert!(!is_newer("1.2.9", "1.3.0"));
        assert!(!is_newer("1.3.0-beta.1", "1.3.0"));
    }

    #[test]
    fn normalize_tag_strips_v_prefix() {
        assert_eq!(normalize_tag("v1.3.0"), "1.3.0");
        assert_eq!(normalize_tag("1.3.0"), "1.3.0");
    }

    #[test]
    fn parse_sha256_supports_sidecar_and_sha256sums() {
        let digest = "a".repeat(64);
        let other = "b".repeat(64);
        let name = "chaoxing-gui-setup-2.0.0-windows-x64.exe";

        // Bare hash allowed for sidecar
        assert_eq!(
            parse_sha256_for_asset(&format!("{digest}\n"), name, true),
            Some(digest.clone())
        );
        // Bare hash rejected for SHA256SUMS.txt
        assert_eq!(
            parse_sha256_for_asset(&format!("{digest}\n"), name, false),
            None
        );
        // Multi-line SHA256SUMS.txt with GNU binary '*' prefix and uppercase hex
        let sums = format!(
            "\u{feff}# checksums\n{other}  chaoxing-gui-portable-2.0.0-windows-x64.zip\n{}  *./{name}\n",
            digest.to_ascii_uppercase()
        );
        assert_eq!(parse_sha256_for_asset(&sums, name, false), Some(digest));
    }

    #[test]
    fn detect_install_mode_distinguishes_portable_and_nsis() {
        let portable_dir = unique_temp_dir("portable");
        std::fs::write(portable_dir.join("Start-Chaoxing.cmd"), b"@echo off\r\n").unwrap();
        assert_eq!(
            detect_install_mode_in_dir(&portable_dir),
            InstallMode::Portable
        );

        // NSIS installs also bundle Start-Chaoxing.cmd, but include uninstall.exe
        let nsis_dir = unique_temp_dir("nsis");
        std::fs::write(nsis_dir.join("Start-Chaoxing.cmd"), b"@echo off\r\n").unwrap();
        std::fs::write(nsis_dir.join("uninstall.exe"), b"MZ").unwrap();
        assert_eq!(detect_install_mode_in_dir(&nsis_dir), InstallMode::Nsis);

        // Plain directory defaults to NSIS
        let plain_dir = unique_temp_dir("plain");
        assert_eq!(detect_install_mode_in_dir(&plain_dir), InstallMode::Nsis);

        let _ = std::fs::remove_dir_all(&portable_dir);
        let _ = std::fs::remove_dir_all(&nsis_dir);
        let _ = std::fs::remove_dir_all(&plain_dir);
    }

    #[test]
    fn manual_mode_returns_release_page_without_windows_installer() {
        let mut routes = HashMap::new();
        routes.insert(
            "/latest".to_string(),
            MockResponse::json(
                serde_json::json!({
                    "tag_name": "v9.9.9",
                    "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.9",
                    "body": "cross-platform release",
                    "assets": []
                })
                .to_string(),
            ),
        );
        let server = MockServer::start(routes);
        let info = fetch_latest_from_endpoint(
            &server.url("/latest"),
            "1.0.0",
            InstallMode::Manual,
            |_| {},
        )
        .expect("manual mode should not require a Windows NSIS asset")
        .expect("newer release should be reported");
        assert_eq!(info.version, "9.9.9");
        assert_eq!(info.install_mode, InstallMode::Manual);
        assert!(info.download_url.is_empty());
        assert_eq!(info.size, 0);
        assert_eq!(
            info.release_page_url,
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.9"
        );
    }

    #[test]
    fn mock_fetch_latest_up_to_date_and_network_error() {
        let mut routes = HashMap::new();
        routes.insert(
            "/latest".to_string(),
            MockResponse::json(
                serde_json::json!({
                    "tag_name": format!("v{CURRENT_VERSION}"),
                    "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.4.0",
                    "body": "current release",
                    "assets": []
                })
                .to_string(),
            ),
        );
        routes.insert(
            "/error".to_string(),
            MockResponse::status(500, "internal error"),
        );
        let server = MockServer::start(routes);

        let up_to_date = fetch_latest_from_endpoint(
            &server.url("/latest"),
            CURRENT_VERSION,
            InstallMode::Nsis,
            |_| {},
        )
        .expect("up-to-date check succeeds");
        assert!(up_to_date.is_none());

        let err = fetch_latest_from_endpoint(
            &server.url("/error"),
            CURRENT_VERSION,
            InstallMode::Nsis,
            |_| {},
        )
        .expect_err("500 response should error");
        assert!(
            err.contains("HTTP 500") || err.contains("无法连接"),
            "{err}"
        );

        // Unreachable port produces network error
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let unused_port = closed.local_addr().unwrap().port();
        drop(closed);
        let net_err = fetch_latest_from_endpoint(
            &format!("http://127.0.0.1:{unused_port}/latest"),
            CURRENT_VERSION,
            InstallMode::Nsis,
            |_| {},
        )
        .expect_err("closed port should fail");
        assert!(net_err.contains("无法连接"), "{net_err}");
    }

    #[test]
    fn mock_fetch_latest_resolves_sha256_and_portable_mode() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let payload = b"fake-nsis-installer-payload".to_vec();
        let expected_hash = sha256_hex(&payload);

        // Spin up a server for SHA256SUMS.txt first so we know its exact URL
        let mut sums_routes = HashMap::new();
        sums_routes.insert(
            "/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        sums_routes.insert(
            format!("/{installer_name}"),
            MockResponse::binary(payload.clone()),
        );
        let asset_server = MockServer::start(sums_routes);

        let release_json = serde_json::json!({
            "tag_name": "v9.9.0",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0",
            "body": "## 9.9.0 更新日志\n- 新增 SHA256 校验",
            "assets": [
                {
                    "name": installer_name,
                    "browser_download_url": asset_server.url(&format!("/{installer_name}")),
                    "size": payload.len()
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": asset_server.url("/SHA256SUMS.txt"),
                    "size": 128
                }
            ]
        })
        .to_string();

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json),
        );
        let api_server = MockServer::start(api_routes);

        // NSIS mode gets full UpdateInfo with parsed SHA256
        let nsis_info = fetch_latest_from_endpoint(
            &api_server.url("/releases/latest"),
            "1.4.0",
            InstallMode::Nsis,
            |_| {},
        )
        .expect("nsis fetch ok")
        .expect("update available");
        assert_eq!(nsis_info.version, "9.9.0");
        assert_eq!(nsis_info.sha256, expected_hash);
        assert_eq!(nsis_info.install_mode, InstallMode::Nsis);
        assert_eq!(
            nsis_info.release_page_url,
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0"
        );
        assert!(nsis_info.notes.contains("新增 SHA256 校验"));

        // Portable mode reports installMode == Portable and releasePageUrl
        let portable_info = fetch_latest_from_endpoint(
            &api_server.url("/releases/latest"),
            "1.4.0",
            InstallMode::Portable,
            |_| {},
        )
        .expect("portable fetch ok")
        .expect("update available");
        assert_eq!(portable_info.install_mode, InstallMode::Portable);
        assert_eq!(
            portable_info.release_page_url,
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0"
        );
    }

    #[test]
    fn mock_fetch_latest_rejects_missing_sha256_for_nsis() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let release_json = serde_json::json!({
            "tag_name": "v9.9.0",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0",
            "body": "no checksum asset",
            "assets": [
                {
                    "name": installer_name,
                    "browser_download_url": "http://127.0.0.1:9999/setup.exe",
                    "size": 1024
                }
            ]
        })
        .to_string();

        let mut routes = HashMap::new();
        routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json),
        );
        let server = MockServer::start(routes);

        let err = fetch_latest_from_endpoint(
            &server.url("/releases/latest"),
            "1.4.0",
            InstallMode::Nsis,
            |_| {},
        )
        .expect_err("missing sha256 must be rejected for NSIS");
        assert!(err.contains("SHA256"), "{err}");
    }

    #[test]
    fn mock_install_succeeds_with_matching_sha256_and_locks_cancel_after_download() {
        let payload = vec![0x5Au8; 192 * 1024]; // 192 KiB -> multiple 64 KiB chunks
        let expected_hash = sha256_hex(&payload);
        let mut routes = HashMap::new();
        routes.insert(
            "/setup.exe".to_string(),
            MockResponse::binary(payload.clone()),
        );
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-ok");
        let updater_state = UpdaterState::new();
        let download_url = server.url("/setup.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            download_url.clone(),
            expected_hash.clone(),
        )));
        let mut observed_phases = Vec::new();
        let mut cancel_in_verifying = None;
        let mut cancel_in_launching = None;
        let mut launched_path = None;

        let outcome = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst1",
            &download_url,
            "9.9.0",
            &expected_hash,
            |_| {},
            |progress| {
                observed_phases.push(progress.phase);
                if progress.phase == UpdatePhase::Verifying {
                    cancel_in_verifying = Some(updater_state.request_cancel());
                } else if progress.phase == UpdatePhase::Launching {
                    cancel_in_launching = Some(updater_state.request_cancel());
                }
            },
            |path| {
                assert!(path.is_file(), "verified installer file must exist");
                assert_eq!(std::fs::read(path).unwrap(), payload);
                launched_path = Some(path.to_path_buf());
                Ok(())
            },
        )
        .expect("verified install should succeed");

        assert_eq!(outcome, InstallOutcome::Launched);
        assert!(observed_phases.contains(&UpdatePhase::Downloading));
        assert!(observed_phases.contains(&UpdatePhase::Verifying));
        assert!(observed_phases.contains(&UpdatePhase::Launching));
        assert_eq!(cancel_in_verifying, Some(false));
        assert_eq!(cancel_in_launching, Some(false));
        assert!(launched_path.is_some());
        assert_eq!(updater_state.current_phase(), UpdatePhase::Idle);
        assert!(!updater_state.in_progress.load(Ordering::Acquire));

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn mock_install_rejects_tampered_or_missing_sha256_and_cleans_temp_file() {
        let payload = b"tampered-binary-content".to_vec();
        let wrong_hash = "0".repeat(64);
        let mut routes = HashMap::new();
        routes.insert("/setup.exe".to_string(), MockResponse::binary(payload));
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-bad-hash");
        let updater_state = UpdaterState::new();
        let download_url = server.url("/setup.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            download_url.clone(),
            wrong_hash.clone(),
        )));
        let mut launcher_called = false;

        // 1. Missing/invalid SHA256 rejected before download
        let missing_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-empty",
            &download_url,
            "9.9.0",
            "",
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("empty sha256 must fail");
        assert!(missing_err.contains("SHA256"), "{missing_err}");
        assert!(!launcher_called);

        // 2. Tampered binary fails SHA256 verification and cleans up temporary files
        let mismatch_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-tamper",
            &download_url,
            "9.9.0",
            &wrong_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("mismatched sha256 must fail");
        assert!(mismatch_err.contains("校验失败"), "{mismatch_err}");
        assert!(!launcher_called);

        let leftover: Vec<_> = std::fs::read_dir(&work_dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftover.is_empty(),
            "temp files must be deleted after SHA256 failure, found: {leftover:?}"
        );
        assert_eq!(updater_state.current_phase(), UpdatePhase::Idle);

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn mock_install_cancels_mid_download_and_cleans_temp_file() {
        let payload = vec![0x33u8; 512 * 1024]; // 512 KiB streamed in 32 KiB chunks
        let expected_hash = sha256_hex(&payload);
        let mut routes = HashMap::new();
        routes.insert(
            "/slow-setup.exe".to_string(),
            MockResponse::binary(payload).with_streaming(32 * 1024, Duration::from_millis(15)),
        );
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-cancel");
        let updater_state = UpdaterState::new();
        let download_url = server.url("/slow-setup.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            download_url.clone(),
            expected_hash.clone(),
        )));
        let mut cancelled_once = false;
        let mut launcher_called = false;

        let outcome = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-cancel",
            &download_url,
            "9.9.0",
            &expected_hash,
            |_| {},
            |progress| {
                if !cancelled_once && progress.downloaded > 0 {
                    cancelled_once = updater_state.request_cancel();
                }
            },
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect("cancellation should return Ok(Cancelled)");

        assert!(
            cancelled_once,
            "request_cancel should succeed during download"
        );
        assert_eq!(outcome, InstallOutcome::Cancelled);
        assert!(!launcher_called);

        let leftover: Vec<_> = std::fs::read_dir(&work_dir)
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftover.is_empty(),
            "temp files must be deleted after cancel, found: {leftover:?}"
        );
        assert_eq!(updater_state.current_phase(), UpdatePhase::Idle);

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn release_page_url_allowlist_and_state_fallback() {
        let state = UpdaterState::new();
        assert_eq!(state.last_release_page_url(), DEFAULT_RELEASE_PAGE_URL);

        assert!(is_allowed_release_page_url(
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.5.0"
        ));
        assert!(!is_allowed_release_page_url(
            "https://evil.example/releases/tag/v1.5.0"
        ));
        assert!(!is_allowed_release_page_url(
            "file:///C:/Windows/System32/cmd.exe"
        ));
    }

    #[test]
    fn resolve_update_endpoint_honors_env_override() {
        let prev = std::env::var_os(UPDATE_ENDPOINT_ENV);
        std::env::set_var(
            UPDATE_ENDPOINT_ENV,
            " http://127.0.0.1:18080/releases/latest ",
        );
        assert_eq!(
            resolve_update_endpoint(),
            "http://127.0.0.1:18080/releases/latest"
        );
        std::env::remove_var(UPDATE_ENDPOINT_ENV);
        assert_eq!(resolve_update_endpoint(), GITHUB_API_LATEST);
        if let Some(value) = prev {
            std::env::set_var(UPDATE_ENDPOINT_ENV, value);
        }
    }

    #[test]
    fn updater_agent_configures_https_tls_backend() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind dummy https listener");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.write_all(b"not-a-tls-server\r\n");
            }
        });

        let agent = updater_agent().expect("updater_agent should initialize native-tls");
        let err = agent
            .get(&format!("https://127.0.0.1:{port}/"))
            .call()
            .expect_err("non-TLS server must fail TLS handshake");
        let _ = handle.join();

        match err {
            ureq::Error::Transport(transport) => {
                assert_ne!(
                    transport.kind(),
                    ureq::ErrorKind::UnknownScheme,
                    "HTTPS must use configured TLS backend instead of NoTlsConfig: {transport}"
                );
            }
            other => panic!("expected TLS transport error, got {other:?}"),
        }
    }

    #[test]
    fn mock_fetch_latest_falls_back_to_web_release_on_api_403_and_backs_off() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "c".repeat(64);

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::status(403, r#"{"message":"API rate limit exceeded"}"#)
                .with_header("X-RateLimit-Remaining", "0")
                .with_header("Retry-After", "300"),
        );
        let api_server = MockServer::start(api_routes);

        let release_html = r##"<!doctype html><html><body>
            <div data-pjax="true" class="markdown-body my-3">
                <h2><a class="anchor" href="#whats-changed"><svg><g><path d="M0"></path></g></svg></a>更新内容</h2>
                <ul>
                    <li>支持 <strong>Markdown</strong> 更新日志 &amp; <code>ETag</code> 缓存</li>
                    <li>查看 <a href="/RRRRUDDDD/chaoxing-gui/pull/42">#42</a></li>
                </ul>
                <div class="highlight"><pre><code>echo hello</code></pre></div>
            </div>
        </body></html>"##;

        let artifact_manifest = serde_json::json!({
            "version": "9.9.0",
            "artifacts": [
                {
                    "name": installer_name,
                    "bytes": 42_000_000u64,
                    "sha256": expected_hash
                }
            ]
        })
        .to_string();

        let mut web_routes = HashMap::new();
        web_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::redirect("/releases/tag/v9.9.0"),
        );
        web_routes.insert(
            "/releases/tag/v9.9.0".to_string(),
            MockResponse::html(release_html),
        );
        web_routes.insert(
            "/releases/download/v9.9.0/chaoxing-gui-artifacts-9.9.0-windows-x64.json".to_string(),
            MockResponse::json(artifact_manifest),
        );
        let web_server = MockServer::start(web_routes);

        let updater_state = UpdaterState::new();
        let info = fetch_latest_with_fallback(
            &api_server.url("/releases/latest"),
            Some(&web_server.url("/releases")),
            "1.5.0",
            InstallMode::Nsis,
            Some(&updater_state),
            |_| {},
        )
        .expect("web fallback should recover from API 403")
        .expect("update should be available");

        assert_eq!(info.version, "9.9.0");
        assert_eq!(info.size, 42_000_000);
        assert_eq!(info.sha256, expected_hash);
        assert_eq!(
            info.download_url,
            web_server.url(&format!("/releases/download/v9.9.0/{installer_name}"))
        );
        assert!(info.notes.contains("## 更新内容"), "notes={}", info.notes);
        assert!(
            info.notes
                .contains("- 支持 **Markdown** 更新日志 & `ETag` 缓存"),
            "notes={}",
            info.notes
        );
        assert!(
            info.notes
                .contains("[#42](https://github.com/RRRRUDDDD/chaoxing-gui/pull/42)"),
            "notes={}",
            info.notes
        );
        assert!(info.notes.contains("```"), "notes={}", info.notes);
        assert_eq!(api_server.request_count(), 1);

        // Subsequent check in the same session should skip the rate-limited API directly.
        let second = fetch_latest_with_fallback(
            &api_server.url("/releases/latest"),
            Some(&web_server.url("/releases")),
            "9.9.0",
            InstallMode::Nsis,
            Some(&updater_state),
            |_| {},
        )
        .expect("second check via web fallback should succeed");
        assert!(second.is_none(), "same version should be up-to-date");
        assert_eq!(
            api_server.request_count(),
            1,
            "rate-limited API must be skipped during backoff window"
        );
    }

    #[test]
    fn mock_web_fallback_uses_sha256sums_when_manifest_missing() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "d".repeat(64);

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::status(403, "rate limited"),
        );
        let api_server = MockServer::start(api_routes);

        let mut web_routes = HashMap::new();
        web_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::redirect("/releases/tag/v9.9.0"),
        );
        web_routes.insert(
            "/releases/tag/v9.9.0".to_string(),
            MockResponse::html(
                r#"<html><body><div class="markdown-body"><p>Fix 403</p></div></body></html>"#,
            ),
        );
        web_routes.insert(
            "/releases/download/v9.9.0/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let web_server = MockServer::start(web_routes);

        let info = fetch_latest_with_fallback(
            &api_server.url("/releases/latest"),
            Some(&web_server.url("/releases")),
            "1.5.0",
            InstallMode::Nsis,
            None,
            |_| {},
        )
        .expect("SHA256SUMS fallback should succeed")
        .expect("update should be available");

        assert_eq!(info.version, "9.9.0");
        assert_eq!(info.sha256, expected_hash);
        assert_eq!(info.notes, "Fix 403");
    }

    #[test]
    fn mock_api_reuses_cached_release_on_304_not_modified() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "e".repeat(64);

        let mut asset_routes = HashMap::new();
        asset_routes.insert(
            "/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let asset_server = MockServer::start(asset_routes);

        let release_json = serde_json::json!({
            "tag_name": "v9.9.0",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0",
            "body": "## Cached Release",
            "assets": [
                {
                    "name": installer_name,
                    "browser_download_url": asset_server.url(&format!("/{installer_name}")),
                    "size": 12345
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": asset_server.url("/SHA256SUMS.txt"),
                    "size": 128
                }
            ]
        })
        .to_string();

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json).with_header("ETag", "\"v9.9.0-etag\""),
        );
        let api_server = MockServer::start(api_routes);

        let updater_state = UpdaterState::new();
        let first = fetch_latest_with_fallback(
            &api_server.url("/releases/latest"),
            None,
            "1.5.0",
            InstallMode::Nsis,
            Some(&updater_state),
            |_| {},
        )
        .expect("first fetch succeeds")
        .expect("update available");
        assert_eq!(first.version, "9.9.0");

        let mut logs = Vec::new();
        let second = fetch_latest_with_fallback(
            &api_server.url("/releases/latest"),
            None,
            "1.5.0",
            InstallMode::Nsis,
            Some(&updater_state),
            |line| logs.push(line.to_string()),
        )
        .expect("second fetch with 304 succeeds")
        .expect("cached update available");
        assert_eq!(second.version, "9.9.0");
        assert!(
            logs.iter().any(|l| l.contains("304 Not Modified")),
            "expected 304 log, got {logs:?}"
        );
    }

    #[test]
    fn extract_release_notes_handles_nested_divs_and_entities() {
        let html = r#"
            <div class="other">ignored</div>
            <div class="markdown-body my-3">
                <h3>What's Changed</h3>
                <div class="inner">
                    <p>Added <em>italic</em>, <del>old</del>, and &quot;quoted&quot; &#x27;text&#x27;.</p>
                </div>
                <ol>
                    <li>First item</li>
                    <li>Second item</li>
                </ol>
                <blockquote><p>Important note</p></blockquote>
            </div>
        "#;
        let md = extract_release_notes_from_html(html);
        assert!(md.contains("### What's Changed"), "{md}");
        assert!(
            md.contains("Added *italic*, ~~old~~, and \"quoted\" 'text'."),
            "{md}"
        );
        assert!(md.contains("1. First item"), "{md}");
        assert!(md.contains("2. Second item"), "{md}");
        assert!(md.contains("> Important note"), "{md}");
        assert!(!md.contains("ignored"), "{md}");
    }

    #[test]
    fn persisted_cache_reuses_snapshot_across_restarts_and_honors_force_etag_304() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "f".repeat(64);
        let cache_dir =
            std::env::temp_dir().join(format!("cx-updater-cache-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache_dir);

        let mut asset_routes = HashMap::new();
        asset_routes.insert(
            "/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let asset_server = MockServer::start(asset_routes);

        let release_json = serde_json::json!({
            "tag_name": "v9.9.0",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0",
            "body": "## Persisted Release",
            "assets": [
                {
                    "name": installer_name,
                    "browser_download_url": asset_server.url(&format!("/{installer_name}")),
                    "size": 54321
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": asset_server.url("/SHA256SUMS.txt"),
                    "size": 128
                }
            ]
        })
        .to_string();

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json).with_header("ETag", "\"v9.9.0-disk\""),
        );
        let api_server = MockServer::start(api_routes);
        let endpoint = api_server.url("/releases/latest");

        // Run 1: cold start hits API once and writes update-cache.json.
        let state1 = UpdaterState::new_with_cache_dir(&cache_dir);
        let first = fetch_latest_checked(
            &endpoint,
            None,
            "1.5.1",
            InstallMode::Nsis,
            &state1,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("cold start fetch succeeds")
        .expect("update should be available");
        assert_eq!(first.version, "9.9.0");
        assert_eq!(api_server.request_count(), 1);
        assert!(cache_dir.join(UPDATE_CACHE_FILE).is_file());

        // Run 2: simulated app restart loads update-cache.json and reuses snapshot without network.
        let state2 = UpdaterState::new_with_cache_dir(&cache_dir);
        let mut logs2 = Vec::new();
        let second = fetch_latest_checked(
            &endpoint,
            None,
            "1.5.1",
            InstallMode::Nsis,
            &state2,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |line| logs2.push(line.to_string()),
        )
        .expect("warm restart fetch succeeds")
        .expect("cached update should be returned");
        assert_eq!(second.version, "9.9.0");
        assert_eq!(second.sha256, expected_hash);
        assert_eq!(
            api_server.request_count(),
            1,
            "startup cooldown must avoid external requests"
        );
        assert!(
            logs2.iter().any(|l| l.contains("disk-cache-available")),
            "expected disk cache reuse log, got {logs2:?}"
        );

        // Run 3: manual check (`force = true`) bypasses cooldown but sends persisted If-None-Match -> 304.
        let mut logs3 = Vec::new();
        let third = fetch_latest_checked(
            &endpoint,
            None,
            "1.5.1",
            InstallMode::Nsis,
            &state2,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |line| logs3.push(line.to_string()),
        )
        .expect("forced check succeeds")
        .expect("304 should reuse persisted release");
        assert_eq!(third.version, "9.9.0");
        assert_eq!(api_server.request_count(), 2);
        assert!(
            logs3.iter().any(|l| l.contains("304 Not Modified")),
            "expected 304 log on forced check, got {logs3:?}"
        );

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn persisted_rate_limit_backoff_skips_api_across_restarts() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "1".repeat(64);
        let cache_dir =
            std::env::temp_dir().join(format!("cx-updater-cache-ratelimit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&cache_dir);

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::status(403, "rate limited").with_header("X-RateLimit-Remaining", "0"),
        );
        let api_server = MockServer::start(api_routes);
        let endpoint = api_server.url("/releases/latest");

        let mut web_routes = HashMap::new();
        web_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::redirect("/releases/tag/v9.9.0"),
        );
        web_routes.insert(
            "/releases/tag/v9.9.0".to_string(),
            MockResponse::html(
                r#"<html><body><div class="markdown-body"><p>Fallback</p></div></body></html>"#,
            ),
        );
        web_routes.insert(
            "/releases/download/v9.9.0/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let web_server = MockServer::start(web_routes);
        let web_base = web_server.url("/releases");

        // Run 1 hits 403, persists backoff deadline, and falls back to web.
        let state1 = UpdaterState::new_with_cache_dir(&cache_dir);
        let first = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "1.5.1",
            InstallMode::Nsis,
            &state1,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("run 1 should recover via web fallback")
        .expect("update should be available");
        assert_eq!(first.version, "9.9.0");
        assert_eq!(api_server.request_count(), 1);

        // Run 2 (fresh UpdaterState after restart, even with force=true) skips API completely.
        let state2 = UpdaterState::new_with_cache_dir(&cache_dir);
        let second = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "1.5.1",
            InstallMode::Nsis,
            &state2,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("run 2 should bypass rate-limited API directly")
        .expect("update should be available");
        assert_eq!(second.version, "9.9.0");
        assert_eq!(
            api_server.request_count(),
            1,
            "persisted 403 backoff must prevent re-hitting API after restart"
        );

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn rapid_duplicate_auto_checks_coalesce_via_debounce_without_extra_requests() {
        let release_json = serde_json::json!({
            "tag_name": "v1.5.1",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.5.1",
            "body": "current",
            "assets": []
        })
        .to_string();

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json),
        );
        let api_server = MockServer::start(api_routes);
        let endpoint = api_server.url("/releases/latest");

        // Even with cooldown_secs = 0 (no 6h disk cooldown), 10s debounce + check_lock coalesce calls.
        let state = Arc::new(UpdaterState::new());
        let mut handles = Vec::new();
        for _ in 0..3 {
            let st = state.clone();
            let ep = endpoint.clone();
            handles.push(std::thread::spawn(move || {
                fetch_latest_checked(&ep, None, "1.5.1", InstallMode::Nsis, &st, false, 0, |_| {})
            }));
        }
        for handle in handles {
            let res = handle.join().expect("thread finished").expect("check ok");
            assert!(res.is_none());
        }
        assert_eq!(
            api_server.request_count(),
            1,
            "concurrent/rapid duplicate checks must coalesce into a single API call"
        );
    }

    fn read_persisted_cache_file(cache_dir: &Path) -> PersistedUpdateCache {
        let raw = std::fs::read(cache_dir.join(UPDATE_CACHE_FILE)).expect("read update-cache.json");
        serde_json::from_slice(&raw).expect("parse update-cache.json")
    }

    fn write_persisted_cache_file(cache_dir: &Path, snapshot: &PersistedUpdateCache) {
        crate::session_store::write_atomic(&cache_dir.join(UPDATE_CACHE_FILE), snapshot)
            .expect("write update-cache.json");
    }

    #[test]
    fn escalated_rate_limit_backoff_steps_and_clamping() {
        let hint_short = Duration::from_secs(300);
        let hint_two_hours = Duration::from_secs(2 * 3600);
        let hint_huge = Duration::from_secs(48 * 3600);

        // 1st hit: 1h floor, or larger server hint if present
        assert_eq!(
            escalated_rate_limit_backoff(hint_short, 1),
            Duration::from_secs(3600)
        );
        assert_eq!(
            escalated_rate_limit_backoff(hint_two_hours, 1),
            Duration::from_secs(2 * 3600)
        );

        // 2nd consecutive hit: 12h (exceeds 6h startup cooldown)
        let second = escalated_rate_limit_backoff(hint_short, 2);
        assert_eq!(second, Duration::from_secs(12 * 3600));
        assert!(second.as_secs() > AUTO_CHECK_COOLDOWN_SECS);

        // 3rd+ consecutive hits: 24h cap
        assert_eq!(
            escalated_rate_limit_backoff(hint_short, 3),
            Duration::from_secs(24 * 3600)
        );
        assert_eq!(
            escalated_rate_limit_backoff(hint_short, 10),
            MAX_RATE_LIMIT_BACKOFF
        );
        assert_eq!(
            escalated_rate_limit_backoff(hint_huge, 1),
            MAX_RATE_LIMIT_BACKOFF
        );
    }

    #[test]
    fn consecutive_403_escalates_persisted_backoff_across_restarts_and_skips_api_past_cooldown() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "2".repeat(64);
        let cache_dir = unique_temp_dir("escalating-403");

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::status(403, "rate limited")
                .with_header("X-RateLimit-Remaining", "0")
                .with_header("Retry-After", "300"),
        );
        let api_server = MockServer::start(api_routes);
        let endpoint = api_server.url("/releases/latest");

        let mut web_routes = HashMap::new();
        web_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::redirect("/releases/tag/v9.9.0"),
        );
        web_routes.insert(
            "/releases/tag/v9.9.0".to_string(),
            MockResponse::html(
                r#"<html><body><div class="markdown-body"><p>Escalated fallback</p></div></body></html>"#,
            ),
        );
        web_routes.insert(
            "/releases/download/v9.9.0/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let web_server = MockServer::start(web_routes);
        let web_base = web_server.url("/releases");

        // Hit 1: cold start hits 403 -> streak=1, ~1h persisted backoff, recovers via Web.
        let now_before_1 = now_unix_secs();
        let state1 = UpdaterState::new_with_cache_dir(&cache_dir);
        let res1 = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "1.5.1",
            InstallMode::Nsis,
            &state1,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("hit 1 falls back to web")
        .expect("update available");
        assert_eq!(res1.version, "9.9.0");
        assert_eq!(api_server.request_count(), 1);

        let mut snap1 = read_persisted_cache_file(&cache_dir);
        assert_eq!(snap1.rate_limit_streak, 1);
        let backoff1 = snap1
            .rate_limited_until_unix
            .expect("backoff deadline persisted")
            .saturating_sub(now_before_1);
        assert!(
            (3590..=3660).contains(&backoff1),
            "1st 403 should back off ~1h, got {backoff1}s"
        );

        // Simulate 1h backoff & 6h cooldown expiring before next restart.
        snap1.rate_limited_until_unix = Some(now_unix_secs().saturating_sub(10));
        snap1.checked_at_unix = Some(now_unix_secs().saturating_sub(AUTO_CHECK_COOLDOWN_SECS + 60));
        write_persisted_cache_file(&cache_dir, &snap1);

        // Hit 2: restart probes API again, hits 403 -> escalates to streak=2, ~12h backoff.
        let now_before_2 = now_unix_secs();
        let state2 = UpdaterState::new_with_cache_dir(&cache_dir);
        let res2 = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "1.5.1",
            InstallMode::Nsis,
            &state2,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("hit 2 falls back to web")
        .expect("update available");
        assert_eq!(res2.version, "9.9.0");
        assert_eq!(api_server.request_count(), 2);

        let mut snap2 = read_persisted_cache_file(&cache_dir);
        assert_eq!(snap2.rate_limit_streak, 2);
        let backoff2 = snap2
            .rate_limited_until_unix
            .expect("2nd backoff deadline persisted")
            .saturating_sub(now_before_2);
        assert!(
            (12 * 3600 - 10..=12 * 3600 + 60).contains(&backoff2),
            "2nd consecutive 403 should back off ~12h, got {backoff2}s"
        );

        // Simulate 6h startup cooldown elapsing while ~6h of the 12h backoff still remain.
        let now_mid = now_unix_secs();
        snap2.checked_at_unix = Some(now_mid.saturating_sub(AUTO_CHECK_COOLDOWN_SECS + 60));
        snap2.rate_limited_until_unix = Some(now_mid + 6 * 3600);
        write_persisted_cache_file(&cache_dir, &snap2);

        // Restart past 6h cooldown must skip API directly and go straight to Web!
        let state_mid = UpdaterState::new_with_cache_dir(&cache_dir);
        let mut logs_mid = Vec::new();
        let res_mid = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "9.9.0",
            InstallMode::Nsis,
            &state_mid,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |line| logs_mid.push(line.to_string()),
        )
        .expect("check during 12h backoff succeeds via web");
        assert!(res_mid.is_none(), "current version 9.9.0 is up-to-date");
        assert_eq!(
            api_server.request_count(),
            2,
            "API must be skipped while inside persisted 12h backoff window"
        );
        assert!(
            logs_mid
                .iter()
                .any(|l| l.contains("persisted rate-limit backoff")),
            "expected persisted backoff log, got {logs_mid:?}"
        );

        // Simulate 12h backoff expiring -> Hit 3 escalates to streak=3, ~24h backoff.
        let mut snap_mid = read_persisted_cache_file(&cache_dir);
        assert_eq!(
            snap_mid.rate_limit_streak, 2,
            "web fallback must preserve rate_limit_streak"
        );
        snap_mid.rate_limited_until_unix = Some(now_unix_secs().saturating_sub(10));
        snap_mid.checked_at_unix =
            Some(now_unix_secs().saturating_sub(AUTO_CHECK_COOLDOWN_SECS + 60));
        write_persisted_cache_file(&cache_dir, &snap_mid);

        let now_before_3 = now_unix_secs();
        let state3 = UpdaterState::new_with_cache_dir(&cache_dir);
        let _ = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "9.9.0",
            InstallMode::Nsis,
            &state3,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("hit 3 falls back to web");
        assert_eq!(api_server.request_count(), 3);

        let mut snap3 = read_persisted_cache_file(&cache_dir);
        assert_eq!(snap3.rate_limit_streak, 3);
        let backoff3 = snap3
            .rate_limited_until_unix
            .expect("3rd backoff deadline persisted")
            .saturating_sub(now_before_3);
        assert!(
            (24 * 3600 - 10..=24 * 3600 + 60).contains(&backoff3),
            "3rd consecutive 403 should back off ~24h, got {backoff3}s"
        );

        // Hit 4 after expiry stays capped at 24h.
        snap3.rate_limited_until_unix = Some(now_unix_secs().saturating_sub(10));
        snap3.checked_at_unix = Some(now_unix_secs().saturating_sub(AUTO_CHECK_COOLDOWN_SECS + 60));
        write_persisted_cache_file(&cache_dir, &snap3);

        let now_before_4 = now_unix_secs();
        let state4 = UpdaterState::new_with_cache_dir(&cache_dir);
        let _ = fetch_latest_checked(
            &endpoint,
            Some(&web_base),
            "9.9.0",
            InstallMode::Nsis,
            &state4,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("hit 4 falls back to web");
        assert_eq!(api_server.request_count(), 4);

        let snap4 = read_persisted_cache_file(&cache_dir);
        assert_eq!(snap4.rate_limit_streak, 4);
        let backoff4 = snap4
            .rate_limited_until_unix
            .expect("4th backoff deadline persisted")
            .saturating_sub(now_before_4);
        assert!(
            (24 * 3600 - 10..=24 * 3600 + 60).contains(&backoff4),
            "4th consecutive 403 must stay capped at ~24h, got {backoff4}s"
        );

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn api_recovery_resets_rate_limit_streak_on_200_and_304() {
        let installer_name = "chaoxing-gui-setup-9.9.0-windows-x64.exe";
        let expected_hash = "3".repeat(64);
        let cache_dir = unique_temp_dir("api-recovery-reset");

        let mut asset_routes = HashMap::new();
        asset_routes.insert(
            "/SHA256SUMS.txt".to_string(),
            MockResponse::text(format!("{expected_hash}  {installer_name}\n")),
        );
        let asset_server = MockServer::start(asset_routes);

        let release_json = serde_json::json!({
            "tag_name": "v9.9.0",
            "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.0",
            "body": "## Recovered Release",
            "assets": [
                {
                    "name": installer_name,
                    "browser_download_url": asset_server.url(&format!("/{installer_name}")),
                    "size": 12345
                },
                {
                    "name": "SHA256SUMS.txt",
                    "browser_download_url": asset_server.url("/SHA256SUMS.txt"),
                    "size": 128
                }
            ]
        })
        .to_string();

        let mut api_routes = HashMap::new();
        api_routes.insert(
            "/releases/latest".to_string(),
            MockResponse::json(release_json).with_header("ETag", "\"v9.9.0-recover\""),
        );
        let api_server = MockServer::start(api_routes);
        let endpoint = api_server.url("/releases/latest");

        // Path A: 200 OK after an expired streak=2 resets streak to 0.
        let seeded_200 = PersistedUpdateCache {
            version: 1,
            endpoint: endpoint.clone(),
            rate_limited_until_unix: Some(now_unix_secs().saturating_sub(30)),
            rate_limit_streak: 2,
            ..PersistedUpdateCache::default()
        };
        write_persisted_cache_file(&cache_dir, &seeded_200);

        let state_200 = UpdaterState::new_with_cache_dir(&cache_dir);
        let ok_200 = fetch_latest_checked(
            &endpoint,
            None,
            "1.5.1",
            InstallMode::Nsis,
            &state_200,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("200 recovery succeeds")
        .expect("update available");
        assert_eq!(ok_200.version, "9.9.0");

        let mut after_200 = read_persisted_cache_file(&cache_dir);
        assert_eq!(after_200.rate_limit_streak, 0);
        assert!(after_200.rate_limited_until_unix.is_none());
        assert_eq!(after_200.etag.as_deref(), Some("\"v9.9.0-recover\""));

        // Confirm a fresh 403 after reset starts back at streak=1 (1h), not 24h.
        let (streak_after_reset, backoff_after_reset) =
            state_200.mark_api_rate_limited(&endpoint, Duration::from_secs(300));
        assert_eq!(streak_after_reset, 1);
        assert_eq!(backoff_after_reset, Duration::from_secs(3600));

        // Path B: 304 Not Modified with persisted ETag after an expired streak=2 also resets streak to 0.
        after_200.rate_limit_streak = 2;
        after_200.rate_limited_until_unix = Some(now_unix_secs().saturating_sub(30));
        write_persisted_cache_file(&cache_dir, &after_200);

        let state_304 = UpdaterState::new_with_cache_dir(&cache_dir);
        let mut logs_304 = Vec::new();
        let ok_304 = fetch_latest_checked(
            &endpoint,
            None,
            "1.5.1",
            InstallMode::Nsis,
            &state_304,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |line| logs_304.push(line.to_string()),
        )
        .expect("304 recovery succeeds")
        .expect("cached update returned");
        assert_eq!(ok_304.version, "9.9.0");
        assert!(
            logs_304.iter().any(|l| l.contains("304 Not Modified")),
            "expected 304 Not Modified log, got {logs_304:?}"
        );

        let after_304 = read_persisted_cache_file(&cache_dir);
        assert_eq!(
            after_304.rate_limit_streak, 0,
            "304 Not Modified must reset consecutive rate-limit streak"
        );
        assert!(after_304.rate_limited_until_unix.is_none());

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn legacy_cache_without_streak_upgrades_and_clamps_clock_skew() {
        let cache_dir = unique_temp_dir("legacy-cache-upgrade");
        let now = now_unix_secs();

        // 1. Legacy v1 cache without `rate_limit_streak` preserves streak >= 1.
        let legacy_json = serde_json::json!({
            "version": 1,
            "endpoint": GITHUB_API_LATEST,
            "rate_limited_until_unix": now.saturating_sub(120)
        });
        std::fs::write(
            cache_dir.join(UPDATE_CACHE_FILE),
            serde_json::to_vec(&legacy_json).unwrap(),
        )
        .unwrap();

        let state_legacy = UpdaterState::new_with_cache_dir(&cache_dir);
        assert!(
            state_legacy
                .api_rate_limit_remaining_secs(GITHUB_API_LATEST)
                .is_none(),
            "expired legacy deadline should allow a fresh probe"
        );
        let (next_streak, next_backoff) =
            state_legacy.mark_api_rate_limited(GITHUB_API_LATEST, Duration::from_secs(300));
        assert_eq!(next_streak, 2);
        assert_eq!(next_backoff, Duration::from_secs(12 * 3600));

        // 2. Clock-skewed future timestamp is clamped to MAX_RATE_LIMIT_BACKOFF (24h).
        let skewed_json = serde_json::json!({
            "version": 1,
            "endpoint": GITHUB_API_LATEST,
            "rate_limited_until_unix": now + 10 * 24 * 3600,
            "rate_limit_streak": 3
        });
        std::fs::write(
            cache_dir.join(UPDATE_CACHE_FILE),
            serde_json::to_vec(&skewed_json).unwrap(),
        )
        .unwrap();

        let state_skew = UpdaterState::new_with_cache_dir(&cache_dir);
        let remaining = state_skew
            .api_rate_limit_remaining_secs(GITHUB_API_LATEST)
            .expect("future deadline should be active");
        assert!(
            remaining <= MAX_RATE_LIMIT_BACKOFF.as_secs(),
            "clock-skewed backoff must clamp to 24h, got {remaining}s"
        );

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn custom_endpoint_is_unaffected_by_github_rate_limit_and_never_falls_back_to_web() {
        assert_eq!(
            resolve_web_releases_base(GITHUB_API_LATEST),
            Some(GITHUB_WEB_RELEASES_BASE)
        );
        assert_eq!(
            resolve_web_releases_base("http://127.0.0.1:18080/releases/latest"),
            None
        );

        let cache_dir = unique_temp_dir("custom-endpoint-isolation");
        let now = now_unix_secs();

        // Seed persisted cache with active 24h backoff and cached release for official GitHub API.
        let github_backed_off = PersistedUpdateCache {
            version: 1,
            endpoint: GITHUB_API_LATEST.to_string(),
            checked_at_unix: Some(now),
            rate_limited_until_unix: Some(now + 24 * 3600),
            rate_limit_streak: 3,
            latest_version: Some("1.5.1".to_string()),
            ..PersistedUpdateCache::default()
        };
        write_persisted_cache_file(&cache_dir, &github_backed_off);

        let mut custom_routes = HashMap::new();
        custom_routes.insert(
            "/ok".to_string(),
            MockResponse::json(
                serde_json::json!({
                    "tag_name": "v9.9.9",
                    "html_url": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v9.9.9",
                    "body": "custom endpoint ok",
                    "assets": []
                })
                .to_string(),
            ),
        );
        custom_routes.insert(
            "/forbidden".to_string(),
            MockResponse::status(403, "custom 403").with_header("X-RateLimit-Remaining", "0"),
        );
        let custom_server = MockServer::start(custom_routes);

        let state = UpdaterState::new_with_cache_dir(&cache_dir);
        assert!(
            state
                .api_rate_limit_remaining_secs(GITHUB_API_LATEST)
                .is_some(),
            "GitHub endpoint backoff should be active"
        );

        // 1. Custom 200 endpoint is queried directly (not short-circuited by GitHub cooldown/backoff).
        let ok_url = custom_server.url("/ok");
        let ok_info = fetch_latest_checked(
            &ok_url,
            resolve_web_releases_base(&ok_url),
            "1.5.1",
            InstallMode::Manual,
            &state,
            false,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect("custom endpoint should succeed")
        .expect("custom release should be reported");
        assert_eq!(ok_info.version, "9.9.9");
        assert_eq!(custom_server.request_count(), 1);

        // 2. Custom 403 endpoint returns error directly (no Web fallback) and is still hit on retry.
        let forbidden_url = custom_server.url("/forbidden");
        let err1 = fetch_latest_checked(
            &forbidden_url,
            resolve_web_releases_base(&forbidden_url),
            "1.5.1",
            InstallMode::Manual,
            &state,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect_err("custom endpoint 403 must not fall back to official GitHub web");
        assert!(err1.contains("HTTP 403"), "{err1}");

        let err2 = fetch_latest_checked(
            &forbidden_url,
            resolve_web_releases_base(&forbidden_url),
            "1.5.1",
            InstallMode::Manual,
            &state,
            true,
            AUTO_CHECK_COOLDOWN_SECS,
            |_| {},
        )
        .expect_err("custom endpoint retry must still query custom endpoint");
        assert!(err2.contains("HTTP 403"), "{err2}");
        assert_eq!(
            custom_server.request_count(),
            3,
            "custom endpoint must never be skipped via web fallback"
        );

        let _ = std::fs::remove_dir_all(&cache_dir);
    }

    #[test]
    fn install_rejects_without_prior_check() {
        let payload = b"legit-installer".to_vec();
        let expected_hash = sha256_hex(&payload);
        let mut routes = HashMap::new();
        routes.insert("/setup.exe".to_string(), MockResponse::binary(payload));
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-no-check");
        let updater_state = UpdaterState::new();
        let mut launcher_called = false;

        let err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-no-check",
            &server.url("/setup.exe"),
            "9.9.0",
            &expected_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("install without prior check must be rejected");
        assert!(err.contains("未检测到已核验的更新记录"), "{err}");
        assert!(!launcher_called);
        assert_eq!(
            server.request_count(),
            0,
            "rejected install must not hit network"
        );

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn install_rejects_tampered_url_sha256_or_version() {
        let legit_payload = b"legit-installer-payload".to_vec();
        let evil_payload = b"attacker-installer-payload".to_vec();
        let legit_hash = sha256_hex(&legit_payload);
        let evil_hash = sha256_hex(&evil_payload);

        let mut routes = HashMap::new();
        routes.insert(
            "/legit.exe".to_string(),
            MockResponse::binary(legit_payload),
        );
        routes.insert("/evil.exe".to_string(), MockResponse::binary(evil_payload));
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-tamper-args");
        let updater_state = UpdaterState::new();
        let legit_url = server.url("/legit.exe");
        let evil_url = server.url("/evil.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            legit_url.clone(),
            legit_hash.clone(),
        )));

        let mut launcher_called = false;

        // 1. Tampered download_url
        let url_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-tamper-url",
            &evil_url,
            "9.9.0",
            &legit_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("tampered download_url must be rejected");
        assert!(url_err.contains("不匹配"), "{url_err}");

        // 2. Tampered sha256
        let sha_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-tamper-sha",
            &legit_url,
            "9.9.0",
            &evil_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("tampered sha256 must be rejected");
        assert!(sha_err.contains("不匹配"), "{sha_err}");

        // 3. Tampered version
        let ver_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-tamper-ver",
            &legit_url,
            "9.9.1",
            &legit_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("tampered version must be rejected");
        assert!(ver_err.contains("不匹配"), "{ver_err}");

        assert!(!launcher_called);
        assert_eq!(
            server.request_count(),
            0,
            "tampered requests must be rejected before any network call"
        );

        // 4. Tampered last_checked record with non-official HTTPS host is also rejected
        let untrusted_url = "https://evil.example/chaoxing-gui-setup-9.9.0.exe".to_string();
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            untrusted_url.clone(),
            legit_hash.clone(),
        )));
        let host_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-untrusted-host",
            &untrusted_url,
            "9.9.0",
            &legit_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("non-official HTTPS host must be rejected");
        assert!(host_err.contains("不受信任"), "{host_err}");
        assert!(!launcher_called);

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn download_url_policy_enforces_official_prefix_and_release_loopback_ban() {
        let official = "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/chaoxing-gui-setup-1.6.0-windows-x64.exe";
        assert!(is_allowed_download_url_with_policy(official, false));
        assert!(is_allowed_download_url_with_policy(official, true));

        for rejected in [
            "https://evil.example/chaoxing-gui-setup-1.6.0-windows-x64.exe",
            "https://evil.example/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "https://github.com/other/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "https://github.com/RRRRUDDDD/other-repo/releases/download/v1.6.0/setup.exe",
            "https://objects.githubusercontent.com/github-production-release-asset-1/setup.exe",
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/",
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/../../../other/repo/setup.exe",
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/%2e%2e/setup.exe",
            "https://github.com@evil.example/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "https://github.com:8443/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "http://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "http://127.0.0.1@evil.example/setup.exe",
            "http://localhost.evil.example/setup.exe",
            "file:///C:/Windows/System32/cmd.exe",
            "",
        ] {
            assert!(
                !is_allowed_download_url_with_policy(rejected, false),
                "release policy accepted {rejected}"
            );
            assert!(
                !is_allowed_download_url_with_policy(rejected, true),
                "debug policy accepted {rejected}"
            );
        }

        // Loopback HTTP is strictly rejected by the release policy helper and
        // only permitted in test/debug policy.
        for loopback in [
            "http://127.0.0.1:8080/setup.exe",
            "http://127.0.0.1/setup.exe",
            "http://localhost:8080/setup.exe",
            "http://localhost/setup.exe",
        ] {
            assert!(
                !is_allowed_download_url_with_policy(loopback, false),
                "release policy must reject loopback {loopback}"
            );
            assert!(
                is_allowed_download_url_with_policy(loopback, true),
                "debug/test policy should allow loopback {loopback}"
            );
        }
    }

    #[test]
    fn redirect_target_policy_and_end_to_end_redirect_validation() {
        for allowed in [
            "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.6.0/setup.exe",
            "https://objects.githubusercontent.com/github-production-release-asset-123/setup.exe?X-Amz-Signature=abc",
            "https://release-assets.githubusercontent.com/github-production-release-asset-123/setup.exe",
            "https://codeload.github.com/RRRRUDDDD/chaoxing-gui/zip/v1.6.0",
        ] {
            assert!(
                is_allowed_redirect_target_url_with_policy(allowed, false),
                "release redirect policy should allow {allowed}"
            );
        }

        for rejected in [
            "https://evil.example/setup.exe",
            "https://evilgithub.com/setup.exe",
            "https://evilgithubusercontent.com/setup.exe",
            "https://objects.githubusercontent.com.evil.example/setup.exe",
            "http://objects.githubusercontent.com/setup.exe",
            "https://objects.githubusercontent.com:8443/setup.exe",
            "https://github.com@evil.example/setup.exe",
            "http://127.0.0.1:8080/setup.exe",
            "http://localhost:8080/setup.exe",
        ] {
            assert!(
                !is_allowed_redirect_target_url_with_policy(rejected, false),
                "release redirect policy must reject {rejected}"
            );
        }

        // End-to-end: redirect to untrusted external HTTPS host is rejected
        // before connecting to it; allowed loopback redirect succeeds.
        let payload = b"redirected-nsis-installer".to_vec();
        let expected_hash = sha256_hex(&payload);
        let mut routes = HashMap::new();
        routes.insert(
            "/evil-redirect.exe".to_string(),
            MockResponse::redirect("https://evil.example/malware.exe"),
        );
        routes.insert(
            "/good-redirect.exe".to_string(),
            MockResponse::redirect("/final-setup.exe"),
        );
        routes.insert(
            "/final-setup.exe".to_string(),
            MockResponse::binary(payload.clone()),
        );
        let server = MockServer::start(routes);

        let work_dir = unique_temp_dir("install-redirect-policy");
        let updater_state = UpdaterState::new();

        let evil_redirect_url = server.url("/evil-redirect.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            evil_redirect_url.clone(),
            expected_hash.clone(),
        )));
        let mut launcher_called = false;
        let err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-evil-redir",
            &evil_redirect_url,
            "9.9.0",
            &expected_hash,
            |_| {},
            |_| {},
            |_| {
                launcher_called = true;
                Ok(())
            },
        )
        .expect_err("redirect to untrusted host must fail");
        assert!(err.contains("重定向目标不受信任"), "{err}");
        assert!(!launcher_called);

        let good_redirect_url = server.url("/good-redirect.exe");
        updater_state.record_checked(Some(checked_nsis_info(
            "9.9.0",
            good_redirect_url.clone(),
            expected_hash.clone(),
        )));
        let outcome = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-good-redir",
            &good_redirect_url,
            "9.9.0",
            &expected_hash,
            |_| {},
            |_| {},
            |path| {
                assert_eq!(std::fs::read(path).unwrap(), payload);
                Ok(())
            },
        )
        .expect("allowed redirect should succeed");
        assert_eq!(outcome, InstallOutcome::Launched);

        let _ = std::fs::remove_dir_all(&work_dir);
    }

    #[test]
    fn release_update_endpoint_policy_ignores_env_override() {
        assert_eq!(
            resolve_update_endpoint_policy(Some("https://evil.example/releases/latest"), false),
            GITHUB_API_LATEST
        );
        assert_eq!(
            resolve_update_endpoint_policy(Some("http://127.0.0.1:18080/releases/latest"), false),
            GITHUB_API_LATEST
        );
        assert_eq!(
            resolve_update_endpoint_policy(Some(" http://127.0.0.1:18080/releases/latest "), true),
            "http://127.0.0.1:18080/releases/latest"
        );
        assert_eq!(
            resolve_update_endpoint_policy(Some("   "), true),
            GITHUB_API_LATEST
        );
    }
}
