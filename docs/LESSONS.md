# LESSONS.md — 工程踩坑与协议边界备忘录

本文档沉淀 `chaoxing-gui` 在学习通协议解析、AI 答题容错、桌面打包更新与前端防误触交互中已验证的经验教训与不可突破的安全边界。新增功能或重构前请先核对相关条目。

---

## 1. 验证码协议边界与 `CAPTCHA_PROTOCOL_VERIFIED`

- **相关源码**：`api/captcha.py`、`api/base.py`、`tests/test_captcha_flow.py`
- **当前状态**：`CAPTCHA_PROTOCOL_VERIFIED = False`（见 `api/captcha.py`）。
- **核心边界**：
  1. `CAPTCHA_PROTOCOL_VERIFIED` **不是**面向用户的开关，而是工程验证闸门：目前仅通过合成 fixture 验证了流程，尚未捕获真实限流拦截/通过样本来证明线上判定、成功响应及 Cookie 写回语义；在具备真实线上抓包证据前严禁盲目改为 `True`。
  2. `is_captcha_response(response, *, inspect_body=True)` 采用窄判定策略：仅识别指向 `https://mooc1.chaoxing.com` 下 `/processVerifyPng.ac` 或 `/html/processVerify.ac` 的重定向（301/302/303/307/308/403），或 200/403 HTML 响应体前 64 KB (`_PEEK_BYTES`) 中的标记。普通 403 必须保持为普通 403，不得误判为验证码页。
  3. **流式下载严禁提前读体**：对文件下载等流式响应必须传入 `inspect_body=False`，否则 `response.text` 会将大文件整包读入内存。

---

## 2. 学习通题型代码映射与归一化陷阱

- **相关源码**：`api/decode.py` (`_get_question_type`)、`api/ai/repos/helpers.py` (`QUESTION_TYPE_ALIASES` / `normalize_question_type_canonical`)、`api/ai/prompts.py` (`normalize_question_type`)、`api/ai/tiku_adapter.py`
- **协议题型码**：
  - `"0"` -> `"single"`（单选题）
  - `"1"` -> `"multiple"`（多选题）
  - `"2"` -> `"completion"`（填空题）
  - `"3"` -> `"judgement"`（判断题）
  - `"4"` -> `"shortanswer"`（简答题）
  - 其他未知代码 -> `"unknown"`
- **历史踩坑**：
  - `decode.py` 对题型代码 `"4"` 输出 `"shortanswer"`，而早期 `normalize_question_type` 仅匹配 `short` / `简答题`，导致简答题被错误回落为“通用题” Prompt，答案格式与题库查重均失准。
  - **防线**：题型别名映射现已收敛为单一真源 `api/ai/repos/helpers.py`（供 `prompts.py` 与 SQLite 仓储共享）；新增题型别名或代码映射时，必须同步检查 `decode.py`、`repos/helpers.py`、`tiku_adapter.py`，并在 `tests/test_decode.py`、`tests/test_quiz_fixtures.py` 与 `tests/test_ai_engine.py` 补充契约断言。

---

## 3. `pyFlag` 暂存 vs 提交语义与统一提交调控

- **相关源码**：`api/base.py` (`study_work`)、`api/homework.py` (`HomeworkService` / `build_homework_payload`)、`api/answer.py` (`get_submit_params` / `normalize_submit_mode`)
- **协议语义**（提交接口 `https://mooc1.chaoxing.com/mooc-ans/work/addStudentWorkNew` 及独立作业 `addStudentWorkNewWeb`）：
  - `pyFlag = "1"`：**仅保存（暂存）**，不触发正式交卷。
  - `pyFlag = ""`：**正式提交**；章节测验提交前由 `WorkResultReader.capture_baseline()` 采样基线，提交后调用 `reader.check()` 核验成绩并返回 `StudyResult.SUCCESS`。
- **触发条件与统一调控**：
  - 章节测验与独立作业均由「答题设置 → 自动提交答题」（`save` / `review` / `auto`）统一调控，默认 `save`（仅保存，不提交）；前端切换为 `auto` 需经过 `ConfirmDialog` 3 秒阅读倒计时确认（`readSeconds={3}`）。
  - 在 `auto` 模式下，仅当题库覆盖率 `>= COVER_RATE * 100` 时才允许 `pyFlag = ""`，否则自动降级为暂存（`pyFlag = "1"`）；在 `review` 模式下，提交前暂停弹出人工核验抽屉，无核验界面时自动降级为暂存。

---

## 4. `font-cxsecret` 字体解密、字表加载边界与 `.ans-latex-moudle` 内联公式还原

