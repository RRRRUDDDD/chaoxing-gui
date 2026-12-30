# Chaoxing-GUI Android 版架构设计与 MVP 实施计划（Chaquopy + 极薄 WebView 壳）

- **日期**：2026-12-30
- **状态**：MVP 全部里程碑（Milestone 0–4）代码与构建已落地（待真机实测验收）
- **参考架构**：[IRmsk/pace-forge](https://github.com/IRmsk/pace-forge)（极薄安卓壳 + 前台 Service 本地 HTTP 服务 + 系统 WebView 渲染内置 SPA）
- **适用基线**：`chaoxing-gui` v1.6.0（Python 3.11+ Flask 后端 ~44.2k LOC + React 18/Vite 前端 ~45.4k LOC + Tauri 2 桌面宿主）

---

## 1. 背景与架构决策（ADR）

### 1.1 为什么采用「Chaquopy + 极薄 Android 壳」？

`chaoxing-gui` 与 `pace-forge` 在前后端形态上高度一致：
- 前后端已通过 `/api/*` REST JSON 彻底解耦（无 WebSocket，无后端→前端 SSE，任务/日志/验证码/人脸识别均采用 HTTP 轮询）。
- 前端已具备移动端响应式布局（如 `web/src/shell/MobileBottomNav.tsx`、`useVisualViewport.ts`、`useMediaQuery.ts`），非 Tauri 环境下 `web/src/api/axios.ts` 自动直连同源 `/api`。
- 后端无 Playwright / Selenium / PyQt / Tkinter 等桌面强依赖，全部持久化状态已统一收口至 `CHAOXING_DATA_DIR`（`api/paths.py`）。

但二者存在一个本质差异：`pace-forge` 的后端是纯 Rust 单文件原生二进制，可直接改名 `libpace_forge.so` 塞入 `jniLibs` 用 `ProcessBuilder` 拉起；而 `chaoxing-gui` 的后端是 **44.2k LOC Python 3.11+ 代码**，桌面端用的 PyInstaller 无法交叉编译到 Android Bionic，且 `--onefile` 运行时释放 `.so` 并 `dlopen` 会触发 Android 10+ SELinux W^X 拦截。

因此，最合理、复用率最高（约 **85%~90%** 代码零重写）的等价架构是：
- **用 Chaquopy 进程内 CPython 替代 `ProcessBuilder` 子进程**，在 Android `ForegroundService` 中直接运行现有 Flask/Werkzeug 本地服务；
- **保留 `pace-forge` 的极薄原生壳理念**：仅用约 450~600 行 Kotlin 承载 `WebView`、前台保活服务与少量原生桥接，完全不触碰现有 `desktop/src-tauri/` 桌面端代码。

### 1.2 排除的替代路线

| 路线 | 结论 | 原因 |
| :--- | :--- | :--- |
| 照搬 `pace-forge`（PyInstaller 二进制放 `jniLibs` + `ProcessBuilder`） | 不可行 | PyInstaller 不支持 Android Bionic 且触发 API 29+ W^X 拦截 |
| 复用 `desktop/src-tauri` 做 Tauri 2 Android | 不推荐 | 现有 Rust 依赖大量桌面 crate，且 Tauri Android 仍无法内嵌 Python，形成 Rust + Kotlin/Chaquopy + CPython 三重运行时 |
| 用 Rust/Go 重写 44.2k LOC 后端 | 不推荐 | 工程量数月且与上游 Python 永久分叉 |

### 1.3 MVP 默认决策（实施前可按需覆盖）

1. **分发定位与 SDK**：侧载 APK（非 Google Play），`minSdk = 26`、`compileSdk = 35`、`targetSdk = 33`（对标 `pace-forge`，避免 Android 15 `targetSdk >= 35` 对 `dataSync` 前台服务 24h 内最多运行 6 小时的硬限制）。
2. **ABI**：MVP 默认仅打包 **`arm64-v8a`**（预计包体 ~35~55 MB；本地调试 x86_64 模拟器时可通过 Gradle 属性临时开启 `x86_64`）。
3. **Python 版本**：Chaquopy 16.x/17.x + **Python 3.11**（或 3.13；已做全库 AST 核验，无 3.12+ 专属语法，符合 `pyproject.toml` 的 `>=3.11,<4.0`）。
4. **`lxml` 策略**：
   - **默认推荐**：将 3 个文件中仅有的 14 处 `BeautifulSoup(..., "lxml")`（`api/decode.py` 9 处、`api/homework.py` 2 处、`api/work_result.py` 3 处）改为标准库 `"html.parser"` 并通过现有 `pytest` 回归验证，省去 `libxml2/libxslt` 约 6~10 MB 包体；
   - **保底备选**：若回归发现差异，直接启用 Chaquopy 预编译的 `lxml` ARM64 wheel，后端零改动。
5. **验证码策略**：MVP 剔除 `onnxruntime` 与 `ddddocr`，走现有 `api/captcha.py:CxCaptcha.attempt_with_fallback` 的 Web UI 手动交互回退；后续按需再通过 Kotlin 接入 `com.microsoft.onnxruntime:onnxruntime-android` AAR。

---

## 2. 总体运行架构

```text
┌─────────────────────────────────────────────────────────────────┐
│ MainActivity.kt (singleTask, Edge-to-Edge, System WebView)      │
│  1. 启动 ServerService (传入随机 launchToken + 首选端口 18523)    │
│  2. 轮询就绪 → clearCache(true) → 加载一次性引导 URL:            │
│     http://127.0.0.1:<port>/__android_auth?token=<launchToken>  │
│  3. 后续 WebView 同源访问 / 与 /api/* (自动携带 HttpOnly Cookie) │
│  4. WebChromeClient.onShowFileChooser() 处理 3 处文件上传        │
│  5. @JavascriptInterface("cxAndroid") 处理 blob 下载/主题栏同步  │
└───────────────────────────────┬─────────────────────────────────┘
                                │ Local Loopback (127.0.0.1)
┌───────────────────────────────▼─────────────────────────────────┐
│ ServerService.kt (ForegroundService + PARTIAL_WAKE_LOCK)        │
│  1. 初始化 Chaquopy Python (AndroidPlatform)                     │
│  2. 后台线程调用 chaoxing_android_boot.start(...)                │
│     → 先设置 CHAOXING_DATA_DIR / CHAOXING_ANDROID=1 / os.chdir  │
│     → 再 import app & 调用 init_ai_runtime()                     │
│     → werkzeug make_server("127.0.0.1", port, app, threaded=True)│
│  3. 维护常驻通知、异常日志 android_server.log、优雅停机           │
└─────────────────────────────────────────────────────────────────┘
```

---

## 3. 目标目录结构（源码零复制）

通过 Gradle 构建期任务 `syncPythonSources` 将仓库根目录的 `app.py`、`api/`、`resource/`、`web/dist/` 同步至 `android/app/build/generated/chaoxing_python/` 并加入 Chaquopy `sourceSets.main.python.srcDir(...)`，**不在 Git 中重复存放业务源码**。

```text
chaoxing-gui/
├── app.py                                      # [微调] 支持 CHAOXING_STATIC_DIR 覆盖 STATIC_DIR（保持默认行为不变）
├── api/
│   ├── android_runtime.py                      # [新增 ~130行] 安卓运行入口、固定端口探测、Cookie+Origin 鉴权、优雅停机
│   ├── fs_policy.py                            # [微调] CHAOXING_ANDROID=1 时放行 Android 系统根软链
│   └── course_tool_tasks.py                    # [微调] Android 下 open_download_directory 返回原生引导提示而非 os.startfile
├── packaging/
│   └── requirements-android.txt                # [新增] 精简后的安卓 Python 依赖清单
├── web/src/lib/
│   ├── androidBridge.ts                        # [新增 ~70行] window.cxAndroid 能力检测与类型安全封装
│   └── downloadFile.ts                         # [新增 ~50行] 统一 blob/文件下载出口（兼容浏览器、Tauri、Android）
├── .github/workflows/
│   └── android.yml                             # [新增] CI 构建 web/dist + Gradle 产出 arm64-v8a APK & sha256
└── android/                                    # [新增] 极薄 Android 壳工程
    ├── README.md                               # 本地编译环境要求、调试命令、签名说明
    ├── settings.gradle.kts
    ├── build.gradle.kts                        # AGP 8.7+ / Kotlin / Chaquopy 插件配置
    ├── gradle.properties
    └── app/
        ├── build.gradle.kts                    # Chaquopy Python 配置、ABI 过滤、syncPythonSources 任务、版本读取
        └── src/main/
            ├── AndroidManifest.xml
            ├── res/
            │   ├── xml/
            │   │   ├── network_security_config.xml   # 仅允许 127.0.0.1 明文 HTTP
            │   │   └── file_paths.xml                # FileProvider 路径配置
            │   └── values/
            │       └── themes.xml                    # NoActionBar + 透明系统栏
            ├── python/
            │   └── chaoxing_android_boot.py          # [~40行] Chaquopy 启动包装与日志重定向
            └── java/com/chaoxing/gui/android/
                ├── ChaoxingApp.kt                    # 初始化 Python 平台与通知渠道
                ├── MainActivity.kt                   # WebView 容器、Insets、文件选择器、启动失败日志页、返回键
                ├── ServerService.kt                  # 前台服务、WakeLock、端口/Token 单例状态管理、优雅停机
                ├── AndroidWebBridge.kt               # @JavascriptInterface("cxAndroid") 桥接实现
                └── LogTailer.kt                      # 记录/读取 files/android_server.log 末尾 4KB
```

---

## 4. 关键技术规范与防踩坑细节

### 4.1 后端入口与导入期副作用（`api/android_runtime.py`）

> **必须注意**：`app.py` 在模块顶层即执行 `DATA_DIR = data_dir()`、`task_store = TaskStore(...)`、`app = create_app()`（见 `app.py:72-80`）。

1. **严格的初始化顺序**：
   - `chaoxing_android_boot.py` / `api/android_runtime.py` 必须在 `import app` **之前**设置：
     - `os.environ["CHAOXING_DATA_DIR"] = data_dir`（由 Kotlin 传入 `filesDir.canonicalPath`）
     - `os.environ["CHAOXING_ANDROID"] = "1"`
     - `os.environ["CHAOXING_HEADLESS"] = "1"`
     - `os.environ["CHAOXING_STATIC_DIR"] = static_dir`（指向打包好的 `web/dist`）
     - `os.chdir(data_dir)`
   - 然后再 `import app`，并显式调用 AI 运行时初始化（如 `init_ai_runtime()`）。
2. **禁止使用 `os._exit()`**：
   - 进程内 Chaquopy 与 Android 服务共享进程，绝对不能复用 `api/tray_launcher.py` 或 `desktop_runtime.py` 的 stdin EOF → `os._exit(0)` 逻辑。
   - 停机入口 `stop_android_server()` 需依次执行：`server.shutdown()` → `server.server_close()` → `task_store.close()` → `qr_login_manager.close_all()` → `shutdown_ai_runtime()`。
3. **首选固定端口（解决 `localStorage` 丢失）**：
   - 前端共 **4 处**使用 `localStorage`：
     - `web/src/lib/sessionStore.ts`
     - `web/src/lib/theme.ts`
     - `web/src/lib/downloadDir.ts`
     - `web/src/features/tutor/useAgentChat.ts`
   - 若像 `pace-forge` 一样每次绑定 `127.0.0.1:0`，每次冷启动 Origin 变化会清空上述全部状态。
   - 策略：依次尝试绑定 `18523` 到 `18550`，全部占用时再回退 `0`，绝大多数启动均可保持 `http://127.0.0.1:18523` 稳定不变。
4. **本地回环鉴权（不可直接复用 `api/desktop_runtime.py`）**：
   - `api/desktop_runtime.py:55-63` 会拒绝一切携带 `Origin` 头的请求（`401 bad origin`），且对含 `/` 在内的全部路径强校验 `X-Auth-Token`。这仅适配 Tauri Rust 原生代理，WebView 直连会导致所有 POST 请求失败。
   - 安卓版在 `api/android_runtime.py` 中注册独立中间件：
     - `GET /__android_auth?token=<launch_token>`：校验 `request.host == f"127.0.0.1:{port}"` 且 `hmac.compare_digest(token, launch_token)`；通过后设置 Cookie `cx_android_session=<launch_token>; HttpOnly; SameSite=Strict; Path=/` 并 `302` 重定向至 `/`。
     - `before_request`（作用于 `/api/*`）：
       1. 校验 `request.host == f"127.0.0.1:{port}"`（防 DNS Rebinding）；
       2. 若请求携带 `Origin` 头，必须严格等于 `f"http://127.0.0.1:{port}"`；
       3. 校验 `request.cookies.get("cx_android_session")` 或 `X-Auth-Token` 头与 `launch_token` 匹配（`hmac.compare_digest`）。
   - 优势：**零修改 `web/src/api/axios.ts`**，同时阻止本机其他 Android App 扫描端口后未授权访问 `/api/*`。

### 4.2 依赖清单（`packaging/requirements-android.txt`）

```text
requests>=2.32.5
urllib3>=2.5.0
chardet>=3.0.2,<6.0.0
certifi
pyaes>=1.6.1
beautifulsoup4>=4.14.2
flask>=3.1.2
flask-cors>=5.0.0
loguru>=0.7.3
fonttools>=4.60.1
tqdm>=4.67.1
# Chaquopy 预编译 ARM64 Wheel（api/question_images.py:12 顶层硬导入 PIL，不可直接剔除）
Pillow>=10.1.0
numpy>=1.26.4
# 若不改写 14 处 BeautifulSoup(..., "lxml")，取消下行注释使用 Chaquopy lxml 轮子：
# lxml>=5.0.0,<7.0.0
```

- **明确排除**：`pystray`（win32 专属）、`ddddocr`、`onnxruntime`、`paddleocr`、`cryptography`/`keyring`（`api/secrets_store.py` 已内置纯标准库 `hmac-sha256-ctr` 回退）。

### 4.3 文件系统与软链校验（`api/fs_policy.py`）

- 现状：`api/fs_policy.py:reject_links()` 拒绝所有父目录软链，仅放行 macOS `/var`、`/tmp`、`/etc`。
- 改动：
  1. 在 Android 壳侧传入路径时一律使用 `File.canonicalPath`（默认下载目录设为 `getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS).canonicalPath`）。
  2. 在 `api/fs_policy.py` 中当 `os.environ.get("CHAOXING_ANDROID") == "1"` 时，放行 Android 系统根软链（`/data/data -> /data/user/0`、`/sdcard -> /storage/emulated/0`、`/storage/self/primary -> /storage/emulated/0`）。

### 4.4 Android 原生壳与 WebView 桥接规范

1. **网络安全配置 (`network_security_config.xml`)**：
   - `cleartextTrafficPermitted="false"` 作为全局默认，仅 `<domain includeSubdomains="false">127.0.0.1</domain>` 允许明文 HTTP（比 `pace-forge` 的全局 `usesCleartextTraffic="true"` 更安全）。
2. **`MainActivity.kt` 关键配置**：
   - Manifest：`android:launchMode="singleTask"`、`android:configChanges="orientation|screenSize|keyboardHidden|smallestScreenSize|screenLayout"`，防止转屏/分屏重建 WebView。
   - 生命周期复用：若 `ServerService` 已在运行，直接读取其活跃 `(port, launchToken)`，绝不重复起第二个 Flask 实例。
   - WebView 安全配置：`javaScriptEnabled = true`、`domStorageEnabled = true`、`allowFileAccess = false`、`allowContentAccess = false`、`cacheMode = WebSettings.LOAD_NO_CACHE`；每次启动调用 `webView.clearCache(true)` 防止 APK 升级后加载旧缓存。
   - `shouldOverrideUrlLoading`：仅放行 `http://127.0.0.1:<port>/*`，其余外链使用 `Intent(Intent.ACTION_VIEW, uri)` 交由系统浏览器。
   - `WebChromeClient.onShowFileChooser()`：接入 `ActivityResultContracts.GetContent()`，覆盖前端 3 处 `<input type="file">`：
     - `web/src/features/settings/QueryTesterCard.tsx:353`（或实际路径下对应组件）
     - `web/src/features/settings/ImportExportSheet.tsx:169`
     - `web/src/features/tutor/ChatComposer.tsx:260`
3. **`AndroidWebBridge.kt` (`window.cxAndroid`) 接口契约**：
   - 仅当当前 WebView URL 属于 `http://127.0.0.1:<port>` 时执行敏感操作（校验 `webView.url` origin）。
   - 提供 5 个方法：
     - `saveBase64File(filename: String, mimeType: String, base64Data: String, target: String): String`
       - `target == "gallery"` → 写入 `MediaStore.Images`（二维码保存到相册）
       - `target == "downloads"` → 写入 `MediaStore.Downloads`（日志/配置导出）
       - 返回 JSON `{ "ok": true, "displayPath": "..." }` 或 `{ "ok": false, "error": "..." }`
     - `syncThemeBars(isDark: Boolean)`：同步状态栏与导航栏图标深浅色。
     - `openDownloadsFolder(): Boolean`：通过系统文件管理器 / `FileProvider` 打开下载目录。
     - `requestIgnoreBatteryOptimizations(): Boolean`：跳转系统忽略电池优化设置页。
     - `getShellInfo(): String`：返回 JSON `{ "platform": "android", "versionName": "...", "defaultDownloadDir": "...", "ignoringBatteryOptimizations": true|false }`。
4. **前端最小改动（`web/src/lib/androidBridge.ts` + `downloadFile.ts`）**：
   - 将 5 处 `URL.createObjectURL` + `<a download>` 统一收口到 `downloadBlobFile(blob, filename, { target })`：
     - `QrLoginPanel.tsx`（`gallery`）
     - `FaceVerifyModal.tsx`（`gallery`）
     - `logViewerUtils.tsx`（`downloads`）
     - `ImportExportSheet.tsx`（`downloads`）
     - `tutorHelpers.ts`（`downloads`）
   - 当 `isAndroidShell()` 为 `true` 时，隐藏桌面专属控件：
     - 定时关机（`api/shutdown.py` 对应开关）
     - 本地油猴服务器卡片（`LocalOcsServerCard.tsx`）
     - Tauri 桌面更新与关闭到托盘弹窗

### 4.5 后台保活与长时间刷课稳定性

- `ServerService` 启动即进入前台服务（`IMPORTANCE_LOW` 通知渠道），显示当前运行状态。
- 持有 `PowerManager.PARTIAL_WAKE_LOCK`（推荐：仅在轮询检测到有活跃学习任务时 acquire，任务全部结束时 release；或提供明确开关避免过度耗电）。
- Android 13+ 启动或首次开任务时动态申请 `POST_NOTIFICATIONS` 权限。
- 在首页或任务页对国产 ROM 用户提供“电池优化未忽略”状态提示条，点击调用 `cxAndroid.requestIgnoreBatteryOptimizations()`。
- 进程隔离（可选增强）：若测试发现 Python 偶发崩溃连带 UI 白屏，可将 `ServerService` 标记 `android:process=":backend"` 并通过 `Binder`/广播同步 `(port, token)`。

---

## 5. 分阶段 MVP 实施清单与验收标准

### Milestone 0：后端安卓运行时与依赖解耦（预计 1~2 天）
- [x] 新增 `packaging/requirements-android.txt`。
- [x] 新增 `api/android_runtime.py`（固定端口探测、`/__android_auth` + Cookie/Origin/Host 守卫、`start_android_server` / `stop_android_server`）。
- [x] 微调 `app.py` 支持 `CHAOXING_STATIC_DIR` 环境变量覆盖 `STATIC_DIR`。
- [x] 微调 `api/fs_policy.py` 增加 Android 系统根软链白名单。
- [x] （可选）将 `api/decode.py`、`api/homework.py`、`api/work_result.py` 中 14 处 `BeautifulSoup(..., "lxml")` 替换为 `"html.parser"`。
- [x] 新增 `tests/test_android_runtime.py` 覆盖鉴权、端口回退、软链策略，并运行全量 `pytest` 确保 0 回归。
- **验收**：桌面端 Python 启动 `android_runtime.py`，浏览器访问 `/__android_auth?token=...` 可正常进入前端并调用 `/api/*`；未携带 Cookie 或伪造 `Origin`/`Host` 均返回 `401`。

### Milestone 1：最小可运行 Android APK 骨架（预计 3~5 天）
- [x] 创建 `android/` Gradle + Kotlin + Chaquopy 工程（`minSdk 26` / `compileSdk 35` / `targetSdk 33` / `arm64-v8a`）。
- [x] 编写 Gradle `syncPythonSources` 任务，自动同步 `app.py`、`api/`、`resource/`、`web/dist/`。
- [x] 实现 `ChaoxingApp.kt`、`ServerService.kt`、`chaoxing_android_boot.py`、`LogTailer.kt`。
- [x] 实现 `MainActivity.kt`（加载页、端口探测、WebView 配置、`network_security_config.xml`、启动失败展示 4KB 日志、返回键逻辑）。
- [x] 本地执行 `cd web && npm run build` + `cd android && ./gradlew :app:assembleDebug` 成功打出 APK。
- **验收**：真机安装后成功启动本地 Flask，完成登录与课程列表加载；冷重启 App 后登录态与主题保持不丢失。

### Milestone 2：移动端核心交互与原生桥接（预计 3~4 天）
- [x] 在 `MainActivity.kt` 实现 `WebChromeClient.onShowFileChooser()`，验通 3 处文件选择上传。
- [x] 实现 `AndroidWebBridge.kt`（`cxAndroid`）与 `web/src/lib/androidBridge.ts`、`web/src/lib/downloadFile.ts`。
- [x] 改造 5 处 `blob:` 下载调用点接入 `downloadBlobFile()`。
- [x] 适配 `api/course_tool_tasks.py` 的 `open_download_directory()` 与默认下载目录；前端隐藏桌面专属 UI（关机/油猴卡片/Tauri 更新/托盘提示）。
- [x] 实现 Edge-to-Edge `OnApplyWindowInsetsListener` 与深浅色状态栏同步。
- **验收**：二维码可一键存入系统相册；日志/配置可导出到手机下载目录；文件上传选择器可用；桌面端 Tauri 与纯浏览器模式无行为回退。

### Milestone 3：后台保活与长时运行加固（预计 2~3 天）
- [x] 为 `ServerService.kt` 补充 `PARTIAL_WAKE_LOCK` 管理与通知栏任务状态更新。
- [x] 增加 Android 13+ `POST_NOTIFICATIONS` 申请与“忽略电池优化”引导入口。
- [x] 完善 `MainActivity` 重建复用已有 `ServerService` 端口/Token 逻辑，避免端口冲突与重复拉起后端。
- **验收**：真机锁屏后台运行视频/阅读心跳任务 ≥ 1 小时不中断，切回前台进度与日志连续无断层。

### Milestone 4：CI 自动构建与后续可选增强（预计 1~2 天）
- [x] 新增 `.github/workflows/android.yml`（构建 `web/dist` → Gradle `assembleRelease` → 上传 APK 与 `.sha256`）。
- [x] 编写 `android/README.md`（本地构建依赖、签名密钥配置、真机排错指南）。
- **MVP 之后的二期增强（不阻塞首版）**：
  - 集成 `com.microsoft.onnxruntime:onnxruntime-android` AAR 提供本地验证码推理桥接。
  - 在 Flask 新增轻量 `/api/video-proxy`（透传 Range + `Referer: https://mooc1.chaoxing.com/`）支持手机端实时视频预览。
  - 将 `api/notification.py` 接入 Android 原生通知渠道，并补齐 GitHub Release APK 应用内检查更新。

---

## 6. 后续对话执行指引

在新的对话中直接引用本文件即可开始实施，建议按以下顺序推进：
1. 先确认「第 1.3 节」中的 3 个默认决策（`lxml` 是否改 `html.parser`、ABI 是否仅 `arm64-v8a`、MVP 验证码是否先走手动回退）；
2. 逐个里程碑落地并跑完每阶段验收项（**先完成 Milestone 0 并保证现有 `pytest` 全部通过，再进入 Milestone 1 建 `android/` 工程**）。
