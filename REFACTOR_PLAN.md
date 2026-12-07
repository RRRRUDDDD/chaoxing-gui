# `chaoxing-gui` 分阶段定向重构计划

> **适用范围**：`e:\Downloads\xxt\chaoxing-gui`  
> **核心策略**：**不推倒重写**，按「P0 止血与护栏 → P1 核心单体拆解 → P2 AI 子系统模块化 → P3 存储/配置/前端提质」分阶段小步提交。每个子任务（Sub-phase）应保持**独立可验证、行为等价（除 P0 明确缺陷修复外）、随时可回滚**。

---

## 一、全局红线与工程约束（每个阶段动手前必读）

改动前必须先遵守 [LESSONS.md](LESSONS.md) 与 [DEVELOPMENT.md](DEVELOPMENT.md) 中已验证的安全边界：

1. **验证码边界**：`api/captcha.py` 中 `CAPTCHA_PROTOCOL_VERIFIED = False` 不得改为 `True`；流式下载调用 `is_captcha_response` 时必须保持 `inspect_body=False`。
2. **题型映射四端同步**：任何涉及题型归一化的改动必须同步核对 `api/decode.py`、`api/ai/engine.py`、`api/ai/tiku_adapter.py`、`api/ai/db.py`。
3. **交卷语义不可漂移**：`pyFlag = "1"`（仅保存）与 `pyFlag = ""`（正式提交）逻辑及默认 `save` 策略不得改变。
4. **加密字体与公式边界**：`resource/font_map_table.json` 只能经 `resource_path()` 惰性加载并 fail-closed；DOM 选择器 `.ans-latex-moudle` 拼写不可“纠错”。
5. **限流与脱敏**：429 冷却必须释锁休眠；新增日志与错误消息必须经 `api/privacy.py` 脱敏，严禁明文输出 API Key / Cookie / Token。
6. **兼容优先**：拆分 Python 大文件时，优先在原模块保留公共符号的兼容重导出（Facade / Re-export），逐步迁移内部引用，避免一次性大面积破坏调用方与测试。
7. **范围克制**：本计划**不修改版本号**（不触碰 `version.py --sync`）、**不推倒重写 Rust Tauri 壳**（`desktop/src-tauri/src/` 整体质量很高，仅在 P0 补齐遗漏的代理路由与契约测试）、**不强制引入 TypeScript 或重型前端状态库**。

---

## 二、标准验证命令（每个 Sub-phase 结束后按涉及范围执行）

在 `e:\Downloads\xxt\chaoxing-gui` 目录下运行（如项目使用虚拟环境，将 `python` 替换为 `.\.venv\Scripts\python.exe` 或 `.\.venv-test\Scripts\python.exe`）：

```powershell
# 1. Python 定向测试（先跑受影响测试，Phase 结束跑全量）
$env:PYTHONUTF8 = "1"
python -m unittest discover -s tests -v

# 2. 前端测试、Lint 与构建
npm --prefix web test
npm --prefix web run lint
npm --prefix web run build

# 3. 桌面端契约测试（IPC / 打包 / 脚本）
npm --prefix desktop test

# 4. Rust 桌面壳检查（修改 desktop/src-tauri 时必跑）
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml --check
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml
```

---

## 三、分阶段执行清单（Execution Roadmap）

### Phase 0（P0）：立即止血与防回归护栏

> **目标**：修复已存在的桌面端功能断裂与安全隐患，并建立防回归测试/Lint 护栏。改动小、风险低、收益最高，**建议作为第一个提交优先落地**。

- [x] **0.1 修复 Tauri 桌面端 `quiz-review` 路由缺失并补齐三端路由契约测试**
  - **现状问题**：
    - `app.py:L1257-L1300` 注册了 `POST /api/task/<task_id>/quiz-review`，`web/src/components/StudyProgress.jsx:L223` 已调用该接口；
    - `web/src/api/tauriAdapter.js:L16, L45-L56` 与 `desktop/src-tauri/src/api_proxy.rs:L8-L24, L132-L163` 均遗漏了该路由，导致桌面端开启 `review` 模式后点击提交人工核验直接报 `请求参数格式错误`。
    - 另外 `api/ai/routes.py:L226-L242` 的独立端点 `/api/ai/platforms/discover-models` 已由 `/api/ai/rpc` 替代且不在 Tauri 白名单中，需确认是否仍有外部/测试依赖，无依赖则清理或在契约白名单注释中显式归类。
  - **具体改动**：
    1. `web/src/api/tauriAdapter.js`：将 `quiz-review` 加入 `TASK_ACTION_RE` 与动作映射表（`taskQuizReview`）。
    2. `desktop/src-tauri/src/api_proxy.rs`：`ApiOperation` 枚举新增 `TaskQuizReview`，补齐 `route()`（`("POST", "/api/task/{id}/quiz-review")`）、`needs_task_id()` 与对应 Rust 单测。
    3. `web/src/api/tauriAdapter.test.js`（如已有则补充，否则新增）：验证 `POST /task/<id>/quiz-review` 正确映射为 `taskQuizReview` 并携带 `taskId` 与 `payload`。
    4. `desktop/tests/ipc-contract.test.mjs`：新增静态契约测试，解析 `app.py` 暴露的 `/api/...` 路由（排除明确豁免的纯本地开发/兼容端点）、`web/src/api/tauriAdapter.js` 与 `desktop/src-tauri/src/api_proxy.rs`，确保三端路由表与操作名长期同步、不再静默漂移。
  - **验收标准**：`npm --prefix web test`、`npm --prefix desktop test`、`cargo test` 全部通过；桌面端人工核验路由完整打通。

