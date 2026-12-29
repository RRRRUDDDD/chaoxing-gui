pub mod api_proxy;
pub mod backend;
pub mod migration;
pub mod preferences;
pub mod session_store;
pub mod updater;
pub mod video_proxy;
pub mod window_close;
pub mod windows_job;
pub mod windows_system;

use backend::BackendState;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};
use window_close::{CloseDecision, CloseGate};

/// Injected before any page script runs so the desktop webview behaves like a
/// native app: no context menu and no text selection (touch long-press
/// included). Form fields stay selectable; the browser-served web build is
/// unaffected because this never runs there.
const HOST_WEBVIEW_INIT_SCRIPT: &str = r#"
window.addEventListener('contextmenu', (event) => event.preventDefault(), { capture: true });
(function () {
  var css =
    '*, *::before, *::after { -webkit-user-select: none !important; user-select: none !important; }' +
    'input, textarea, [contenteditable] { -webkit-user-select: text !important; user-select: text !important; }';
  function inject() {
    var parent = document.head || document.documentElement;
    if (!parent) { return; }
    var style = document.createElement('style');
    style.textContent = css;
    parent.appendChild(style);
  }
  if (document.head || document.documentElement) { inject(); }
  else { document.addEventListener('DOMContentLoaded', inject); }
})();
"#;

/// State is registered before the webview loads. Migration and backend startup
/// run off the event loop, so status, cancellation and window close stay usable.
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // The window may be hidden in the tray.
            show_main_window(app);
        }))
        .setup(|app| {
            let dev_root = development_root(app.handle())?;
            let data_dir = match &dev_root {
                Some(root) => root.join("data"),
                None => app.path().app_data_dir()?.join("data"),
            };
            let log_dir = match &dev_root {
                Some(root) => root.join("logs"),
                None => app.path().app_log_dir()?,
            };
            let state = Arc::new(BackendState::new(data_dir.clone(), log_dir));
            app.manage(state.clone());
            // Arc so async commands can clone the handle into spawn_blocking
            // instead of doing synced file IO on the main thread.
            app.manage(Arc::new(session_store::SessionStore::new(&data_dir)));
            let preferences_dir = data_dir.parent().ok_or("data directory has no parent")?;
            app.manage(Arc::new(preferences::PreferencesStore::new(
                preferences_dir,
            )));
            app.manage(CloseGate::default());
            app.manage(Arc::new(updater::UpdaterState::new_with_cache_dir(
                preferences_dir,
            )));
            let refresh_app = app.handle().clone();
            app.manage(Arc::new(
                video_proxy::VideoProxyState::new_with_refresh_callback(move |event| {
                    let _ = refresh_app.emit_to("main", video_proxy::REFRESH_NEEDED_EVENT, event);
                }),
            ));
            let notice = Arc::new(Mutex::new(None));
            app.manage(StartupNotice(notice.clone()));

            // Explicit construction isolates development's WebView2 profile.
            let config = app.config().app.windows.first().ok_or("main window config missing")?;
            let mut window = tauri::WebviewWindowBuilder::from_config(app, config)?
                .on_navigation(allowed_navigation)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .initialization_script(HOST_WEBVIEW_INIT_SCRIPT);
            if let Some(root) = &dev_root {
                window = window.data_directory(root.join("webview"));
            }
            #[cfg(debug_assertions)]
            if std::env::var("CHAOXING_TAURI_DEV_HIDDEN").as_deref() == Ok("1") {
                window = window.visible(false);
            }
            let main_window = window.build()?;
            let close_app = app.handle().clone();
            let close_window = main_window.clone();
            main_window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    on_close_requested(&close_app, &close_window, api);
                }
            });
            #[cfg(target_os = "linux")]
            if let Err(error) = build_tray(app) {
                state.host_log(&format!("[host] tray icon unavailable: {error}"));
            }
            #[cfg(not(target_os = "linux"))]
            build_tray(app)?;

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                state.host_log("[host] starting");
                // Never read a real Electron profile implicitly in development.
                let import_legacy = !cfg!(debug_assertions)
                    || std::env::var_os(migration::LEGACY_DIR_ENV).is_some();
                if import_legacy {
                    match migration::migrate(&data_dir) {
                        Ok(migration::MigrationOutcome::DeferredLegacyRunning) => {
                            state.fail_launch("请先关闭旧版桌面应用，再关闭此窗口并重新打开，以导入原有数据。".into());
                            return;
                        }
                        Ok(migration::MigrationOutcome::ImportedButSessionInvalid(reason)) => {
                            *notice.lock().unwrap_or_else(|e| e.into_inner()) = Some("旧账号记录无法导入，请重新登录。其他有效数据已导入，原文件已保留。".into());
                            state.host_log(&format!("[migration] session skipped: {reason}"));
                        }
                        Ok(outcome) => state.host_log(&format!("[migration] {outcome:?}")),
                        Err(error) => {
                            state.host_log(&format!("[migration] failed: {error}"));
                            state.fail_launch("旧数据导入失败，原有数据已保留。请检查数据目录权限后重新打开应用。".into());
                            return;
                        }
                    }
                }
                match launch_backend(&handle) {
                    Ok(launch) => {
                        if let Err(error) = backend::start_backend(&state, launch) {
                            state.host_log(&format!("[host] backend start failed: {error}"));
                        }
                    }
                    Err(error) => state.fail_launch(error),
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_status, open_repository, open_ocs_docs, pick_download_dir, api_request,
            api_cancel, session_read, session_remember_login, session_remember_task, session_clear,
            close_prompt_shown, close_choice, preferences_read, preferences_write,
            check_update, install_update, cancel_update_download, open_release_page,
            video_proxy_register, video_proxy_update, video_proxy_revoke
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
        {
            show_main_window(handle);
        }
        if let tauri::RunEvent::ExitRequested { .. } = event {
            if let Some(proxy) = handle.try_state::<Arc<video_proxy::VideoProxyState>>() {
                proxy.shutdown();
            }
            if let Some(state) = handle.try_state::<Arc<BackendState>>() {
                // Exit must never block the main thread on a stuck backend;
                // the signals run inline, the reaping on a background thread.
                backend::stop_backend_on_exit(&state);
            }
        }
    });
}