- **相关源码**：`api/cxsecret_font.py`、`api/decode.py`、`api/question_images.py`、`tests/test_font_map.py`、`tests/test_quiz_fixtures.py`
- **加密字体边界**：
  1. **严禁基于 `cwd` 查找字表**：Tauri 桌面端启动 Python 后端时工作目录位于用户数据目录而非源码/安装目录。`resource/font_map_table.json`（约 1.6 MB）必须通过 `resource_path()`（优先 `sys._MEIPASS`，其次模块相对路径）按需惰性加载，并在进程内以线程安全单例缓存。
  2. **缺失或损坏字表必须 fail-closed**：字表加载失败或 Base64 TTF 解析失败时抛出 `FontDecodeError`；`decode_questions_info` 捕获后标记 `question["undecodable"] = True` 并回退到无答案路径，**绝不能把未解码的乱码文本送入题库或 AI**。
  3. **康熙部首规整**：超星加密字体还原出的字符可能落在康熙部首区（`U+2F00`–`U+2FD5` 等），必须经 `KX_RADICALS_TAB` 统一映射为标准汉字后再匹配题库。
- **`.ans-latex-moudle` 内联公式直出还原**：
  1. 注意学习通 DOM class 名本身拼写为 `ans-latex-moudle`（不是 `module`），修改选择器时切勿“纠错”改名。
  2. `_extract_title` 与 `_extract_choices` 优先通过 `extract_latex_formula` 读取该节点的 `data` 属性并执行 URI 解码（兼容外层 JSON 引号），非空时直接输出 `[公式: <decoded>]`，不触发图片下载与 OCR，也不写入 `_image_context["urls"]`。
  3. 仅当 `data` 属性缺失或为空时，才回退到现有 OCR / `<img>` 视觉链路。

---

## 5. AI 请求 429 限流冷却、自适应串行降级与 API Key 脱敏

- **相关源码**：`api/ai/rate_limit.py`、`api/ai/llm.py`、`api/privacy.py`、`tests/test_ai_llm.py`
- **429 共享限流与并发收缩**：
  1. `ProviderRateLimiter` 按供应商粒度隔离并维护共享 `cooldown_until`。收到 HTTP 429 后，`parse_retry_after` 解析整数/浮点秒或 HTTP-date（上限 `MAX_RETRY_AFTER_SECONDS = 120.0`），缺失时按指数退避（最多 `MAX_RATE_LIMIT_RETRIES = 3` 次）。
  2. **释锁等待 + 错峰恢复**：`wait_before_request` 在持锁读取截止时间后**必须释锁休眠**，以便并发到达的新 429 可继续延后 `cooldown_until`；恢复放行时按 `DEFAULT_STAGGER_SECONDS = 0.25` 秒错峰，避免惊群重试。
  3. **首次 429 自动降级串行与自动恢复**：触发首个 429 后原子置位 `degraded_serial = True`，后续请求获取串行锁（槽位等待支持 `cancel_check` 轮询取消）；当连续成功 5 次或超过 60 秒无新 429 时自动恢复并行并清空过期 `cooldown_until`，保存 AI 配置（`config.save`）也会重置限流器状态。
- **API Key 与隐私脱敏**：
  1. 上游 LLM 网关（尤其代理/中转服务）报错时常在响应体中回显请求里的密钥。`classify_llm_error` 在分类和截断前**强制**把明文 `api_key` 替换为 `"[已隐藏 API Key]"`。
  2. 所有新增运行日志和报错同样必须经由 `api/privacy.py` 脱敏，禁止将账号密码、Cookie、Token 或明文密钥写入日志与诊断导出。

---

## 6. Tauri / WebView2 打包约束、更新器安全校验与首屏底色对齐

- **相关源码**：`desktop/src-tauri/tauri.conf.json`、`desktop/src-tauri/src/lib.rs`、`desktop/src-tauri/src/updater.rs`、`desktop/src-tauri/src/webview_runtime.rs`、`packaging/chaoxing.spec`、`packaging/chaoxing-backend.spec`、`desktop/scripts/version.py`
- **WebView2 启动门禁与打包约束**：
  1. `webview_runtime.rs` 在创建任何 Tauri 实例、后端进程或数据目录之前检测 Edge WebView2 运行时；未安装或检测失败时弹出原生 Win32 `MessageBoxW`（包含便携版 `Install-WebView2.cmd` 与离线包指引）并以退出码 `3` 终止，禁止落入崩溃或白屏。
  2. PyInstaller 打包脚本锁定 `ddddocr==1.6.1`（见 `tests/test_packaging_specs.py`）；`packaging/chaoxing.spec` 与 `packaging/chaoxing-backend.spec` 共享基础资源清单，但 `web/dist` 仅由独立版 `chaoxing.spec` 打包（后端 spec 禁止重复携带），且后端 spec 必须排除 `pystray` 防止托盘依赖泄漏。
  3. 发布前必须通过 `python desktop/scripts/version.py --check` 校验 `pyproject.toml`、`Cargo.toml`、`Cargo.lock`、`tauri.conf.json`、`web/package*.json`、`desktop/package*.json` 版本号严格一致。