- [x] **0.2 收紧本地 OCS HTTP 服务安全边界（`api/ai/ocs_server.py`）**
  - **现状问题**：`api/ai/ocs_server.py:L34-L50` 始终返回 `Access-Control-Allow-Origin: *`，且当 `localServerToken` 为空时 `_check_token()` 直接返回 `True`，任意网页均可跨域调用本地 `127.0.0.1` 接口读取题库并盗刷用户的 LLM API 额度；Token 比对使用普通 `==`。
  - **具体改动**：
    1. 在 `api/ai/ocs_server.py` 中将 Token 比对改为 `hmac.compare_digest`。
    2. 收紧无 Token 行为：开启本地 OCS 服务时若未配置 `localServerToken`，自动生成并持久化一个随机高熵 Token（或要求显式开启兼容开关/强制携带 Token，需核对 `web/src/components/ai/ModelSettingsTab.jsx` 展示的 OCS JSON 配置模板确保一键复制自动带上该 Token，不降低用户体验）。
    3. 收紧 CORS：仅允许明确受信任来源（如 `mooc1.chaoxing.com` 等学习通域名，或仅在带有效 Token / 非浏览器脚本场景下放行），避免任意第三方站点静默探测。
    4. 在 `tests/test_ai.py` 或新增 `tests/test_ocs_server.py` 中补充无 Token 拒绝、错 Token 401、正确 Token 200 与 CORS 响应头测试。
  - **验收标准**：安全单测通过，现有前端 OCS 配置复制体验无缝衔接。

- [x] **0.3 补齐 CI 静态检查门禁**
  - **具体改动**：
    1. 先在本地运行 `npm --prefix web run lint`，修复存量 ESLint 错误（如存在）。
    2. 在 `.github/workflows/main.yml` 的 `test-web` job 中加入 `npm --prefix web run lint`。
    3. 在 `pyproject.toml` 中增加轻量 `ruff` 配置（初期只启用高信噪比规则如 `E9`, `F63`, `F7`, `F82` / `F401` 防语法错误、未定义变量与死导入，避免大面积格式抖动），视 CI 意愿加入 `test-backend`。
  - **验收标准**：`npm --prefix web run lint` 零错误通过，CI workflow 语法校验无误。

---

### Phase 1（P1）：核心 Python 单体拆解与循环依赖清理

> **目标**：把体积最大、职责最混杂的两个核心文件（`api/decode.py`、`app.py`）拆清边界，并消除已形成隐患的循环导入与跨模块重复代码。

- [x] **1.1 拆分 `api/decode.py`（1909 行）→ 剥离 `api/ocr.py`**
  - **现状问题**：`api/decode.py:L58-L621`（~560 行）是完整的 OCR 引擎、图像预处理、内存 LRU + 磁盘持久化缓存与 HTTP/Vision 调度；`L624-L1909` 才是超星 HTML/JSON 爬虫解析。
  - **具体改动**：
    1. 新建 `api/ocr.py`，将 `decode.py` 中的 OCR 引擎管理、`_OcrPersistentCache`、分片锁、图片预处理、远程/本地 OCR 调度整体迁入。
    2. `api/decode.py` 改为调用 `api/ocr.py`，仅保留对外公开入口的兼容重导出（明确哪些符号属于公共 API）。
    3. **关键注意点**：`tests/test_ocr.py:L99-L111` 直接对 `decode._OCR_URL_CACHE`、`decode._PADDLE_OCR_ENGINE`、`api.decode.requests.Session` 等内部全局变量做 `patch.object`！迁移时必须同步更新 `tests/test_ocr.py` 及所有 `api/` 内部引用指向 `api.ocr`，避免测试 patch 失效（打在旧模块的别名上却没打到新模块）。
    4. 检查 `chaoxing.spec` / `chaoxing-backend.spec` 与 `tests/test_packaging_specs.py` 是否需要显式包含新模块或受 hiddenimports 影响。
  - **验收标准**：`test_ocr.py`、`test_decode.py`、`test_decode_jobs.py`、`test_quiz_fixtures.py`、`test_packaging_specs.py` 全量通过；`api/decode.py` 降至 ~1300 行以下且不含任何 OCR 引擎实现。

