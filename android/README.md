# Chaoxing-GUI Android 壳工程

极薄 Android 原生壳 + Chaquopy 内嵌 Python 3.11 + ForegroundService 本地回环 Flask 服务 + 系统 WebView 渲染内置 React SPA。

Gradle 构建期任务 `syncPythonSources` 会直接同步仓库根目录的 `app.py`、`api/`、`resource/` 与构建后的 `web/dist/`，**不在 `android/` 中重复存放业务源码**。

---

## 环境要求

| 工具 | 要求版本 | 说明 |
| :--- | :--- | :--- |
| **JDK** | **17** (Temurin / OpenJDK) | Gradle 9.5.1 / AGP 9.2.1 编译依赖 |
| **Android SDK** | `compileSdk 35` (`minSdk 26`, `targetSdk 33`) | 需配置 `ANDROID_HOME` / `ANDROID_SDK_ROOT` 或 `local.properties` |
| **Android NDK** | 与 AGP/Chaquopy 兼容的 NDK（如 r26/r27） | 用于 Chaquopy 打包目标 ABI 原生组件 |
| **Python** | **3.11** | Chaquopy 构建期宿主 Python 与纯 Python wheel 构建 |
| **Node.js** | 20+（与 `web/` 前端一致） | 用于构建 `web/dist/` 静态前端产物 |

---

## 本地构建步骤

### 1. 构建前端静态资源

Gradle 的 `syncPythonSources` 任务要求仓库根目录已生成 `web/dist/index.html`：

```bash
cd web
npm ci
npm run build
```

### 2. 构建 Debug APK

Linux / macOS：

```bash
cd android
./gradlew :app:assembleDebug
```

Windows (PowerShell)：

```powershell
cd android
.\gradlew.bat :app:assembleDebug
```

Debug APK 输出路径：

```text
android/app/build/outputs/apk/debug/app-debug.apk
```

### 3. 构建 Release APK

```bash
cd android
./gradlew :app:assembleRelease
```

Release APK 输出路径：

```text
android/app/build/outputs/apk/release/
```

---

## 可选 Gradle 属性

| 属性 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-PchaoxingAbis` | `arm64-v8a` | 打包的 ABI 列表（逗号分隔）。在 x86_64 模拟器调试时可传 `-PchaoxingAbis=arm64-v8a,x86_64` |
| `-PchaoxingBuildPython` | Windows: `py -3.11`<br>Linux/macOS: `python3` | 手动指定宿主机 Python 3.11 可执行文件路径，例如 `-PchaoxingBuildPython=/usr/bin/python3.11` |
| `-PversionCode` | 由 `pyproject.toml` 版本自动换算 | 覆盖 Android `versionCode`（常用于 CI 传入 `github.run_number`） |

示例：

```bash
./gradlew :app:assembleDebug \
  -PchaoxingAbis=arm64-v8a,x86_64 \
  -PchaoxingBuildPython=$(which python3.11)
```

---

## Release 签名环境变量

`android/app/build.gradle.kts` 支持通过以下环境变量启用正式版签名；若未设置（或密钥文件不存在），Gradle 会正常构建未签名的 Release APK（不阻塞本地/CI 验证）：

| 环境变量 | 说明 |
| :--- | :--- |
| `CHAOXING_KEYSTORE_PATH` | `.jks` / `.keystore` 签名文件绝对路径 |
| `CHAOXING_KEYSTORE_PASSWORD` | Keystore 密码 |
| `CHAOXING_KEY_ALIAS` | 密钥别名 (`alias`) |
| `CHAOXING_KEY_PASSWORD` | 密钥密码 |

生成自签名 Keystore 示例：

```bash
keytool -genkeypair -v \
  -keystore chaoxing-release.jks \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -alias chaoxing
```

---

## 真机排错与后台保活指南

### 1. 查看后端启动与运行日志 (`android_server.log`)

Python 的 `stdout`/`stderr` 与 `ServerService` 关键事件会实时写入应用私有目录下的 `files/android_server.log`：

- **应用内查看**：后端启动失败或页面加载异常时，错误页会自动展示 `android_server.log` 末尾 4KB 日志，点击「复制日志」即可导出排查。
- **ADB 查看（Debug 版）**：
  ```bash
  adb shell run-as com.chaoxing.gui.android.debug cat files/android_server.log
  ```
- **实时 Logcat**：
  ```bash
  adb logcat -s AndroidRuntime python.stdout python.stderr chromium
  ```

### 2. 长时间后台刷课与电池优化说明

`ServerService` 作为前台服务运行（默认监听 `127.0.0.1:18523`–`18550` 以保持登录态与 `localStorage` 持久化），每 ~12 秒轮询本地 `/api/android/status`：
- 检测到活跃学习任务时，自动申请 `PARTIAL_WAKE_LOCK` 并在常驻通知栏显示实时任务摘要；
- 任务全部空闲后自动释放唤醒锁以降低待机耗电。

若在国产 ROM（小米 HyperOS/MIUI、华为 HarmonyOS/EMUI、OPPO ColorOS、vivo OriginOS 等）上出现锁屏断流或进程被杀，请检查以下设置：

1. **忽略电池优化**：点击应用内电池优化提示条，或前往「系统设置 → 应用管理 → 超星学习助手 → 省电策略 → 无限制」。
2. **允许后台自启动 / 锁定多任务卡片**：在系统安全中心开启允许后台运行，并在最近任务界面下拉锁定应用。
3. **开启通知权限（Android 13+）**：允许应用发送通知，确保前台服务常驻通知可见且不易被系统回收。
