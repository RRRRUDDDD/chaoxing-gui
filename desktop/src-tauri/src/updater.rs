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
use std::time::{Duration, Instant};

/// The current application version, compiled from Cargo.toml.
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Default GitHub API endpoint for the latest release.
const GITHUB_API_LATEST: &str =
    "https://api.github.com/repos/RRRRUDDDD/chaoxing-gui/releases/latest";

/// Default GitHub Releases web page opened for portable builds.
pub const DEFAULT_RELEASE_PAGE_URL: &str =
    "https://github.com/RRRRUDDDD/chaoxing-gui/releases/latest";

/// Allowed prefix for release page URLs opened in the system browser.
const ALLOWED_RELEASE_PAGE_PREFIX: &str = "https://github.com/RRRRUDDDD/chaoxing-gui/releases/";

/// Optional environment variable overriding the release metadata endpoint
/// for offline/CI mock testing.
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallMode {
    Portable,
    Nsis,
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

/// Shared Tauri-managed state tracking active update downloads, phase locking,
/// cancellation, and the most recently checked release metadata.
pub struct UpdaterState {
    pub cancel_flag: Arc<AtomicBool>,
    pub in_progress: AtomicBool,
    phase: Mutex<UpdatePhase>,
    last_checked: Mutex<Option<UpdateInfo>>,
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
        }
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
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(detect_install_mode_in_dir))
        .unwrap_or(InstallMode::Nsis)
}