fn show_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItemBuilder::with_id("show", "显示主窗口").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出").build(app)?;
    let menu = MenuBuilder::new(app).items(&[&show, &quit]).build()?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("超星学习通·自动化学习助手")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            // Runs the normal ExitRequested path, which stops the backend.
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn on_close_requested(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    api: &tauri::CloseRequestApi,
) {
    let action = app
        .state::<Arc<preferences::PreferencesStore>>()
        .close_action();
    match app.state::<CloseGate>().on_close_requested(action) {
        CloseDecision::Allow => {}
        CloseDecision::Minimize => {
            api.prevent_close();
            let _ = window.minimize();
        }
        CloseDecision::Hide => {
            api.prevent_close();
            let _ = window.hide();
        }
        CloseDecision::Prompt(id) => {
            api.prevent_close();
            let _ = window.emit_to("main", window_close::PROMPT_EVENT, id);
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(window_close::PROMPT_ACK_TIMEOUT);
                if app.state::<CloseGate>().expire(id) {
                    app.state::<Arc<BackendState>>()
                        .host_log("[host] close prompt not acknowledged; exiting");
                    app.exit(0);
                }
            });
        }
    }
}

fn development_root(app: &tauri::AppHandle) -> Result<Option<PathBuf>, Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    {
        let root = match std::env::var_os("CHAOXING_TAURI_DEV_ROOT") {
            Some(root) => PathBuf::from(root),
            None => app.path().app_local_data_dir()?.join("development"),
        };
        if !root.is_absolute() {
            return Err("CHAOXING_TAURI_DEV_ROOT must be an absolute isolated directory".into());
        }
        Ok(Some(root))
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = app;
        Ok(None)
    }
}

fn launch_backend(app: &tauri::AppHandle) -> Result<backend::BackendLaunch, String> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("CHAOXING_TAURI_DEV_BACKEND") {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err("测试后端路径必须为绝对路径".into());
        }
        return Ok(backend::BackendLaunch::Frozen(path));
    }
    backend::detect_launch(app)
}

fn allowed_navigation(url: &tauri::Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let origin = (url.scheme(), url.host_str(), url.port());
    matches!(
        origin,
        ("http" | "https", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    ) || (cfg!(debug_assertions) && matches!(origin, ("http", Some("localhost"), Some(3000))))
}

/// Serde's derived structs also accept positional sequences. Wire/session DTOs
/// must enter through a map while retaining derived field and duplicate checks.
pub(crate) fn deserialize_object<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct ObjectVisitor<T>(std::marker::PhantomData<T>);

    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for ObjectVisitor<T> {
        type Value = T;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a JSON object")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(self, map: M) -> Result<T, M::Error> {
            T::deserialize(serde::de::value::MapAccessDeserializer::new(map))
        }
    }

    deserializer.deserialize_map(ObjectVisitor(std::marker::PhantomData))
}

fn decode_args<T: DeserializeOwned>(body: &tauri::ipc::InvokeBody) -> Result<T, String> {
    match body {
        tauri::ipc::InvokeBody::Json(value) if value.is_object() => {
            // Deserialize straight from the borrowed value; the old clone
            // duplicated the whole JSON body per command call.
            T::deserialize(value).map_err(|_| "请求参数格式错误".into())
        }
        _ => Err("请求参数格式错误".into()),
    }
}