- [x] **1.2 拆分 `app.py`（1868 行）并切断 `app -> main` 反向依赖**
  - **现状问题**：`app.py` 塞入 7 类职责，且在 `app.py:L46` 直接 `import main as main_module` 复用 CLI 脚本里的课程初始化与执行函数；此外 `resume_study` (`L1135-L1186`) 与 `_ChaoxingAgentBridge.resume_task` (`L1512-L1558`) 重复 ~45 行恢复逻辑；模块导入即产生副作用（初始化 `task_store`、注册 `atexit`、绑定环境变量）。
  - **具体改动**：
    1. 新建 `api/study_runner.py`：把当前位于 `main.py` 中被 `app.py` 和 `main.py` 共同使用的 `init_chaoxing`、`filter_courses`、`process_course` 等核心任务执行逻辑下沉至 `api/` 层，让 `main.py` 和 `app.py` 单向依赖 `api/study_runner.py`（`main.py` 保留符号重导出兼容现有 `tests/test_main_config.py` 等）。
    2. 新建 `api/web_tasks.py`（或 `api/study_service.py`）：迁出 `_StudyProgress`、`_run_study_task`、统一的 `start_study_task()` / `resume_study_task()` 服务函数，让 Flask 路由 `resume_study` 与 `_ChaoxingAgentBridge.resume_task` 共用同一份实现，消除 45 行重复代码。
    3. 新建 `api/agent_bridge.py`：迁出 `_ChaoxingAgentBridge`（276 行）。
    4. 新建 `api/tray_launcher.py`：迁出独立 exe 托盘（`pystray`）、无头模式、Tauri 模式启动引导（`L1647-L1868`），注意遵守 `LESSONS.md` 中 `chaoxing-backend.spec` 排除 `pystray` 的约束。
    5. `app.py` 收敛为 `create_app()` 工厂 + 路由注册 + 顶层向后兼容 `app = create_app()`（保障 `tests/test_app.py`、`tests/test_tauri_entry_contract.py`、`tests/test_tray.py` 平滑过渡）。
  - **验收标准**：`test_app.py`、`test_task_*.py`、`test_course_tool_api.py`、`test_tray.py`、`test_tauri_entry_contract.py`、`test_main_config.py` 全量通过；`app.py` 降至 ~500 行以内，零 `import main`。

- [x] **1.3 解除核心循环导入并消除 `base.py` / `homework.py` / `course_tools.py` 重复代码**
  - **现状问题**：
    - 循环导入：`api/captcha.py:L22` ↔ `api/captcha_ocr.py:L115`；`api/answer.py:L479-L494` ↔ `api/ocs_tiku.py:L26` & `api/ai/tiku_adapter.py:L14-L48`（且直接导入私有函数）。
    - 重复代码：`api/base.py:L1095-L1173` 与 `api/homework.py:L840-L905` 重复实现人工核验答案归一化与 SQLite + `CacheDAO` 双写；`api/homework.py:L907-L959` 与 `api/course_tools.py:L228-L306` 重复实现带取消/等待/验证码处理的 HTTP 请求封装，且 `homework.py:L30` 跨模块导入 `course_tools.py` 私有函数 `_check_html`、`_scalar`。
  - **具体改动**：
    1. 抽取公共低层模块 `api/http_helpers.py`（共享取消检查、带验证码拦截的 HTTP 请求封装、`_check_html` / `_scalar` 公开化命名），供 `CourseTools` 和 `HomeworkService` 共用。
    2. 抽取 `api/review_sync.py`（或纳入 `api/answer.py` 公共子模块）：统一人工核验纠错答案格式化与 AI 题库 + `CacheDAO` 回写，替换 `base.py` 和 `homework.py` 中的重复实现。
    3. 抽离 `api/tiku_base.py`（放 `Tiku` 抽象基类、公共辅助函数、公开化的 OCR 标题预处理），打破 `answer.py` ↔ `ocs_tiku.py` / `tiku_adapter.py` 循环依赖；抽离共享常量/协议类型打破 `captcha.py` ↔ `captcha_ocr.py` 双向互导。
  - **验收标准**：`test_captcha_*.py`、`test_ocs_tiku.py`、`test_ai_tiku_adapter.py`、`test_homework.py`、`test_course_tools.py`、`test_quiz_review.py` 全量通过；新增一项导入图检查确认核心模块间无环。

---

### Phase 2（P1）：AI 子系统模块化（`api/ai/`）

> **目标**：拆解 `api/ai/agent_tools.py`（1541 行）与 `api/ai/engine.py`（1602 行）两个超长过程式单体，收口 `routes.py` 重复逻辑。