/// Check whether a URL is safe to open as a GitHub Releases page.
pub fn is_allowed_release_page_url(url: &str) -> bool {
    url.starts_with(ALLOWED_RELEASE_PAGE_PREFIX)
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn is_allowed_download_url(url: &str) -> bool {
    if url.is_empty() || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    url.starts_with("https://")
        || url.starts_with("http://127.0.0.1:")
        || url.starts_with("http://127.0.0.1/")
        || url.starts_with("http://localhost:")
        || url.starts_with("http://localhost/")
}

/// Resolve the update metadata endpoint, allowing `CHAOXING_UPDATE_ENDPOINT`
/// to override the default GitHub Releases API URL for tests and debugging.
pub fn resolve_update_endpoint() -> String {
    match std::env::var(UPDATE_ENDPOINT_ENV) {
        Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => GITHUB_API_LATEST.to_string(),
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
#[derive(serde::Deserialize)]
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

#[derive(serde::Deserialize)]
struct GitHubAsset {
    name: String,
    #[serde(rename = "browser_download_url")]
    browser_download_url: String,
    size: u64,
}

/// What the frontend receives from `check_update`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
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

fn updater_agent() -> Result<ureq::Agent, String> {
    let tls_connector = native_tls::TlsConnector::new()
        .map_err(|e| format!("初始化 TLS 后端失败: {e}"))?;
    Ok(ureq::AgentBuilder::new()
        .tls_connector(Arc::new(tls_connector))
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent(&format!("chaoxing-gui/{CURRENT_VERSION}"))
        .build())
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

fn fetch_expected_sha256(
    agent: &ureq::Agent,
    assets: &[GitHubAsset],
    installer_name: &str,
) -> Result<String, String> {
    let Some((checksum_asset, allow_bare_hash)) = find_checksum_asset(assets, installer_name)
    else {
        return Err(format!(
            "更新校验信息缺失：未找到 {installer_name}.sha256 或 SHA256SUMS.txt，已拒绝未校验安装包"
        ));
    };

    if !is_allowed_download_url(&checksum_asset.browser_download_url) {
        return Err("更新校验文件地址不受信任".to_string());
    }

    let response = agent
        .get(&checksum_asset.browser_download_url)
        .call()
        .map_err(|e| format!("下载 SHA256 校验文件失败: {e}"))?;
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
    let endpoint = resolve_update_endpoint();
    let install_mode = detect_install_mode();
    let result = fetch_latest_from_endpoint(&endpoint, CURRENT_VERSION, install_mode, |line| {
        state.host_log(line);
    })?;
    updater_state.record_checked(result.clone());
    Ok(result)
}

fn fetch_latest_from_endpoint<F>(
    endpoint: &str,
    current_version: &str,
    install_mode: InstallMode,
    mut log: F,
) -> Result<Option<UpdateInfo>, String>
where
    F: FnMut(&str),
{
    let agent = updater_agent()?;
    let response = agent
        .get(endpoint)
        .set("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("无法连接到更新服务器: {e}"))?;

    if response.status() != 200 {
        return Err(format!("更新服务器返回错误: HTTP {}", response.status()));
    }

    let body = read_bounded_string(response.into_reader(), MAX_METADATA_BYTES)?;
    let release: GitHubRelease =
        serde_json::from_str(&body).map_err(|e| format!("更新响应格式错误: {e}"))?;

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

    let installer = release.assets.iter().find(|asset| {
        asset.name.starts_with("chaoxing-gui-setup-") && asset.name.ends_with(".exe")
    });

    match (install_mode, installer) {
        (InstallMode::Portable, Some(asset)) => {
            let sha256 =
                fetch_expected_sha256(&agent, &release.assets, &asset.name).unwrap_or_default();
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
            let sha256 = fetch_expected_sha256(&agent, &release.assets, &asset.name)?;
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
    if detect_install_mode() == InstallMode::Portable {
        return Err("当前为便携版，不支持自动覆盖安装，请前往发布页手动下载新版压缩包".to_string());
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
    let expected_sha256 = normalize_sha256(expected_sha256)
        .ok_or_else(|| "缺少有效的 SHA256 校验值，已拒绝安装未校验文件".to_string())?;
    if !is_allowed_download_url(download_url) {
        return Err("更新下载地址无效或不受信任".to_string());
    }

    let _guard = updater_state.try_begin_download()?;
    log(&format!(
        "[updater] downloading installer from {download_url}"
    ));

    let safe_version = sanitize_filename_segment(version);
    let safe_instance = sanitize_filename_segment(instance_id);
    let part_path: PathBuf = work_dir.join(format!(
        "chaoxing-gui-setup-{safe_version}-{safe_instance}.exe.part"
    ));
    let final_path: PathBuf = work_dir.join(format!(
        "chaoxing-gui-setup-{safe_version}-{safe_instance}.exe"
    ));
    let _ = std::fs::remove_file(&part_path);
    let _ = std::fs::remove_file(&final_path);

    let agent = updater_agent()?;
    let resp = agent
        .get(download_url)
        .call()
        .map_err(|e| format!("下载更新文件失败: {e}"))?;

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
    if actual_sha256 != expected_sha256 {
        let _ = std::fs::remove_file(&part_path);
        log(&format!(
            "[updater] SHA256 mismatch: expected {expected_sha256}, actual {actual_sha256}"
        ));
        return Err(format!(
            "安装包 SHA256 校验失败，已删除临时文件（预期 {expected_sha256}，实际 {actual_sha256}）"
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
        chunk_delay: Duration,
        chunk_size: usize,
    }

    impl MockResponse {
        fn json(body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: 200,
                content_type: "application/json",
                body: body.into(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn text(body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: 200,
                content_type: "text/plain; charset=utf-8",
                body: body.into(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn binary(body: Vec<u8>) -> Self {
            Self {
                status: 200,
                content_type: "application/octet-stream",
                body,
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
        }

        fn status(code: u16, body: impl Into<Vec<u8>>) -> Self {
            Self {
                status: code,
                content_type: "text/plain",
                body: body.into(),
                chunk_delay: Duration::ZERO,
                chunk_size: 0,
            }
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
            let stop_thread = stop.clone();
            let routes = Arc::new(routes);

            let handle = std::thread::spawn(move || {
                while !stop_thread.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let routes = routes.clone();
                            let stop_conn = stop_thread.clone();
                            std::thread::spawn(move || {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                                let mut reader = BufReader::new(stream.try_clone().unwrap());
                                let mut request_line = String::new();
                                if reader.read_line(&mut request_line).is_err() {
                                    return;
                                }
                                // Drain request headers
                                let mut header_line = String::new();
                                loop {
                                    header_line.clear();
                                    match reader.read_line(&mut header_line) {
                                        Ok(0) | Err(_) => break,
                                        Ok(_) if header_line == "\r\n" || header_line == "\n" => {
                                            break
                                        }
                                        Ok(_) => {}
                                    }
                                }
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
                                let reason = match resp.status {
                                    200 => "OK",
                                    404 => "Not Found",
                                    500 => "Internal Server Error",
                                    _ => "Error",
                                };
                                let header = format!(
                                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    resp.status,
                                    reason,
                                    resp.content_type,
                                    resp.body.len()
                                );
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
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("{}{}", self.base_url, path)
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
        let mut observed_phases = Vec::new();
        let mut cancel_in_verifying = None;
        let mut cancel_in_launching = None;
        let mut launched_path = None;

        let outcome = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst1",
            &server.url("/setup.exe"),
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
        let mut launcher_called = false;

        // 1. Missing/invalid SHA256 rejected before download
        let missing_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-empty",
            &server.url("/setup.exe"),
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

        // 2. Tampered SHA256 fails verification and cleans up temporary files
        let mismatch_err = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-tamper",
            &server.url("/setup.exe"),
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
        let mut cancelled_once = false;
        let mut launcher_called = false;

        let outcome = perform_install_with_hooks(
            &updater_state,
            &work_dir,
            "inst-cancel",
            &server.url("/slow-setup.exe"),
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
}
