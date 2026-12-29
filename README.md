<div align="center">

<img src="web/public/logo.png" width="96" alt="超星学习通自动化工具">

# 超星学习通自动化工具

**超星学习通课程自动化学习与资源管理客户端**

登录 → 选课 → 一键开始，自动学习、AI 题库答题与进度日志一目了然！

[![Build Release Packages](https://github.com/RRRRUDDDD/chaoxing-gui/actions/workflows/main.yml/badge.svg)](https://github.com/RRRRUDDDD/chaoxing-gui/actions/workflows/main.yml)
[![Release](https://img.shields.io/github/v/release/RRRRUDDDD/chaoxing-gui)](https://github.com/RRRRUDDDD/chaoxing-gui/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)](#-下载)
[![License](https://img.shields.io/badge/license-GPL--3.0-green)](LICENSE)

[**下载**](https://github.com/RRRRUDDDD/chaoxing-gui/releases/latest) · [使用手册](docs/USER_GUIDE.md) · [常见问题](#-常见问题) · [开发指南](docs/DEVELOPMENT.md) · [反馈](https://github.com/RRRRUDDDD/chaoxing-gui/issues)

</div>

---

## ✨ 功能

- 🎬 **自动学习**：自动完成音视频、文档、直播与章节测验，支持视频倍速、章节并发、闯关章节自动顺序解锁、默认媒体串行保护（防进度回滚，支持设置页按需切换）以及跑完自动补漏一轮
- 📈 **学习次数**：支持自定义每门课程的提交次数与间隔，逐次提交并查看执行结果与平台前后统计
- ⏱️ **视频时长**：支持读取音视频列表（含音频与非任务点）自定义新增时长或按原片完整播放，也支持按倍速强制刷满全课
- 📖 **阅读时长**：支持按课程读取阅读任务与文档，或直接粘贴 `studentstudy` 章节链接批量累计时长（每 30 秒心跳上报）
- 📥 **资源下载**：支持按类型筛选并批量下载视频、音频、文档等课程资源，可自定义保存目录并在完成后一键打开
- 📝 **独立作业与 AI 答题**：支持独立作业（按课程扫描或粘贴链接直达）与章节测验，可结合 OCS 题库与内置 AI 协同（本地缓存、视觉识图、联网搜题、本地/局域网 Ollama / LM Studio / llama.cpp 一键扫描发现与非对话模型过滤），支持仅保存、人工核验（多空自动拆框 + 单题 AI 重答）或自动提交
- 🤖 **AI 伴学与知识中枢**：主导航直达在线查题、本地题库管理（含目录移动/清空与错题逐题核对）、刷题练习、艾宾浩斯知识图谱复习与 AI 对话；全站支持 `Ctrl/Cmd+J` 全局随行 AI 助手（桌面宽屏支持分屏停靠）与 `Ctrl/Cmd+K` 快捷命令面板
- 👁️ **进度汇总与实时预览**：监控页提供各课程完成率与“需人工处理”测验清单（两阶段复核与精准核销），并提供可折叠只读同步视频与实时答题预览抽屉（桌面端内置带域名白名单与随机 Token 的本地视频代理，折叠或隐藏到托盘即刻卸载释放资源，实时展示答题阶段与答案来源徽章）
- 🪪 **人脸/验证码与高优提醒**：人脸识别、图片验证码（OCR 不可用或连续失败时弹窗人工兜底）、测验核验与关机倒计时全站穿透提醒（即便在刷题或 AI 对话中也不会遗漏），手机端支持保存二维码到相册扫码
- 🔔 **通知与自动关机**：支持 Windows 通知、Server 酱、Qmsg 酱、Bark、Telegram，任务结束后可选 60 秒倒计时关机
- 🔒 **本地安全与一键诊断**：默认所有会话、配置与题库保存在本机，支持按需开启本地凭据与 Cookie 静态加密（`enc:v1:`，Windows DPAPI / 系统密钥链 / `0600` 密钥文件，兼容明文无损迁移）与一键复制脱敏诊断报告 / 预填 GitHub 反馈
- 📱 **PC / 移动端全端自适应**：基于 Google Material Design 3（MD3）× NotebookLM 设计语言，支持浅色 / 暗色主题、桌面托盘挂机、移动端底栏与手势抽屉

👉 每个开关、参数、AI 工作台及升级迁移的详细说明，请看 [使用手册](docs/USER_GUIDE.md)。

## 📦 下载

前往 [Releases](https://github.com/RRRRUDDDD/chaoxing-gui/releases/latest) 下载对应系统的发行文件（不要下 `Source code`）：

| 平台 | 版本 | 下载与用法 |
| --- | --- | --- |
| Windows x64 | 安装版（推荐） | `chaoxing-gui-setup-…-windows-x64.exe`，安装后从开始菜单启动，支持应用内自动更新 |
| Windows x64 | Tauri 便携版 | `chaoxing-gui-portable-…-windows-x64.zip`，完整解压后运行 `Start-Chaoxing.cmd` |
| macOS（Apple Silicon / Intel） | 桌面安装镜像 | `chaoxing-gui-…-macos-arm64.dmg` / `macos-x64.dmg`，拖入「应用程序」后启动 |
| Linux（x64 / arm64） | 桌面发行包 | `.deb`（Debian/Ubuntu）、`.rpm`（Fedora/RHEL）或 `.AppImage`（赋予执行权限后直接运行） |
| 全平台 | 独立 Python 版 | 名称含 `python` 的 `.zip` / `.tar.gz`，解压后运行 `chaoxing-gui`，在默认浏览器中打开 |

> [!NOTE]
> - **Windows**：Tauri 桌面版需要 **Microsoft Edge WebView2 Runtime**（无需另装 Python / Node.js / Rust）。安装版缺少时会自动联网安装；便携版缺少请运行包内 `Install-WebView2.cmd`（离线安装见 [桌面版指南](desktop/README.md#webview2-与离线安装)）。便携版请完整解压，不要在 ZIP 内直接运行。
> - **macOS**：如未签名版本首次打开被系统拦截提示“已损坏”或“无法验证开发者”，请在终端运行 `xattr -cr "/Applications/Chaoxing GUI.app"` 后重新打开，或在「系统设置 → 隐私与安全性」中允许打开。
> - **Linux**：桌面版依赖系统 WebKitGTK 4.1（Ubuntu/Debian 可安装 `libwebkit2gtk-4.1-0`；`.deb`/`.rpm` 安装时会自动解析依赖）。

## 🚀 快速上手

1. **登录**：使用手机号密码或学习通 APP 扫码登录，支持记住本机登录会话
2. **选课**：勾选要处理的课程（`Ctrl+A` 全选当前列表；除「阅读时长 → 按章节链接」与「独立作业 → 按作业链接」外至少选一门）
3. **配置**：在顶部切换功能（自动学习 / 独立作业 / 学习次数 / 视频时长 / 阅读时长 / 资源下载），可选稳妥 / 均衡 / 极速场景预设，选课与任务参数自动保存
4. **挂机**：在进度页查看实时状态、课程完成率、需人工处理测验清单、实时视频/答题预览与日志；遇人脸验证、图片验证码、人工核验或关机倒计时时，无论停留在哪个页面都会即时弹出提示，按提示操作即可（桌面端可随时按 `Ctrl/Cmd+K` 快捷跳转或 `Ctrl/Cmd+J` 唤起 AI 助手）

> [!TIP]
> **想让它自动答题？** 前往左侧/底部 **「设置 → AI 模型」**（支持 30 秒极速首配 DeepSeek、OpenAI、Claude、Gemini、百炼、硅基流动、智谱、Kimi 等，或点击「扫描本地模型」一键发现本机/局域网 Ollama、LM Studio、llama.cpp）与 **「设置 → 题库与引擎」** 配置 OCS 题库或内置 AI 协同。[配置说明 →](docs/USER_GUIDE.md#题库与-ai-协同)

## ❓ 常见问题

<details>
<summary><b>登录失败、网络/TLS 异常或出现验证码</b></summary>

先确认账号密码和网络正常；若因 Watt Toolkit、杀毒软件 HTTPS 扫描或系统代理导致网络/TLS 异常，页面会直接展示排查提示并**保留当前登录态**，排查后点击「重试」即可恢复。密码登录触发风控时，可切换 **「扫码登录」** 用学习通 APP 扫一扫；学习过程中触发图片验证码且 OCR 未通过时，会弹出人工验证码窗口供输入或换图继续。

</details>

<details>
<summary><b>视频播放触发人脸识别验证</b></summary>

课程开启人脸识别核验时，无论当前停留在哪个页面都会自动穿透弹出 **「视频人脸识别验证」** 二维码窗口（命令行模式会保存为临时 PNG 并在终端打印路径）。用登录同一账号的学习通 APP 扫码通过即可自动恢复（手机浏览器访问时可直接保存二维码图片后在 APP 相册扫码），也可点击 **「跳过此视频」** 继续后续任务。

</details>

<details>
<summary><b>题库没有返回答案</b></summary>

请检查 OCS JSON 格式、订阅链接、认证信息或 AI 模型配置与额度，并查看任务日志中的具体错误。降低「最低覆盖率」不会修复网络或题库本身的问题。

</details>

<details>
<summary><b>任务显示完成，平台进度却没变化</b></summary>

先核对结果摘要中是否有失败、跳过或未确认项，再刷新平台页面等待统计更新。阅读时长等统计可能延迟至次日更新，不建议立即重复执行相同任务。

</details>

<details>
<summary><b>程序无法启动或页面打不开</b></summary>

- **Tauri 桌面版**：确认 WebView2 已安装、便携包已完整解压且未单独移动 EXE；可按启动页提示排查。
- **源码 Web 版**：确认前后端终端仍在运行，访问 `http://localhost:3000`（默认端口 `3000` / `5000`）。

仍无法解决时，可前往「设置 → 桌面与诊断」一键复制已自动脱敏的诊断报告或直接跳转 [Issues](https://github.com/RRRRUDDDD/chaoxing-gui/issues) 预填反馈（默认已剔除密码、Cookie、API Key 与代理凭据）。

</details>

<details>
<summary><b>取消自动关机 / 查看数据与更新</b></summary>

- **取消关机**：在 60 秒倒计时期间可在任意页面顶部横幅点击「取消关机」，或在命令提示符运行 `shutdown /a`。
- **数据位置**：`%APPDATA%\com.chaoxing.gui\data`（会话、配置与本地题库），日志位于 `%LOCALAPPDATA%\com.chaoxing.gui\logs`。
- **检查更新**：前往「设置 → 桌面与诊断」点击「检查更新」。更多迁移与备份说明见 [数据与升级](docs/USER_GUIDE.md#数据与升级)。

</details>

## 🛠️ 开发者

技术栈为 Tauri 2 + React + Python。源码运行、命令行模式与离线测试请看 [开发指南](docs/DEVELOPMENT.md)，Windows / macOS / Linux 桌面打包与签名见 [桌面版指南](desktop/README.md)。

## 🙏 致谢

本项目的开发参考并受益于以下优秀开源项目，在此表示衷心感谢：

| 项目 | 说明 |
| --- | --- |
| [Samueli924/chaoxing](https://github.com/Samueli924/chaoxing) | 核心学习逻辑来源 |
| [liuyunfz/chaoxing_tool](https://github.com/liuyunfz/chaoxing_tool) | 学习次数、视频时长与资源下载接口约定参考 |
| [ocsjs/ocsjs](https://github.com/ocsjs/ocsjs) | 题库配置格式及图片题扩展兼容参考 |
| [Miaozeqiu/ZError](https://github.com/Miaozeqiu/ZError) | 内置 AI 题库与学习工作台设计参考 |
| [Kerxs/Lumi](https://github.com/Kerxs/Lumi) | 协议加固、两阶段人工复核、本地模型发现、受控视频代理与静态加密等工程思路参考 |
| [sweetcornna/chaoxing-fanya](https://github.com/sweetcornna/chaoxing-fanya) | 早期版本与部分实现参考 |

## 📄 许可证与声明

本项目基于 [GPL-3.0](LICENSE) 许可证开源。

> [!WARNING]
> 本项目**仅供学习与研究**。请只操作本人有权访问的账号和课程，遵守学校及平台规定，不用于作弊、刷分或其他违规用途。

<div align="center">

如果这个项目对你有帮助，欢迎点个 **Star** ⭐

</div>