- [x] **2.1 拆分 `api/ai/agent_tools.py`（1541 行）为 `api/ai/tools/` 注册表结构**
  - **现状问题**：`build_agent_tools`（390 行 Schema）、`execute_agent_tool`（528 行巨型 `if/elif`）、`run_agent_loop`（282 行）全部堆在单文件。
  - **具体改动**：
    1. 创建 `api/ai/tools/` 子包：
       - `registry.py`：统一工具声明（name / schema / handler）注册机制，彻底消灭 528 行 `if/elif`。
       - `chaoxing_tools.py`：课程/任务/作业/配置相关工具。
       - `bank_tools.py`：题库查询、导入导出、练习相关工具。
       - `graph_tools.py`：知识图谱与 FSRS 复习工具。
       - `loop.py`：`run_agent_loop` 与 ReAct 兜底解析逻辑。
    2. `api/ai/agent_tools.py` 保留薄门面重导出（`build_agent_tools`、`execute_agent_tool`、`run_agent_loop`），确保现有测试与调用方零改动兼容。
  - **验收标准**：`test_ai.py`、`test_ai_engine.py` 全量通过；新增工具注册表完备性单测（每个 Schema 都有对应 handler，无孤立分支）。

- [x] **2.2 拆分 `api/ai/engine.py`（1602 行）**
  - **现状问题**：`answer_question` 单函数 426 行，`answer_questions_batch` 253 行，`_solve_text_batch` 132 行，Prompt 构造、多模型投票、批处理拆包、联网搜索、结果校验全耦合在一起。
  - **具体改动**：
    1. 拆出 `api/ai/prompts.py`：题型归一化（严守 `LESSONS.md` §2）、系统/用户 Prompt 构造、LLM 输出解析与答案格式校验。
    2. 拆出 `api/ai/batch_solver.py`：批量题组拆包、`_solve_text_batch`、批量回退逻辑。
    3. 拆出 `api/ai/voting.py`（可选，视拆完后 `engine.py` 体量决定）：多模型并发投票与置信度聚合。
    4. `api/ai/engine.py` 保留 `AIEngine` 门面类与公共导出（含 `normalize_question_type` 兼容导出），目标降至 ~500 行以内。
  - **验收标准**：`test_ai_engine.py`、`test_ai_llm.py`、`test_ai_tiku_adapter.py`、`test_rate_limiter.py` 全量通过。

- [x] **2.3 整理 `api/ai/routes.py`**
  - **具体改动**：
    1. 将每次 `/api/ai/rpc` 请求都重建的 49-lambda `_handlers()` 字典抽为模块级/初始化期静态路由表（或装饰器注册）。
    2. 合并 `agent.chat` 与 `agent.chat.start`（`L161-L194`）重复的 14 行参数提取逻辑。
    3. 清理 Phase 0.1 已确认废弃的冗余 REST 路由（如适用）。
  - **验收标准**：`test_ai.py` 与前端 `AIWorkspace.test.jsx` 通过。

---

### Phase 3（P2）：持久化、配置单一真源与前端巨型组件瘦身

> **目标**：解决 SQLite 锁与连接开销、消除双配置同步隐患，并拆解前端最难维护的 3 个千行 AI 页面。

- [x] **3.1 重构 `api/ai/db.py`（1474 行）：连接管理优化 + 领域 Repository 拆分**
  - **现状问题**：`AIDB._connect()`（`L102-L119`）每次读写都在全局 `RLock` 内 `os.makedirs` → `sqlite3.connect` → `PRAGMA journal_mode=WAL` → `PRAGMA foreign_keys=ON` → `commit` → `close`，完全抵消 WAL 并发读优势；单类 1379 行混杂 7 个领域。
  - **具体改动**：
    1. 初始化期一次性执行 `os.makedirs` 与 `PRAGMA journal_mode=WAL`（设置 `busy_timeout`）。
    2. 改为线程局部连接（`threading.local()`）+ 仅对写事务加锁（或基于独立读/写连接策略），并在 `AIDB.close()` / `atexit` 干净回收连接；同时验证临时目录测试结束后 Windows 文件句柄可正常删除（**Windows 上 SQLite 未关闭句柄会导致 `TemporaryDirectory` 清理报 `PermissionError`，需重点测试**）。
    3. 按领域拆分为 `api/ai/repos/`（`folders.py`、`questions.py`、`graph.py`、`sessions.py`、`logs.py`），`AIDB` 作为组合门面保持原有方法签名 100% 兼容。
  - **验收标准**：`test_ai.py`、`test_ai_config.py`、`test_ai_engine.py` 全量在 Windows 上通过（无文件句柄泄漏）。