- **自动更新安全边界、SHA256 校验与宿主退出**：
  1. `install_update` 强制校验宿主 `updater_state.last_checked`，仅允许安装经宿主核验的版本/URL/SHA256；下载 URL 严格限定官方 GitHub Releases 前缀并逐跳验证 HTTPS 重定向终址，`CHAOXING_UPDATE_ENDPOINT` 与 loopback HTTP 仅在 `#[cfg(any(test, debug_assertions))]` 下放行。
  2. `updater.rs` 流式下载安装包并边下边计算 SHA256，校验缺失或不匹配时**立即删除临时文件并返回错误**，严禁跳过校验启动未知 `.exe`；安装器启动成功（`InstallOutcome::Launched`）后宿主延时 ~150ms 停止后端并退出释放文件锁。
  3. `cancel_update_download` 仅在 `UpdatePhase::Downloading` 阶段生效；进入 `Verifying` / `Launching` 后锁定取消以消除安装器启动竞态。
  4. `detect_install_mode_in_dir` 以 `uninstall.exe` 存在作为 NSIS 安装版优先判据（因为 NSIS 安装包也会附带 `Start-Chaoxing.cmd`），无 `uninstall.exe` 且存在 `Start-Chaoxing.cmd` / `package-manifest.json` / `.portable` 时判定为 `InstallMode::Portable`；便携版仅允许在系统浏览器打开受信任的 GitHub Releases 页面，禁止执行 NSIS 覆盖安装。
- **首屏底色对齐与防白闪**：
  1. `desktop/src-tauri/tauri.conf.json` 的主窗口 `backgroundColor` 必须与 MD3 浅色外层画布 `#F0F4F9` 对齐（暗色为 `#131314`），并与 `web/index.html` 防闪白样式及 `<meta name="theme-color">` 同步，避免桌面与移动端启动瞬间闪烁。
  2. `web/index.html` 在 React 挂载前通过首屏内联脚本读取 `localStorage` 中的 `chaoxing_theme_preference` 并结合 `prefers-color-scheme` 同步写入 `document.documentElement.dataset.theme`、`colorScheme` 与 `theme-color`（Tauri 2 构建会自动为 `index.html` 内联脚本注入 CSP SHA-256 哈希，无需放宽 `script-src 'self'` 为 `'unsafe-inline'`）。

---

## 7. MD3 前端架构、Tauri 2 CSP 资源防线与全端交互边界

- **相关源码**：`web/vite.config.js`、`web/src/index.css`、`web/src/main.jsx`、`web/src/shell/TaskInterruptHost.jsx`、`web/src/components/ui/ResponsiveSheet.jsx`
- **Tauri 2 严格 CSP 与静态资源约束**：
  1. **禁止 `.woff2` 字体内联**：`tauri.conf.json` 的 CSP 不包含 `font-src data:`，`web/vite.config.js` 必须通过 `build.assetsInlineLimit` 排除 `.woff2`，确保 `web/src/styles/fonts.css` 引用的 Latin 子集可变字体（`Inter Variable` 与 `JetBrains Mono Variable`）始终作为独立本地静态文件输出到 `dist/assets/*.woff2`，不得被内联为 `data:` URL。
  2. **本地图片预览严守 `data:` URL**：CSP 限定 `img-src 'self' data:`，AI 多模态截图与二维码预览必须使用 `data:` URL，禁止改为 `URL.createObjectURL(blob)` 赋值给 `<img src>`。
- **CSS 级联与移动端触控红线**：
  1. `.md-state-layer`（MD3 8%/10%/12% 交互叠层）必须定义在 `@layer components` 而非 `@layer utilities`，否则其默认的 `position: relative` 会覆盖 Tailwind 的 `absolute`/`fixed` 定位工具类（导致输入框内嵌图标错位）。
  2. 登录与人脸验证二维码在浅/暗双主题下强制 `#FFFFFF` 纯白静区，且必须保留 `.qr-safe-img`（严禁 `-webkit-touch-callout: none` 或 `pointer-events: none`），确保 iOS Safari 与微信内置浏览器可长按保存。
  3. 移动端全高页面（`/tutor`、`/graph`）必须为固定底部 `MobileBottomNav` 预留底部占位（并配合 `useVisualViewport` 兜底 iOS 虚拟键盘），常规列表页保持自然流滚动不锁死 `overflow: hidden`。
- **壳层生命周期与双保存边界**：
  1. `web/src/main.jsx` 外层顺序 `ThemeProvider → ErrorBoundary → CloseChoice → DesktopStartup → App` 不得破坏，保证启动期点击关闭窗口仍可弹窗询问。
  2. `/courses` 仅保留任务级决策并维持 500ms 防抖自动保存；`/settings/*` 全页统一采用底部 `UnsavedChangesBar` 显式保存并经 `Promise.allSettled` 并发提交 `/api/config` 与 `/api/ai/rpc`（局部失败保留失败侧脏态重试），杜绝同页半自动半手动割裂。