fn command_args<T: DeserializeOwned>(
    window: &tauri::WebviewWindow,
    ipc: &tauri::ipc::Request<'_>,
) -> Result<T, String> {
    if window.label() != "main"
        || !window
            .url()
            .map(|url| allowed_navigation(&url))
            .unwrap_or(false)
    {
        return Err("禁止访问桌面命令".into());
    }
    decode_args(ipc.body())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApiArgs {
    request: api_proxy::ApiRequest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CancelArgs {
    request_id: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginArgs {
    username: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskArgs {
    // The key is required; null explicitly clears only the task.
    #[serde(deserialize_with = "session_store::required_nullable")]
    task: Option<session_store::SessionActiveTask>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PromptArgs {
    prompt_id: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CloseChoiceArgs {
    action: String,
    remember: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PreferencesArgs {
    close_action: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PreferencesView {
    close_action: &'static str,
    app_version: &'static str,
    install_mode: updater::InstallMode,
}

struct StartupNotice(Arc<Mutex<Option<String>>>);

#[derive(serde::Serialize)]
struct HostStatus {
    #[serde(flatten)]
    backend: backend::BackendStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
}

#[tauri::command]
fn backend_status(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<BackendState>>,
    ipc: tauri::ipc::Request<'_>,
    notice: tauri::State<'_, StartupNotice>,
) -> Result<HostStatus, String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    Ok(HostStatus {
        backend: state.status(),
        notice: notice.0.lock().unwrap_or_else(|e| e.into_inner()).clone(),
    })
}

#[tauri::command]
fn open_repository(
    window: tauri::WebviewWindow,
    ipc: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    open_browser(BrowserPage::Repository)
}

#[tauri::command]
fn open_ocs_docs(window: tauri::WebviewWindow, ipc: tauri::ipc::Request<'_>) -> Result<(), String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    open_browser(BrowserPage::OcsDocs)
}

#[tauri::command]
fn open_release_page(
    window: tauri::WebviewWindow,
    updater_state: tauri::State<'_, Arc<updater::UpdaterState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    let url = updater_state.last_release_page_url();
    open_verified_release_url(&url)
}

enum BrowserPage {
    Repository,
    OcsDocs,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PickDirArgs {
    start_dir: Option<String>,
}

/// Opens the native folder picker and returns the picked directory. The
/// renderer only supplies a start hint; the user always confirms the result.
#[tauri::command]
async fn pick_download_dir(
    window: tauri::WebviewWindow,
    ipc: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    let args: PickDirArgs = command_args(&window, &ipc)?;
    let start = args
        .start_dir
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir());
    #[cfg(windows)]
    {
        // The modal dialog pumps its own message loop, so it must not run on the
        // main thread; rfd's sync API is the supported shape off-thread on Windows.
        tauri::async_runtime::spawn_blocking(move || {
            let mut dialog = rfd::FileDialog::new().set_title("选择下载目录");
            if let Some(start) = start {
                dialog = dialog.set_directory(start);
            }
            Ok(dialog
                .pick_folder()
                .map(|path| path.to_string_lossy().into_owned()))
        })
        .await
        .map_err(|_| "文件夹选择器启动失败".to_string())?
    }
    #[cfg(not(windows))]
    {
        // AppKit (macOS) and GTK3 (Linux) require native file dialogs on the UI thread.
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .app_handle()
            .run_on_main_thread(move || {
                let mut dialog = rfd::FileDialog::new().set_title("选择下载目录");
                if let Some(start) = start {
                    dialog = dialog.set_directory(start);
                }
                let picked = dialog
                    .pick_folder()
                    .map(|path| path.to_string_lossy().into_owned());
                let _ = tx.send(picked);
            })
            .map_err(|_| "文件夹选择器启动失败".to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| "文件夹选择器启动失败".to_string())
        })
        .await
        .map_err(|_| "文件夹选择器启动失败".to_string())?
    }
}

fn open_browser(page: BrowserPage) -> Result<(), String> {
    // Only fixed destinations are supported; no renderer URL or shell arguments.
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let url = match page {
            BrowserPage::Repository => w!("https://github.com/RRRRUDDDD/chaoxing-gui"),
            BrowserPage::OcsDocs => w!("https://docs.ocsjs.com/docs/work"),
        };
        let result = unsafe { ShellExecuteW(None, w!("open"), url, None, None, SW_SHOWNORMAL) };
        if result.0 as isize <= 32 {
            return Err("无法打开系统默认浏览器".into());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let url = match page {
            BrowserPage::Repository => "https://github.com/RRRRUDDDD/chaoxing-gui",
            BrowserPage::OcsDocs => "https://docs.ocsjs.com/docs/work",
        };
        open_external_url_unix(url)
    }
}

#[cfg(not(windows))]
fn open_external_url_unix(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let program = "/usr/bin/open";
    #[cfg(not(target_os = "macos"))]
    let program = "xdg-open";

    let mut child = std::process::Command::new(program)
        .arg(url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "无法打开系统默认浏览器".to_string())?;
    // Reap the launcher child in a short background thread so it never lingers as a zombie.
    let _ = std::thread::Builder::new()
        .name("reap-browser-opener".into())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

fn open_verified_release_url(url: &str) -> Result<(), String> {
    if !updater::is_allowed_release_page_url(url) {
        return Err("发布页地址不受信任".into());
    }
    #[cfg(windows)]
    {
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let wide: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize <= 32 {
            return Err("无法打开系统默认浏览器".into());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        open_external_url_unix(url)
    }
}

#[tauri::command]
async fn api_request(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<BackendState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<api_proxy::ProxyResponse, api_proxy::ProxyError> {
    let args: ApiArgs = command_args(&window, &ipc)
        .map_err(|reason| api_proxy::ProxyError::InvalidRequest { reason })?;
    args.request.validate()?;
    let request = args.request;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || backend::send_api_request(&state, request))
        .await
        .map_err(|_| api_proxy::ProxyError::Network {
            reason: "桌面请求执行失败".into(),
        })?
}

#[tauri::command]
fn api_cancel(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<BackendState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let args: CancelArgs = command_args(&window, &ipc)?;
    if !api_proxy::valid_request_id(args.request_id) {
        return Err("请求编号无效".into());
    }
    Ok(backend::api_cancel(&state, args.request_id))
}

#[tauri::command]
async fn session_read(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<session_store::SessionStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<session_store::SessionData, String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.read().map_err(|_| "无法读取保存的账号".to_string())
    })
    .await
    .map_err(|_| "无法读取保存的账号".to_string())?
}

#[tauri::command]
async fn session_remember_login(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<session_store::SessionStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<session_store::SessionData, String> {
    let args: LoginArgs = command_args(&window, &ipc)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .remember_login(&args.username)
            .map_err(|error| match error {
                session_store::SessionError::Validation(_) => "账号格式错误".into(),
                _ => "无法保存账号，请重试".into(),
            })
    })
    .await
    .map_err(|_| "无法保存账号，请重试".to_string())?
}

#[tauri::command]
async fn session_remember_task(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<session_store::SessionStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<session_store::SessionData, String> {
    let args: TaskArgs = command_args(&window, &ipc)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.remember_task(args.task).map_err(|error| match error {
            session_store::SessionError::Validation(_) => "任务信息格式错误".into(),
            session_store::SessionError::NoLogin | session_store::SessionError::AccountMismatch => {
                "任务账号不匹配".into()
            }
            session_store::SessionError::Io(_) => "无法保存账号，请重试".into(),
        })
    })
    .await
    .map_err(|_| "无法保存账号，请重试".to_string())?
}

#[tauri::command]
async fn session_clear(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<session_store::SessionStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<session_store::SessionData, String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .clear()
            .map_err(|_| "无法清除保存的账号，请重试".to_string())
    })
    .await
    .map_err(|_| "无法清除保存的账号，请重试".to_string())?
}

#[tauri::command]
fn close_prompt_shown(
    window: tauri::WebviewWindow,
    gate: tauri::State<'_, CloseGate>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let args: PromptArgs = command_args(&window, &ipc)?;
    Ok(gate.acknowledge(args.prompt_id))
}

#[tauri::command]
fn close_choice(
    window: tauri::WebviewWindow,
    gate: tauri::State<'_, CloseGate>,
    store: tauri::State<'_, Arc<preferences::PreferencesStore>>,
    state: tauri::State<'_, Arc<BackendState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let args: CloseChoiceArgs = command_args(&window, &ipc)?;
    let action = match args.action.as_str() {
        "cancel" if !args.remember => None,
        "minimize" | "tray" | "exit" => preferences::CloseAction::parse(&args.action),
        _ => return Err("关闭方式无效".into()),
    };
    gate.resolve();
    let Some(action) = action else {
        return Ok(());
    };
    let saved = if args.remember {
        store.set_close_action(action).map_err(|error| {
            state.host_log(&format!("[host] close preference not saved: {error}"));
            "无法保存关闭方式，请重试".to_string()
        })
    } else {
        Ok(())
    };
    match action {
        preferences::CloseAction::Minimize => {
            let _ = window.minimize();
        }
        preferences::CloseAction::Tray => {
            let _ = window.hide();
        }
        _ => window.app_handle().exit(0),
    }
    saved
}

#[tauri::command]
async fn preferences_read(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<preferences::PreferencesStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<PreferencesView, String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        Ok(PreferencesView {
            close_action: store.close_action().as_str(),
            app_version: updater::CURRENT_VERSION,
            install_mode: updater::detect_install_mode(),
        })
    })
    .await
    .map_err(|_| "无法读取关闭方式".to_string())?
}

