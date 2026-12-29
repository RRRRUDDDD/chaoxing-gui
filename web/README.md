# 超星学习通 - Web 前端

基于 **React 18 + Vite 5 + Tailwind CSS 3 + Google Material Design 3（MD3）× NotebookLM** 设计语言构建的 Web / Tauri 2 桌面 / 移动端共用前端界面（结合 Radix UI 无头原语、Vaul 移动抽屉、Zustand、TanStack Query / Virtual、React Router HashRouter、cmdk 与 Sonner）。普通用户的使用说明见 [主 README](../README.md)，完整环境搭建见 [开发指南](../docs/DEVELOPMENT.md)。

## 开发与校验命令

在仓库根目录执行（需 Node.js 20）：

```powershell
# 安装锁定依赖
npm --prefix web ci

# 启动开发服务器（固定端口 3000，代理 /api 到 http://localhost:5000）
npm --prefix web run dev

# 代码检查、单元测试与生产构建
npm --prefix web run lint
npm --prefix web test
npm --prefix web run build
```

> 无需启动 Python 后端即可通过 `http://localhost:3000/?preview=courses` 或 `http://localhost:3000/?preview=progress` 预览选课与进度界面。

## 目录分层

- `src/app/`：`HashRouter` 懒加载路由表（9 大业务域独立分包）、`QueryClient` 与 `applyAgentEffects` 联动层
- `src/shell/`：MD3 四档自适应 `AppShell`（256px 侧栏 / 80px Rail / 移动 5-Tab 底栏 + 知识/AI 顶部二级分段切换栏）、路由级 `ErrorBoundary`、全局悬浮运行胶囊、全站穿透 `TaskInterruptHost`、`Ctrl/Cmd+K` 命令面板
- `src/components/ui/`：基于 Radix UI + Vaul 的 MD3 无头原语库（含 `<ResponsiveSheet>`、纯 CSS `Progress`、`SegmentedButton`、`Chip` 等）
- `src/stores/` & `src/hooks/`：Zustand 三大核心引擎（`useSessionStore`、`useTaskStore`［拆分为 `taskStoreState` / `taskPollingEngine` / `taskActions`］、`useUiStore`）与响应式/引用计数视口/快捷键 Hooks
- `src/features/`：9 个按业务域拆分的高内聚模块（`auth`、`courses`、`monitor`、`ai-hub`、`question-bank`、`practice`、`study-graph`、`tutor`、`settings`）

## 界面概览

1. **登录（`/login`）**：MD3 居中卡片支持“密码登录”与学习通 APP“扫码登录”（移动端支持保存二维码到相册与长按保存双兜底），遇 `502`/`transient: true` 网络或 TLS 异常时保留本地会话并展示排查提示与重试按钮，不将密码写入本地存储。
2. **课程与启动台（`/courses`）**：支持 6 大任务模式（自动学习、独立作业、学习次数、视频时长、阅读时长、资源下载；除「阅读时长 → 按章节链接」与「独立作业 → 按作业链接」外至少选一门课）、3 档场景预设（稳妥 / 均衡 / 极速）、倍速（`1.0–2.0`）、并发章节（`1–10`）、未开放章节处理与任务级提交策略，500ms 防抖自动保存；移动端采用单槽吸底操作栏（运行态原位融合变形不叠双条）与 Bottom Sheet 调参。
3. **实时监控与全局穿透中断（`/monitor`）**：MD3 线性进度条、活跃视频心跳、两阶段 3 步工具条、课程完成率与“需人工处理”测验清单、可折叠只读视频/实时答题预览抽屉（`LivePreviewDrawer`，折叠或隐藏至托盘立即卸载 `<video>` 释放资源）、虚拟滚动深色日志终端（支持报错一键问 AI）及两步防误触停止；**视频人脸识别验证、图片验证码兜底（`CaptchaModal`）、测验人工核验（多空拆框自动 `###` 拼接、仅看随机题、单题 AI 重答）与 60 秒关机倒计时全站穿透托管**，停留在任意页面均不会漏接。
4. **NotebookLM AI 伴学与知识中枢**：主导航平权直达在线查题与概览（`/ai/hub`）、题库管理（`/bank`，含目录移动/清空、难度/重要度与待修正逐题核对）、刷题练习（`/practice`，判错联动图谱）、知识图谱（`/graph`，Pointer Events 双指缩放与艾宾浩斯遗忘曲线复习）及 AI 对话（`/tutor`）；全站支持 `Ctrl/Cmd+J` 唤起全局单例 AI 助手（桌面宽屏支持右侧分屏停靠，移动端为 Bottom Sheet）。
5. **统一设置中心（`/settings/*`）**：4 大规范分区——AI 模型（`/settings/models`，含 30 秒首配、本地/局域网模型一键扫描发现、4 角色路由与 `customHeaders`）、题库与引擎（`/settings/engine`，含 `parallel_media` 媒体并发保护开关、双题库协同唯一真相源、外部 OCS、联网搜题与本地 OCS HTTP `/query` 服务）、偏好设置（`/settings/preferences`，通知、关机、下载目录、浅/暗/跟随系统主题与可选本地凭据静态加密开关及关闭二次确认）及桌面与诊断（`/settings/desktop`，支持一键复制脱敏诊断报告与预填 GitHub Issue 反馈），全页采用底部浮动保存条统一并发保存。

## 许可证

本项目遵循 [GPL-3.0](../LICENSE) 许可证。
