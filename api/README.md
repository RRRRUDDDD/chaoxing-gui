# API 模块说明

## 核心学习与登录

- `__init__.py`：基础工具与格式化输出辅助函数。
- `base.py`：核心 `Chaoxing` 类与课程/章节/任务点学习接口。
- `study_runner.py`：核心课程学习调度与执行模块（与 `main.py` 解耦，含媒体并发保护 `parallel_media`、两阶段人工提醒复核 `settle_manual_reviews` 与可配置补漏一轮 `catchup_rounds`）。
- `qr_login.py`：学习通 APP 扫码登录会话管理。
- `account_profile.py`：解析账号真实姓名/昵称（`accountManage` 及回退页）。
- `session.py`：按账号与工作线程隔离的 HTTP 会话管理。
- `cookies.py`：Cookie 读写与持久化管理（兼容明文与可选 `enc:v1:` 静态加密）。
- `secrets_store.py`：Opt-in 本地凭据与 Cookie 静态加解密（`enc:v1:`，Windows DPAPI / Keyring / `0600` 主密钥文件与原子双向迁移）。
- `cipher.py`：超星接口 AES 加密与解密。
- `config.py` / `paths.py` / `exceptions.py` / `logger.py` / `process.py`：全局常量、可写数据目录解析、自定义异常、日志与进度展示。
- `live.py` / `live_process.py`：直播任务处理。

## 题库、解析与作业

- `decode.py`：超星课程、章节、测验与独立作业页面解析（含连线题、阅读理解子题与行内 LaTeX 公式）。
- `cxsecret_font.py` / `font_decoder.py`：超星动态加密字体解析与还原。
- `ocr.py` / `vision_ocr.py`：题目图片本地 OCR 引擎管理/缓存与外部视觉模型 OCR。
- `captcha.py` / `captcha_ocr.py`：验证码识别、轻量 ONNX 识别路径及 OCR 不可用/连错 3 次后的人工弹窗兜底桥接。
- `answer.py` / `tiku_base.py`：题库门面、工厂注册、基类与缓存持久化。
- `ocs_tiku.py` / `question_images.py`：OCS 风格题库适配（受限 handler 表达式解析）与受限图片题传输。
- `answer_check.py`：保守答案匹配与校验逻辑。
- `quiz_retry.py`：基于批改反馈的测验未及格自动重做状态机（默认关闭）。
- `review_sync.py`：人工核验纠错答案归一化与双写（AI SQLite 题库 + 缓存）。
- `homework.py` / `work_submit_pipeline.py`：纯 Python HTTP 独立作业扫描、求解，以及与课程工具共享的求解/人工核验/提交决策叶模块管线。

## AI 题库与工作台（`api/ai/`）

- `ai/config.py`：模型供应商、角色路由、联网搜索与双题库协同引擎配置（单一数据源 `ai_config.json`）。
- `ai/db.py` 与 `ai/repos/`：线程局部 WAL 连接池（支持嵌套 `SAVEPOINT` 与关闭时在途读等待）与分域 SQLite 仓储（含 `NormQuestion` 索引、FTS5 `trigram` 检索、目录级联清理、知识图谱与复习、请求日志、对话会话）。
- `ai/engine.py`、`ai/batch_solver.py`、`ai/voting.py`、`ai/prompts.py`、`ai/rate_limit.py`：AI 查题流水线、材料感知分批答题、多模型并发投票汇总、提示词/解析校验与可自动恢复/可取消的 429 限流冷却。
- `ai/llm.py` / `ai/search.py`：多协议 LLM 客户端（OpenAI Chat/Responses、Anthropic，复用线程局部连接池并内置 SSRF/重定向防线）与联网搜索增强。
- `ai/tiku_adapter.py` / `ai/ocs_server.py`：内置 AI 与外部 OCS 双题库混合适配器，以及仅监听 `127.0.0.1`、带 4 MiB 请求上限与 Header-only 鉴权的可选本地 OCS 兼容服务。
- `ai/local_models.py`：本地/局域网 LLM 端口并发发现（默认仅 loopback、显式局域网白名单、强制绕过代理、非对话模型正则过滤）。
- `ai/study_ai.py`、`ai/forgetting.py`、`ai/agent_runs.py`、`ai/tools/`、`ai/routes.py`：刷题解析、艾宾浩斯/FSRS 知识图谱复习、模块化 Agent 工具注册表及 `/api/ai/rpc`、`/api/ai/local-models/scan` 等路由。

## 课程工具、任务服务与运行时

- `course_tools.py` / `course_tool_tasks.py` / `http_helpers.py`：学习次数、视频时长、阅读时长与资源下载工具及共享 HTTP 辅助。
- `web_tasks.py` / `task_state.py` / `task_logging.py`：Web / Desktop 后台学习与课程工具任务服务、状态存储（含 `completion_stats`、`manual_review_tasks`、`captcha_prompt` 与 `live_preview` 快照）和任务级日志收集。
- `agent_bridge.py`：AI Agent 进程内超星业务桥接器。
- `notification.py` / `shutdown.py`：外部通知推送与任务完成后定时关机/取消调度。
- `desktop_runtime.py` / `tray_launcher.py`：Tauri 宿主模式与独立 exe 托盘/无头启动引导。

## 隐私、安全策略与结果复核

- `privacy.py`：统一日志、通知、公开错误与诊断报告（`build_diagnostic_report`）脱敏，先解密 `enc:v1:` 再注册脱敏并遮蔽密文 Token，保留任务路由标识。
- `url_policy.py` / `fs_policy.py`：上游 URL 白名单校验与统一 Windows/POSIX 下载路径文件系统边界校验（含 UNC、NTFS ADS、保留设备名与符号链接拦截）。
- `work_result.py`：提交前基线及提交后成绩的只读检查，不重做、不改缓存。
- `verification.py`：课程总进度与原始任务附件的保守复核，结果独立于执行计数。
- `course_tools.py` 的 `iter_card_pages`：共享原始卡片遍历；严格只读模式不会上报学习进度或自动处理验证码。

以上能力均使用现有 `SessionManager`、取消信号及任务日志出口。边界和回归入口见 [开发指南](../docs/DEVELOPMENT.md#上游兼容移植隐私与只读结果确认)。