- [x] **3.2 收敛双配置文件双向同步（`web_config.json` ↔ `ai_config.json`）**
  - **现状问题**：`ai_enabled`、`ai_priority` 在两个配置文件间有三处双向同步胶水（`app.py:L236-L275, L303-L304`、`api/ai/routes.py:L252-L260`、`api/ai/agent_tools.py:L719-L727`）。
  - **具体改动**：
    1. 明确 `ai_config.json` 为 `ai_enabled` / `ai_priority` 的**单一事实来源**（Single Source of Truth）。
    2. `GET /api/config` 读取 `web_config.json` 时从 `AIConfigStore` 动态合入这两个字段；`POST /api/config` 写入时直接委托 `AIConfigStore` 更新，不再落盘两份副本；保留旧 `web_config.json` 一次性迁移兜底（仅当 `ai_config.json` 尚未存在时沿用旧值）。
    3. 删除所有反向同步胶水并补充配置一致性测试。
  - **验收标准**：`test_app.py`、`test_ai_config.py` 与前端设置页测试通过。

- [x] **3.3 拆分前端 3 个超千行 AI Tab 组件**
  - **现状问题**：`StudyGraphTab.jsx`（1271 行，32 `useState`）、`QuestionBankTab.jsx`（1134 行，31 `useState`）、`ModelSettingsTab.jsx`（1118 行，20 `useState`）高度膨胀；且 `QuestionBankTab.jsx:L99-L110` 在 render 主体中直接调用 `setState`，与 `ModelSettingsTab.jsx:L100-L114` 的 `useEffect + ref` 模式不一致。
  - **具体改动（逐个 Tab 拆，拆一个测一个）**：
    1. **`StudyGraphTab.jsx`**：拆出 `study-graph/layout.js`（纯树布局算法，可写纯函数单测）、`study-graph/GraphCanvas.jsx`（SVG 拖拽缩放画布）、`study-graph/GraphModals.jsx`（节点/边/学科/关联题目弹窗）、`study-graph/FsrsReviewPanel.jsx`。
    2. **`QuestionBankTab.jsx`**：修复 `L99-L110` render 期 `setState` 改为统一 `useEffect` 消费 `intent`；拆出 `question-bank/FolderTreeSidebar.jsx`、`question-bank/QuestionEditorModal.jsx`、`question-bank/ImportExportModal.jsx`。
    3. **`ModelSettingsTab.jsx`**：按现有三套子视图拆为 `model-settings/ProvidersPanel.jsx`、`model-settings/RoleRoutingPanel.jsx`、`model-settings/IntegrationsPanel.jsx`（联网搜索 + 双题库协同 + 本地 OCS）。
  - **验收标准**：`npm --prefix web test`、`npm --prefix web run lint`、`npm --prefix web run build` 全量通过。

---

### 可选后续（P3 / 视维护节奏决定）

- [x] **清理宽泛吞异常**：将 12 处宽泛 `except Exception: pass`（见审计清单：`api/base.py:L1116`、`api/answer.py:L201`、`api/ai/agent_tools.py:L753, L1296`、`api/ai/engine.py:L365, L730`、`api/ai/llm.py:L67`、`api/ai/study_ai.py:L361, L410`、`api/shutdown.py:L199`、`app.py:L1742`、`main.py:L836`）至少改为 `logger.debug(...)`（经 `redact` 脱敏），避免掩盖静默回归。
- [ ] **Rust `backend.rs` 轻量整理**：若后续要改桌面后端托管逻辑，可顺手把 `desktop/src-tauri/src/backend.rs`（1305 行）里的 `LogFile`（`L348-L411`）和 `RequestRegistry`（`L108-L218`）拆为独立子模块。
- [ ] **敏感配置文件权限加固**：为 `ai_config.json`、`web_config.json`、`.cookies/` 评估 Windows 当前用户 ACL 收紧或 DPAPI 密钥加密（需考虑便携版迁移兼容性）。

---

## 四、下个对话如何启动工作（交接说明）

下个新对话可以直接这样开场：

> 「请阅读 `chaoxing-gui/REFACTOR_PLAN.md` 和 `chaoxing-gui/LESSONS.md`，按计划执行 **Phase 0**（先完成 0.1、0.2、0.3），每完成一个子项运行对应的验证命令并更新 `REFACTOR_PLAN.md` 中的勾选状态。」

**执行节奏建议**：
- 每个对话聚焦 **1 个 Phase（或 1–2 个 Sub-phase）**，完成后跑完对应测试并提交一个干净的 commit，避免单个对话上下文过长或 diff 过大。
- 每完成一个子项，顺手把本文件对应的 `- [ ]` 勾选为 `- [x]`，并在底部追加简短的变更/遗留备忘。

---

## 五、执行日志（由后续对话追加）

