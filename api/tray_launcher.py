# -*- coding: utf-8 -*-
"""
独立 exe 托盘图标、无头模式与 Tauri 宿主模式启动引导模块

注意：遵循 docs/LESSONS.md §6 约束，`pystray` 仅在独立 exe 托盘路径中按需惰性导入，
避免 `packaging/chaoxing-backend.spec`（明确排除 `pystray`）打包或导入期产生依赖泄漏。
"""
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser

from api.ai import init_ai_runtime
from api.logger import logger
from api.privacy import redact


def _load_tray_modules():
    try:
        from pystray import Icon, Menu, MenuItem
        from PIL import Image, ImageDraw
        return Icon, Menu, MenuItem, Image, ImageDraw
    except ImportError:
        return None


def is_tray_available() -> bool:
    return _load_tray_modules() is not None


def is_port_in_use(port: int) -> bool:
    """检查端口是否已被占用"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("localhost", port)) == 0


def wait_for_server_ready(url: str, timeout: int = 60) -> bool:
    """等待服务器就绪"""
    start = time.time()
    while time.time() - start < timeout:
        try:
            with urllib.request.urlopen(url, timeout=1):
                return True
        except Exception:
            time.sleep(0.5)
    return False


def create_tray_icon(script_dir: str):
    """创建托盘图标（从 resource/fav.jpg 加载）"""
    from PIL import Image, ImageDraw

    candidates = []
    if getattr(sys, "frozen", False):
        # 打包态：从 _MEIPASS 解包目录的 resource/ 读取
        candidates.append(os.path.join(sys._MEIPASS, "resource", "fav.jpg"))
        candidates.append(os.path.join(sys._MEIPASS, "fav.jpg"))
    candidates.append(os.path.join(script_dir, "resource", "fav.jpg"))
    candidates.append(os.path.join(script_dir, "fav.jpg"))

    icon_path = next((p for p in candidates if os.path.exists(p)), candidates[0])

    if os.path.exists(icon_path):
        return Image.open(icon_path)
    # 兜底：纯色圆形图标
    logger.warning(f"未找到图标文件 {icon_path}，使用默认图标")
    img = Image.new("RGB", (64, 64), color=(33, 150, 243))
    draw = ImageDraw.Draw(img)
    draw.ellipse([4, 4, 60, 60], fill=(33, 150, 243), outline=(255, 255, 255), width=2)
    return img


def open_browser(port: int):
    """打开浏览器"""
    webbrowser.open(f"http://localhost:{port}")


def confirm_exit_with_running_tasks(store) -> bool:
    """pystray has no dialogs; ask with a native message box on Windows."""
    running = store.running_count()
    if not running or sys.platform != "win32":
        return True
    import ctypes
    MB_YESNO, MB_ICONWARNING, MB_TOPMOST, IDYES = 0x4, 0x30, 0x40000, 6
    answer = ctypes.windll.user32.MessageBoxW(
        None,
        f"还有 {running} 个任务正在运行，退出会中断它们，下次启动可恢复。确定退出吗？",
        "超星学习通 · 自动化学习助手",
        MB_YESNO | MB_ICONWARNING | MB_TOPMOST,
    )
    return answer == IDYES


def tray_exit(icon, _item=None, *, store, exit_fn=None):
    """Close the task store so interrupted work can resume, then exit."""
    if not confirm_exit_with_running_tasks(store):
        return
    icon.stop()
    try:
        store.close()
        logger.complete()
    finally:
        # Workers and Flask are daemon threads blocked in I/O.
        (exit_fn or os._exit)(0)


def setup_tray_icon(*, script_dir: str, port: int, on_exit):
    """设置托盘图标"""
    modules = _load_tray_modules()
    if modules is None:
        logger.warning("pystray 未安装，托盘图标功能不可用")
        return None
    Icon, Menu, MenuItem, _, _ = modules
    menu = Menu(
        MenuItem("打开控制台", lambda: open_browser(port)),
        MenuItem("退出", on_exit),
    )
    return Icon("chaoxing-gui", create_tray_icon(script_dir), "超星学习通 · 自动化学习助手", menu)


SHUTDOWN_CLEANUP_TIMEOUT = 1.8


def run_bounded_cleanup(cleanup_fn, *, timeout: float = SHUTDOWN_CLEANUP_TIMEOUT) -> bool:
    """在有界超时内执行退出清理回调，避免阻塞导致无法退出。"""
    if cleanup_fn is None:
        return True

    def _runner():
        try:
            cleanup_fn()
        except Exception as exc:
            logger.warning("后端退出清理异常: {}", redact(exc))

    worker = threading.Thread(target=_runner, name="backend-shutdown-cleanup", daemon=True)
    worker.start()
    worker.join(timeout=max(0.0, float(timeout)))
    if worker.is_alive():
        logger.warning("后端退出清理超时（{:.2f}s），强制退出", float(timeout))
        return False
    return True


def watch_parent_stdin(
    *,
    on_eof=None,
    timeout: float = SHUTDOWN_CLEANUP_TIMEOUT,
    exit_fn=None,
    stdin_stream=None,
):
    """stdin 守护线程：监测父进程退出，执行有界清理后退出，防止孤儿进程。"""
    try:
        stream = stdin_stream
        if stream is None and sys.stdin is not None:
            stream = getattr(sys.stdin, "buffer", sys.stdin)
        if stream is not None:
            # 阻塞读取，父进程关闭管道时触发 EOF
            while stream.read(1):
                pass
    except Exception as exc:
        logger.debug("监测父进程 stdin 管道读取结束: {}", redact(exc))
    logger.info("父进程已退出，正在执行后端清理并终止...")
    run_bounded_cleanup(on_eof, timeout=timeout)
    (exit_fn or os._exit)(0)


def run_server_main(
    *,
    flask_app,
    host: str,
    port: int,
    headless: bool,
    tauri_mode: bool,
    script_dir: str,
    static_dir: str,
    data_dir_path: str,
    store,
    on_tray_exit=None,
    on_shutdown=None,
):
    """根据运行模式（Tauri / 独立 exe / 无头 / 开发）启动后端服务。"""
    def _default_shutdown():
        if store is not None:
            store.close()
        logger.complete()

    shutdown_callback = on_shutdown or _default_shutdown

    # === Tauri 宿主模式（CHAOXING_TAURI=1）===
    # 置于 frozen/HEADLESS 分支之前：随机端口握手 + token 鉴权由
    # api/desktop_runtime.py 承载；不读 CHAOXING_PORT。
    if tauri_mode:
        try:
            from api.desktop_runtime import parse_ready_env, run_tauri_server
        except ImportError as e:
            logger.error(f"Tauri 运行时模块缺失: {e}")
            sys.exit(1)
        try:
            token, instance_id = parse_ready_env()
        except Exception as e:
            logger.error(str(e))
            sys.exit(1)

        # cwd/CHAOXING_DATA_DIR 兜底：导入期路径由宿主 spawn 时设定，
        # 这里保证 chaoxing.log 等运行时文件仍写数据目录而非安装目录
        try:
            os.makedirs(data_dir_path, exist_ok=True)
            os.chdir(data_dir_path)
        except Exception as e:
            logger.error(f"Tauri 数据目录不可用: {e}")
            sys.exit(1)

        # Tauri 的原生代理无需 CORS；导入期已跳过注册。
        threading.Thread(
            target=watch_parent_stdin,
            kwargs={"on_eof": shutdown_callback},
            daemon=True,
        ).start()
        try:
            init_ai_runtime()
        except Exception as e:
            logger.warning(f"AI 运行时初始化失败: {e}")
        try:
            run_tauri_server(flask_app, token, instance_id)
        except Exception as e:
            logger.error(f"Tauri 服务器启动失败: {e}")
            sys.exit(1)

        # serve_forever 在后台线程，主线程保持存活直至 stdin EOF 触发 os._exit
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            sys.exit(0)

    # === 打包态特殊处理 ===
    if getattr(sys, "frozen", False) and not headless:
        # 独立 exe 模式（向后兼容）
        if sys.stdout is None or sys.stderr is None:
            # console=False 时 stdout/stderr 为 None，重定向到 devnull 防止 loguru/tqdm 崩溃
            sys.stdout = open(os.devnull, "w", encoding="utf-8")
            sys.stderr = open(os.devnull, "w", encoding="utf-8")

        # 检查端口是否已占用（实例复用逻辑）
        if is_port_in_use(port):
            logger.info("检测到已有实例运行，直接打开浏览器")
            open_browser(port)
            sys.exit(0)

        # 修复 web_config.json 路径：冻结态下写到 exe 同目录，而非临时解包目录
        base_path = os.path.dirname(sys.executable)
        os.chdir(base_path)
    elif headless:
        # 无头模式：cookies.txt / chaoxing.log 等运行时文件写入数据目录
        try:
            os.makedirs(data_dir_path, exist_ok=True)
            os.chdir(data_dir_path)
        except Exception as e:
            logger.warning(f"切换数据目录失败，沿用当前目录: {e}")
        logger.info(f"无头模式启动，工作目录: {os.getcwd()}")

    # 检测是否存在前端构建
    if os.path.exists(static_dir):
        logger.info(f"检测到前端构建，将提供静态文件服务: {static_dir}")
    else:
        logger.info("未检测到前端构建，仅提供 API 服务")

    # 启动托盘图标（仅独立 exe 模式 + pystray 可用时）
    tray_icon = None
    if getattr(sys, "frozen", False) and not headless and is_tray_available():
        exit_callback = on_tray_exit or (lambda icon, item=None: tray_exit(icon, item, store=store))
        tray_icon = setup_tray_icon(script_dir=script_dir, port=port, on_exit=exit_callback)
        if tray_icon is not None:
            threading.Thread(target=tray_icon.run, daemon=True).start()
            logger.info("托盘图标已启动，右键可退出")

    try:
        init_ai_runtime()
    except Exception as e:
        logger.warning(f"AI 运行时初始化失败: {e}")

    # 后台启动 Flask
    flask_thread = threading.Thread(
        target=lambda: flask_app.run(host=host, port=port, debug=False, use_reloader=False),
        daemon=True,
    )
    flask_thread.start()

    lan_mgr = getattr(flask_app, "extensions", {}).get("lan_auth")
    if lan_mgr is not None and getattr(lan_mgr, "enabled", False):
        from api.lan_auth import discover_lan_ipv4_addresses

        lan_ips = discover_lan_ipv4_addresses()
        urls = [f"http://{ip}:{port}" for ip in lan_ips] or [f"http://{host}:{port}"]
        logger.warning(
            "局域网访问已启用（CHAOXING_HOST={}）：手机浏览器可访问 {}，访问口令: {}",
            host,
            " / ".join(urls),
            lan_mgr.token,
        )

    # HEADLESS 模式：启动 stdin 守护 + 等待就绪
    if headless:
        threading.Thread(
            target=watch_parent_stdin,
            kwargs={"on_eof": shutdown_callback},
            daemon=True,
        ).start()
        if wait_for_server_ready(f"http://127.0.0.1:{port}/api/health", timeout=60):
            logger.info(f"后端就绪: http://127.0.0.1:{port}")
        else:
            logger.error("服务器启动超时")
    # 独立 exe 模式：等待就绪后打开浏览器
    elif getattr(sys, "frozen", False):
        if wait_for_server_ready(f"http://localhost:{port}/api/health", timeout=60):
            logger.info("服务器就绪，正在打开浏览器...")
            open_browser(port)
        else:
            logger.error("服务器启动超时")
    else:
        # 开发模式：直接提示 URL，不自动开浏览器
        logger.info(f"开发模式：请手动访问 http://localhost:{port}")

    # 主线程保持运行（托盘图标需要主线程存活）
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        logger.info("接收到退出信号")
        if tray_icon:
            tray_icon.stop()