#[tauri::command]
async fn preferences_write(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, Arc<preferences::PreferencesStore>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<PreferencesView, String> {
    let args: PreferencesArgs = command_args(&window, &ipc)?;
    let action = preferences::CloseAction::parse(&args.close_action).ok_or("关闭方式无效")?;
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        store
            .set_close_action(action)
            .map_err(|_| "无法保存关闭方式，请重试")?;
        Ok(PreferencesView {
            close_action: action.as_str(),
            app_version: updater::CURRENT_VERSION,
            install_mode: updater::detect_install_mode(),
        })
    })
    .await
    .map_err(|_| "无法保存关闭方式，请重试".to_string())?
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct CheckUpdateArgs {
    #[serde(default)]
    force: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UpdateArgs {
    download_url: String,
    version: String,
    sha256: String,
}

/// Check for a newer release on GitHub. Returns `Ok(None)` when the current
/// version is already the latest. Accepts an optional `{ "force": true }`
/// argument (defaults to `false`) while remaining backwards-compatible with `{}`.
#[tauri::command]
async fn check_update(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<BackendState>>,
    updater_state: tauri::State<'_, Arc<updater::UpdaterState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<Option<updater::UpdateInfo>, String> {
    let args: CheckUpdateArgs = command_args(&window, &ipc)?;
    let state = state.inner().clone();
    let updater_state = updater_state.inner().clone();
    let force = args.force;
    tauri::async_runtime::spawn_blocking(move || {
        updater::fetch_latest_with_force(&state, &updater_state, force)
    })
    .await
    .map_err(|_| "更新检查执行失败".to_string())?
}

/// Short delay after returning `InstallOutcome::Launched` so the IPC response
/// reaches the frontend before the host shuts down for the NSIS installer.
const UPDATE_EXIT_DELAY: Duration = Duration::from_millis(150);

fn schedule_post_update_exit<F>(
    outcome: updater::InstallOutcome,
    delay: Duration,
    exit_fn: F,
) -> Option<std::thread::JoinHandle<()>>
where
    F: FnOnce() + Send + 'static,
{
    if outcome != updater::InstallOutcome::Launched {
        return None;
    }
    Some(std::thread::spawn(move || {
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
        exit_fn();
    }))
}

/// Download the installer for the given version, verify its SHA256 digest,
/// push throttled progress events, and relaunch with `/UPDATE /P /R`.
#[tauri::command]
async fn install_update(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Arc<BackendState>>,
    updater_state: tauri::State<'_, Arc<updater::UpdaterState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<updater::InstallOutcome, String> {
    let args: UpdateArgs = command_args(&window, &ipc)?;
    let verified = updater_state.resolve_verified_install_target(
        &args.version,
        &args.download_url,
        &args.sha256,
    )?;
    let state = state.inner().clone();
    let exit_state = state.clone();
    let updater_state = updater_state.inner().clone();
    let app = window.app_handle().clone();
    let exit_app = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        updater::perform_install(
            &state,
            &updater_state,
            &verified.download_url,
            &verified.version,
            &verified.sha256,
            |progress| {
                let _ = app.emit_to("main", updater::PROGRESS_EVENT, progress);
            },
        )
    })
    .await
    .map_err(|_| "更新安装执行失败".to_string())??;

    let _ = schedule_post_update_exit(outcome, UPDATE_EXIT_DELAY, move || {
        if let Some(gate) = exit_app.try_state::<CloseGate>() {
            gate.resolve();
        }
        exit_state.host_log_flush("[host] installer launched; stopping backend and exiting");
        backend::stop_backend_on_exit(&exit_state);
        exit_app.exit(0);
    });

    Ok(outcome)
}