- **2026-12-07 | Phase 0.1**：已补齐 `web/src/api/tauriAdapter.js` 与 `desktop/src-tauri/src/api_proxy.rs` 的 `taskQuizReview`（`POST /api/task/{id}/quiz-review`）路由与单测，并在 `desktop/tests/ipc-contract.test.mjs` 新增 Flask / `tauriAdapter.js` / `api_proxy.rs` 三端路由静态契约校验（显式豁免 `GET /api/health` 与保留测试兼容的 `POST /api/ai/platforms/discover-models`）。验证通过：`npm --prefix web test`、`npm --prefix desktop test`（97/97）、`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`（104/104）。
- **2026-12-07 | Phase 0.2**：已加固 `api/ai/ocs_server.py` 与 `api/ai/routes.py`（Token 改用 `hmac.compare_digest` UTF-8 恒定时间比对；空 Token 严格 fail-closed 返回 401，启动或启用本地 OCS 服务时通过 `ensure_token()` 自动生成并持久化 24 字节 URL-safe 随机 Token 并自动注入 `ocsConfigJson` 的 `Authorization: Bearer` 请求头；CORS 收紧为仅对 `https://*.chaoxing.com`、`https://*.xuexi365.com` 及 `localhost`/`127.0.0.1` 反射 `Access-Control-Allow-Origin` + `Vary: Origin`，拒绝第三方 `OPTIONS` 预检返回 403）。新增 `tests/test_ocs_server.py`，验证 `test_ocs_server.py`、`test_ai.py`、`test_ai_config.py` 共 24 项测试全部通过。
- **2026-12-07 | Phase 0.3**：已修复 `web/src/components/CourseSelection.jsx` 存量 3 处 `react-hooks/refs` ESLint 错误（将 `settingsRef`/`selectedCoursesRef`/`savedSnapshotRef` 同步迁入前置 `useEffect`）；在 `pyproject.toml` 新增轻量 `[tool.ruff]` 规则（`E9`、`F63`、`F7`、`F82`、`F401`），清理全库 8 处死导入（`api/ai/db.py`、`api/ai/study_ai.py`、`api/decode.py`、`tests/test_homework.py`、`tests/test_paths.py`）；在 `requirements-test.txt` 新增 `ruff>=0.8.0`，并在 `.github/workflows/main.yml` 中为 `test-web` 加入 `npm --prefix web run lint`、为 `test-backend` 加入 `python -m ruff check .`。全量终验通过：`uvx ruff check .` 零错误、`pyproject.toml`/`main.yml` 语法校验通过、Python 全量单测 642/642 通过、`npm --prefix web run lint` 零错误、`npm --prefix web test` 360/360 通过、`npm --prefix web run build` 通过、`desktop/tests/ipc-contract.test.mjs` 3/3 通过。
- **2026-12-07 | Phase 1.1**：已将 `api/decode.py` 中的 OCR 引擎管理、图像预处理、内存 LRU 缓存、`_OcrPersistentCache` 磁盘持久化缓存及外部视觉/本地/HTTP OCR 调度整体剥离至 `api/ocr.py`（对外提供 `ocr_image_to_text` 及兼容别名 `_ocr_image_to_text`）；`api/decode.py` 降至 1313 行并保留 `ocr_image_to_text` / `_ocr_image_to_text` 兼容重导出；同步更新 `api/answer.py` 与 `tests/test_ocr.py` 引用及 patch 目标至 `api.ocr`；核对 `packaging/spec_common.py` 通过 `collect_submodules("api")` 自动收集新模块。验证通过：`test_ocr.py`、`test_decode.py`、`test_decode_jobs.py`、`test_quiz_fixtures.py`、`test_packaging_specs.py`、`test_question_images.py`、`test_font_map.py` 共 73/73 通过，`ruff check .` 零错误。
- **2026-12-07 | Phase 1.2**：已将 `main.py` 中的核心学习调度逻辑下沉至 `api/study_runner.py`（`main.py` 保留符号重导出兼容 CLI 及单测），从 `app.py` 剥离 `api/web_tasks.py`（含 `StudyProgress`、`run_study_task` 及统一的 `start_study_task`/`start_course_tool_task`/`resume_study_task`，消除 Flask 与 AgentBridge 约 45 行重复恢复逻辑）、`api/agent_bridge.py`（`ChaoxingAgentBridge`）与 `api/tray_launcher.py`（惰性导入 `pystray` 严守 `chaoxing-backend.spec` 排除约束）；`app.py` 收敛为 `create_app()` 工厂 + 路由注册 + 顶层 `app = create_app()`（516 行，零 `import main`），并同步更新相关单测的 `api.study_runner` patch 目标。验证通过：`test_app.py`、`test_task_*.py`、`test_course_tool_api.py`、`test_tray.py`、`test_tauri_entry_contract.py`、`test_main_config.py`、`test_scheduler.py`、`test_study_results.py`、`test_shutdown.py`、`test_homework.py`、`test_quiz_review.py`、`test_ai.py`、`test_desktop_runtime.py` 全部通过，`ipc-contract.test.mjs` 3/3 通过，`ruff check .` 零错误。
- **2026-12-07 | Phase 1.3**：已抽取 `api/http_helpers.py`（统一取消检查、可取消等待、带验证码拦截的 HTTP 请求封装且严格保持流式下载 `inspect_body=False`，公开 `check_html`/`scalar`/`ToolCancelled`/`NetworkRequestError` 供 `api/course_tools.py` 与 `api/homework.py` 共用，消除跨模块私有函数导入）；抽取 `api/review_sync.py` 统一 `api/base.py` 与 `api/homework.py` 的人工核验答案归一化及 AI SQLite + `CacheDAO` 双写；抽取 `api/tiku_base.py` 承接 `Tiku` 基类、`CacheDAO` 及公开化的 `apply_ocr_to_title_if_needed`/`has_ocs_tiku_config`，由 `api/answer.py` 注册具体题库工厂打破 `answer ↔ ocs_tiku / ai.tiku_adapter` 环；将 `captcha_ocr()` 单例加载迁入 `api/captcha_ocr.py` 打破 `captcha ↔ captcha_ocr` 环（保持 `CAPTCHA_PROTOCOL_VERIFIED = False` 不变）；新增 `tests/test_import_graph.py` 静态验证 `api/` 无循环导入且 `app.py`/`api/` 不反向依赖 `main.py`。Phase 1 全量终验通过：Python 全量单测 644/644 通过、`npm --prefix desktop test` 97/97 通过、`ruff check .` 零错误。
- **2026-12-07 | Phase 2.1**：已将 `api/ai/agent_tools.py`（1541 行）拆分为 `api/ai/tools/` 注册表子包（`registry.py` 统一 `ToolSpec`/`ToolRegistry`/`ToolContext` 声明与分发、`chaoxing_tools.py` 10 项学习通工具、`bank_tools.py` 6 项题库/搜题/刷题工具、`graph_tools.py` 3 项总览/图谱/复习工具、`loop.py` 多步工具循环与 ReAct 兜底解析、`__init__.py` 聚合默认注册表）；`api/ai/agent_tools.py` 收敛为 45 行兼容门面，外部调用零改动。新增 `tests/test_agent_tools_registry.py` 校验 19 个工具 Schema、handler、label、read-only 与 summarizer 完备性及防重注册。验证通过：`test_ai.py`、`test_ai_engine.py`、`test_agent_tools_registry.py`、`test_import_graph.py`、`test_packaging_specs.py` 共 33/33 通过，`uvx ruff check .` 零错误。
- **2026-12-07 | Phase 2.2**：已将 `api/ai/engine.py`（1602 行）拆分为 `api/ai/prompts.py`（严格保持 `LESSONS.md` §2 题型归一化与系统/用户 Prompt、LLM 输出解析与校验）、`api/ai/voting.py`（多模型并发执行、视觉直答、纠偏重试、总结复核与多数投票）与 `api/ai/batch_solver.py`（题目图片收集、共享材料分组批量作答及自动单题降级）；`api/ai/engine.py` 收敛为 461 行 `AIEngine` 门面并保留全部公共导出与 `call_model` 注入点。验证通过：`test_ai_engine.py`、`test_ai_llm.py`、`test_ai_tiku_adapter.py`、`test_rate_limiter.py`、`test_ai.py`、`test_quiz_fixtures.py`、`test_quiz_retry.py`、`test_import_graph.py` 共 54/54 通过，`uvx ruff check .` 零错误。
- **2026-12-07 | Phase 2.3**：已将 `api/ai/routes.py` 中每次请求重建的 50 项 `_handlers()` 字典抽取为模块级静态路由表 `RPC_HANDLERS`（按需注入 `_RpcContext`），抽取共享的 `_extract_agent_chat_kwargs()` 合并 `agent.chat` 与 `agent.chat.start` 的重复参数解析，并统一异常日志 `redact()` 脱敏；保留受 `tests/test_ai_config.py` 覆盖且在 `desktop/tests/ipc-contract.test.mjs` 中显式豁免的兼容端点 `POST /api/ai/platforms/discover-models`。Phase 2 全量终验通过：定向测试（`test_ai.py`、`test_ai_config.py`、`test_ocs_server.py`、`test_import_graph.py` 共 26/26、`AIWorkspace.test.jsx` 8/8）全部通过；全量 Python 单测 647/647 通过、`npm --prefix desktop test` 97/97 通过、`uvx ruff check .` 零错误。
- **2026-12-07 | Phase 3.1**：已将 `api/ai/db.py`（1474 行）重构为 `api/ai/repos/` 子包（`base.py` 线程局部连接池 `DatabaseManager`、初始化期一次性建目录与 `PRAGMA journal_mode=WAL` + `busy_timeout=15000` + `foreign_keys=ON`、读无写锁并发与写事务串行化、`WeakValueDictionary` 线程退出自动回收及 `close()`/`atexit` 全量回收；`helpers.py`、`folders.py`、`questions.py`、`graph.py`、`logs.py`、`sessions.py` 按领域拆分），`api/ai/db.py` 收敛为 284 行兼容门面并同步在 `shutdown_ai_runtime()` 与相关单测中补齐 `close()`。新增 `tests/test_ai_db.py` 专项覆盖 WAL 并发读、连接复用、线程回收与 Windows `TemporaryDirectory` 句柄无泄漏清理。验证通过：`test_ai_db.py`、`test_ai.py`、`test_ai_config.py`、`test_ai_engine.py`、`test_ai_tiku_adapter.py`、`test_agent_tools_registry.py`、`test_quiz_retry.py`、`test_quiz_review.py`、`test_import_graph.py`、`test_packaging_specs.py` 共 56/56 通过，`uvx ruff check .` 零错误。
- **2026-12-07 | Phase 3.2**：已将 `ai_enabled`/`ai_priority` 收敛为 `ai_config.json` 单一事实来源：`POST /api/config` 通过 `web_tasks.strip_tiku_ai_fields()` 剥离双写副本并直接委托 `AIConfigStore` 更新；`GET /api/config` 在 `ai_config.json` 尚未落盘时保留旧 `web_config.json` 一次性迁移兜底，其余情况动态合入 `aiEngine` 与 `tiku_config`；`resolve_homework_tiku_config()` 过滤旧 `web_config.json` 中残留的 `ai_enabled`/`ai_priority`；彻底删除 `api/agent_bridge.py` (`sync_tiku_ai_settings`)、`api/ai/routes.py` 与 `api/ai/tools/chaoxing_tools.py` 中的反向同步胶水并补充配置一致性与迁移测试。验证通过：`test_app.py`、`test_ai_config.py`、`test_ai.py`、`test_homework.py`、`test_import_graph.py` 共 64/64 通过，`uvx ruff check .` 零错误，前端 `AdvancedSettings.test.jsx` 与 `UiUsability.test.jsx` 共 31/31 通过。
- **2026-12-07 | Phase 3.3**：已逐个拆解 3 个超千行前端 AI Tab 组件并统一使用 `useEffect + ref + queueMicrotask` 消费导航 `intent`（消除 render 期 `setState` 与 `react-hooks/set-state-in-effect` 告警）：`StudyGraphTab.jsx`（1271→646 行）拆出 `study-graph/layout.js`（新增 `layout.test.js` 4 项纯函数单测）、`GraphCanvas.jsx`、`FsrsReviewPanel.jsx`、`GraphModals.jsx`；`QuestionBankTab.jsx`（1134→706 行）拆出 `question-bank/FolderTreeSidebar.jsx`、`QuestionEditorModal.jsx`、`ImportExportModal.jsx`；`ModelSettingsTab.jsx`（1118→433 行）拆出 `model-settings/ProvidersPanel.jsx`、`RoleRoutingPanel.jsx`、`IntegrationsPanel.jsx`。Phase 3 全量终验通过：`npm --prefix web test` 364/364 通过、`npm --prefix web run lint` 零错误、`npm --prefix web run build` 构建成功、Python 全量单测 651/651 通过、`uvx ruff check .` 零错误、`npm --prefix desktop test` 97/97 通过。
- **2026-12-07 | P3 清理宽泛吞异常**：已按 Phase 1–3 拆分后的新模块位置逐一清理全部生产代码中的宽泛 `except Exception: pass` 为经 `api.privacy.redact` 脱敏的 `logger.debug(...)`：核心侧覆盖 `api/review_sync.py`（原 `base.py:L1116` 及合并的 `chaoxing` 解析分支）、`api/tiku_base.py`（原 `answer.py:L201` 及损坏缓存 JSON 片段恢复）、`api/shutdown.py`（`L199`）、`api/tray_launcher.py`（原 `app.py:L1742`）、`main.py`（原 `L836`）；AI 侧覆盖 `api/ai/llm.py`（`L67`）、`api/ai/prompts.py`（原 `engine.py:L365, L730`）、`api/ai/study_ai.py`（`L360, L409`）、`api/ai/tools/loop.py`（原 `agent_tools.py:L1296`；原 `L753` 已在 `api/ai/tools/chaoxing_tools.py:L130` 清理），并同步清理 `api/ai/repos/base.py` 的 3 处连接关闭/析构路径（加入 `sys.is_finalizing()` 终结期保护）。新增 `tests/test_exception_hygiene.py` 建立全库 AST 无宽泛静默吞异常护栏与脱敏 `DEBUG` 日志回归验证。验证通过：定向单测 96/96 通过、Python 全量单测 653/653 通过、`uvx ruff check .` 零错误。