/// Cancel an in-flight update download while it is still in the `downloading`
/// phase. Returns `false` once verification or installer launch has begun.
#[tauri::command]
fn cancel_update_download(
    window: tauri::WebviewWindow,
    updater_state: tauri::State<'_, Arc<updater::UpdaterState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let _: EmptyArgs = command_args(&window, &ipc)?;
    Ok(updater_state.request_cancel())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VideoProxyRegisterArgs {
    url: String,
    #[serde(default)]
    mirrors: Option<Vec<String>>,
    #[serde(default, alias = "video_id")]
    video_id: Option<String>,
    #[serde(default)]
    referer: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VideoProxyUpdateArgs {
    token: String,
    url: String,
    #[serde(default)]
    mirrors: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VideoProxyRevokeArgs {
    token: String,
}

#[tauri::command]
fn video_proxy_register(
    window: tauri::WebviewWindow,
    proxy_state: tauri::State<'_, Arc<video_proxy::VideoProxyState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<video_proxy::VideoProxyRegistration, String> {
    let args: VideoProxyRegisterArgs = command_args(&window, &ipc)?;
    proxy_state.register(args.url, args.mirrors, args.video_id, args.referer)
}

#[tauri::command]
fn video_proxy_update(
    window: tauri::WebviewWindow,
    proxy_state: tauri::State<'_, Arc<video_proxy::VideoProxyState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let args: VideoProxyUpdateArgs = command_args(&window, &ipc)?;
    proxy_state.update(&args.token, args.url, args.mirrors)
}

#[tauri::command]
fn video_proxy_revoke(
    window: tauri::WebviewWindow,
    proxy_state: tauri::State<'_, Arc<video_proxy::VideoProxyState>>,
    ipc: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let args: VideoProxyRevokeArgs = command_args(&window, &ipc)?;
    proxy_state.revoke(&args.token)
}

#[cfg(test)]
mod command_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn p2_object_boundary_rejects_positional_ipc_envelopes() {
        for (name, rejected) in [
            (
                "empty",
                decode_args::<EmptyArgs>(&tauri::ipc::InvokeBody::Json(json!([]))).is_err(),
            ),
            (
                "login",
                decode_args::<LoginArgs>(&tauri::ipc::InvokeBody::Json(json!(["alice"]))).is_err(),
            ),
            (
                "cancel",
                decode_args::<CancelArgs>(&tauri::ipc::InvokeBody::Json(json!([1]))).is_err(),
            ),
            (
                "task",
                decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(json!([null]))).is_err(),
            ),
            (
                "request",
                decode_args::<ApiArgs>(&tauri::ipc::InvokeBody::Json(
                    json!([{"operation":"configRead","payload":null,"requestId":1}]),
                ))
                .is_err(),
            ),
        ] {
            assert!(rejected, "accepted positional {name} envelope");
        }
    }

    #[test]
    fn p2_object_boundary_rejects_nested_api_array() {
        let ipc = tauri::ipc::InvokeBody::Json(json!({"request":["taskLogs",null,1,"t",0]}));
        assert!(decode_args::<ApiArgs>(&ipc).is_err());
    }

    #[test]
    fn p2_object_boundary_rejects_nested_task_array_and_preserves_null() {
        let ipc = tauri::ipc::InvokeBody::Json(json!({"task":["alice","t"]}));
        assert!(decode_args::<TaskArgs>(&ipc).is_err());
        assert!(
            decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(json!({"task":null}))).is_ok()
        );
        assert!(decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(
            json!({"task":{"username":"alice","taskId":"t"}})
        ))
        .is_ok());
        assert!(decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(json!({}))).is_err());
    }

    #[test]
    fn exact_envelope_rejects_credentials_and_extra_arguments() {
        assert!(decode_args::<EmptyArgs>(&tauri::ipc::InvokeBody::Json(
            json!({"password":"synthetic"})
        ))
        .is_err());
        assert!(decode_args::<LoginArgs>(&tauri::ipc::InvokeBody::Json(
            json!({"username":"alice","password":"synthetic"})
        ))
        .is_err());
        assert!(decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(json!({}))).is_err());
        assert!(
            decode_args::<TaskArgs>(&tauri::ipc::InvokeBody::Json(json!({"task":null}))).is_ok()
        );
        assert!(decode_args::<CancelArgs>(&tauri::ipc::InvokeBody::Json(
            json!({"requestId":1,"url":"http://example.test"})
        ))
        .is_err());
        assert!(decode_args::<EmptyArgs>(&tauri::ipc::InvokeBody::Raw(vec![])).is_err());
    }

    #[test]
    fn browser_commands_reject_renderer_destinations_and_arguments() {
        let body = tauri::ipc::InvokeBody::Json;
        assert!(decode_args::<EmptyArgs>(&body(json!({}))).is_ok());
        for rejected in [
            json!({"url": "https://example.test/"}),
            json!({"path": "C:/Windows/System32/cmd.exe"}),
            json!({"args": ["/c", "echo test"]}),
            json!([]),
            json!(null),
        ] {
            assert!(decode_args::<EmptyArgs>(&body(rejected)).is_err());
        }
    }

    #[test]
    fn pick_dir_envelope_accepts_optional_start_dir_only() {
        let body = tauri::ipc::InvokeBody::Json;
        assert!(decode_args::<PickDirArgs>(&body(json!({}))).is_ok());
        assert!(decode_args::<PickDirArgs>(&body(json!({"startDir": "D:/Download"}))).is_ok());
        assert!(decode_args::<PickDirArgs>(&body(json!({"startDir": null}))).is_ok());
        for rejected in [
            json!(["D:/Download"]),
            json!({"startDir": "D:/", "path": "C:/"}),
        ] {
            assert!(
                decode_args::<PickDirArgs>(&body(rejected.clone())).is_err(),
                "accepted {rejected}"
            );
        }
    }

    #[test]
    fn close_and_preference_envelopes_are_exact_objects() {
        let body = tauri::ipc::InvokeBody::Json;
        assert!(decode_args::<PromptArgs>(&body(json!({"promptId": 3}))).is_ok());
        assert!(decode_args::<PromptArgs>(&body(json!([3]))).is_err());
        assert!(decode_args::<PromptArgs>(&body(json!({"promptId": "3"}))).is_err());
        assert!(
            decode_args::<CloseChoiceArgs>(&body(json!({"action": "tray", "remember": true})))
                .is_ok()
        );
        for rejected in [
            json!(["tray", true]),
            json!({"action": "tray"}),
            json!({"action": {"tray": null}, "remember": false}),
            json!({"action": "tray", "remember": "yes"}),
            json!({"action": "tray", "remember": false, "path": "C:/"}),
        ] {
            assert!(
                decode_args::<CloseChoiceArgs>(&body(rejected.clone())).is_err(),
                "accepted {rejected}"
            );
        }
        assert!(decode_args::<PreferencesArgs>(&body(json!({"closeAction": "ask"}))).is_ok());
        assert!(decode_args::<PreferencesArgs>(&body(json!({"closeAction": ["ask"]}))).is_err());
        assert!(decode_args::<PreferencesArgs>(&body(json!({}))).is_err());
    }

    #[test]
    fn navigation_rejects_foreign_origins_and_credentials() {
        for url in ["http://tauri.localhost/", "tauri://localhost/index.html"] {
            assert!(allowed_navigation(&url.parse().unwrap()));
        }
        for url in [
            "https://example.test/",
            "http://tauri.localhost:9999/",
            "http://tauri.localhost@evil.test/",
            "http://user@tauri.localhost/",
            "file:///C:/temp/test.html",
            "data:text/html,test",
            "http://localhost:3001/",
        ] {
            assert!(!allowed_navigation(&url.parse().unwrap()), "accepted {url}");
        }
    }

    #[test]
    fn update_envelopes_require_sha256_and_reject_extra_fields() {
        let body = tauri::ipc::InvokeBody::Json;
        let valid_hash = "a".repeat(64);
        assert!(decode_args::<UpdateArgs>(&body(json!({
            "downloadUrl": "https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.5.0/chaoxing-gui-setup-1.5.0-windows-x64.exe",
            "version": "1.5.0",
            "sha256": valid_hash
        })))
        .is_ok());
        for rejected in [
            json!({"downloadUrl": "https://example.test/setup.exe", "version": "1.5.0"}),
            json!(["https://example.test/setup.exe", "1.5.0", valid_hash]),
            json!({
                "downloadUrl": "https://example.test/setup.exe",
                "version": "1.5.0",
                "sha256": valid_hash,
                "args": ["/S"]
            }),
        ] {
            assert!(
                decode_args::<UpdateArgs>(&body(rejected.clone())).is_err(),
                "accepted {rejected}"
            );
        }
    }

    #[test]
    fn check_update_envelope_is_backward_compatible_and_accepts_optional_force() {
        let body = tauri::ipc::InvokeBody::Json;
        let empty = decode_args::<CheckUpdateArgs>(&body(json!({}))).expect("empty args ok");
        assert!(!empty.force);
        let explicit_false =
            decode_args::<CheckUpdateArgs>(&body(json!({"force": false}))).expect("force false ok");
        assert!(!explicit_false.force);
        let explicit_true =
            decode_args::<CheckUpdateArgs>(&body(json!({"force": true}))).expect("force true ok");
        assert!(explicit_true.force);
        for rejected in [
            json!([]),
            json!([true]),
            json!({"force": "yes"}),
            json!({"force": true, "extra": 1}),
        ] {
            assert!(
                decode_args::<CheckUpdateArgs>(&body(rejected.clone())).is_err(),
                "accepted {rejected}"
            );
        }
    }

    #[test]
    fn post_update_exit_triggers_only_on_launched_after_delay() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::time::Instant;

        // Cancelled downloads must never schedule host exit.
        let cancelled_fired = Arc::new(AtomicBool::new(false));
        let cancelled_flag = cancelled_fired.clone();
        assert!(schedule_post_update_exit(
            updater::InstallOutcome::Cancelled,
            Duration::from_millis(10),
            move || {
                cancelled_flag.store(true, Ordering::Release);
            },
        )
        .is_none());
        assert!(!cancelled_fired.load(Ordering::Acquire));

        // Launched installer schedules delayed backend stop + CloseGate bypass + exit.
        let dir =
            std::env::temp_dir().join(format!("chaoxing-post-update-exit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let state = Arc::new(BackendState::new(dir.join("data"), dir.join("logs")));
        let exit_state = state.clone();
        let gate = Arc::new(CloseGate::default());
        let exit_gate = gate.clone();
        // Simulate an active close prompt that post-update exit must bypass/resolve.
        let _ = gate.on_close_requested(preferences::CloseAction::Ask);
        let exited = Arc::new(AtomicBool::new(false));
        let exited_flag = exited.clone();
        let delay = Duration::from_millis(50);

        let started = Instant::now();
        let handle =
            schedule_post_update_exit(updater::InstallOutcome::Launched, delay, move || {
                exit_gate.resolve();
                backend::stop_backend_on_exit(&exit_state);
                exited_flag.store(true, Ordering::Release);
            })
            .expect("launched outcome must schedule exit task");
        handle.join().expect("exit task finished");
        let elapsed = started.elapsed();

        assert!(
            elapsed >= Duration::from_millis(40),
            "exit task must allow IPC response flush delay, elapsed={elapsed:?}"
        );
        assert!(exited.load(Ordering::Acquire));
        assert_eq!(state.status().phase, backend::BackendPhase::Stopped);
        let host_log = std::fs::read_to_string(dir.join("logs").join("host.log")).unwrap();
        assert!(host_log.contains("[backend] stopped (exit)"));
        // Resolving the gate allows subsequent fresh close prompts (not stuck in Waiting).
        assert!(matches!(
            gate.on_close_requested(preferences::CloseAction::Ask),
            CloseDecision::Prompt(_)
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn video_proxy_envelopes_enforce_exact_objects_and_optional_fields() {
        let body = tauri::ipc::InvokeBody::Json;
        let token = "a".repeat(64);

        let minimal = decode_args::<VideoProxyRegisterArgs>(&body(json!({
            "url": "https://s1.ananas.chaoxing.com/video.mp4"
        })))
        .expect("minimal register args ok");
        assert!(minimal.mirrors.is_none());
        assert!(minimal.video_id.is_none());
        assert!(minimal.referer.is_none());

        let full_camel = decode_args::<VideoProxyRegisterArgs>(&body(json!({
            "url": "https://s1.ananas.chaoxing.com/video.mp4",
            "mirrors": ["https://d0.cldisk.com/video.mp4"],
            "videoId": "vid-1",
            "referer": "https://mooc1.chaoxing.com/"
        })))
        .expect("camelCase register args ok");
        assert_eq!(full_camel.video_id.as_deref(), Some("vid-1"));

        let snake_alias = decode_args::<VideoProxyRegisterArgs>(&body(json!({
            "url": "https://s1.ananas.chaoxing.com/video.mp4",
            "video_id": "vid-2",
            "mirrors": null,
            "referer": null
        })))
        .expect("snake_case video_id alias ok");
        assert_eq!(snake_alias.video_id.as_deref(), Some("vid-2"));

        for rejected in [
            json!(["https://s1.ananas.chaoxing.com/video.mp4"]),
            json!({}),
            json!({
                "url": "https://s1.ananas.chaoxing.com/video.mp4",
                "extra": true
            }),
        ] {
            assert!(
                decode_args::<VideoProxyRegisterArgs>(&body(rejected.clone())).is_err(),
                "accepted invalid register envelope: {rejected}"
            );
        }

        assert!(decode_args::<VideoProxyUpdateArgs>(&body(json!({
            "token": token,
            "url": "https://d0.cldisk.com/new.mp4",
            "mirrors": ["https://mooc1.chaoxing.com/mirror.mp4"]
        })))
        .is_ok());
        assert!(decode_args::<VideoProxyUpdateArgs>(&body(json!({
            "token": token,
            "url": "https://d0.cldisk.com/new.mp4",
            "extra": 1
        })))
        .is_err());

        assert!(decode_args::<VideoProxyRevokeArgs>(&body(json!({
            "token": token
        })))
        .is_ok());
        assert!(decode_args::<VideoProxyRevokeArgs>(&body(json!([token]))).is_err());
        assert!(decode_args::<VideoProxyRevokeArgs>(&body(json!({
            "token": token,
            "force": true
        })))
        .is_err());
    }
}
