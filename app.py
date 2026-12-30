import os
import sys

for _stream in (sys.stdout, sys.stderr):
    if _stream is not None and hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError, ValueError):
            pass

# Validate the actual frozen OCR payload before Flask, logging or account state
# is initialized. This diagnostic is also safe in a console=False executable.
if __name__ == "__main__" and sys.argv[1:2] == ["--check-captcha-ocr"]:
    if len(sys.argv) not in (2, 3):
        raise SystemExit(2)
    from api.captcha_ocr import check_captcha_ocr
    raise SystemExit(check_captcha_ocr(sys.argv[2] if len(sys.argv) == 3 else None))

import atexit
import json
import logging
import threading
from contextlib import contextmanager
from typing import Dict

from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS
import requests
from werkzeug.exceptions import NotFound

# 确定静态文件目录（支持便携版）
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)
STATIC_DIR = os.environ.get("CHAOXING_STATIC_DIR") or os.path.join(SCRIPT_DIR, "web", "dist")

from api import course_tool_tasks, tray_launcher, web_tasks
from api.account_profile import sanitize_display_name
from api.agent_bridge import ChaoxingAgentBridge
from api.ai import ai_blueprint, get_ai_config, shutdown_ai_runtime
from api.answer import CacheDAO, Tiku
from api.base import Account, Chaoxing, CookieSessionExpiredError
from api.config import decrypt_config_mapping, prepare_config_mapping_for_disk
from api.cookies import classify_request_error, cookie_lock, count_cookie_encryption_states
from api.course_tools import CourseTools
from api.exceptions import InputFormatError, LoginError
from api.logger import logger
from api.notification import Notification
from api.paths import data_dir
from api.privacy import build_diagnostic_report, redact, register_config
from api.qr_login import QrLoginError, QrLoginManager
from api.secrets_store import (
    SecretDecryptionError,
    SecretEncryptionError,
    get_encryption_backend_info,
    is_encryption_enabled_in_dir,
    migrate_local_secrets,
)
from api.shutdown import shutdown_manager
from api.task_state import TaskAlreadyRunning, TaskNotFound, TaskStore

# === 环境变量：桌面版无头模式 / Android 进程内模式 ===
HEADLESS = os.environ.get("CHAOXING_HEADLESS") == "1"
TAURI_MODE = os.environ.get("CHAOXING_TAURI") == "1"
ANDROID_MODE = os.environ.get("CHAOXING_ANDROID") == "1"
PORT = 0 if TAURI_MODE else int(os.environ.get("CHAOXING_PORT", "5000"))
if TAURI_MODE or ANDROID_MODE or HEADLESS:
    # The desktop/Android host polls several times a second; one access line per poll
    # would fill backend.log.
    logging.getLogger("werkzeug").setLevel(logging.WARNING)
# 仅限本机访问时也绑定回环地址, 避免局域网内其他设备访问控制台/配置接口
HOST = "127.0.0.1"
# 桌面宿主指定数据目录；独立 exe 写到程序旁，开发模式写到脚本目录。
DATA_DIR = data_dir()
CONFIG_FILE = os.path.join(DATA_DIR, "web_config.json")
_DEFAULT_DATA_DIR = DATA_DIR
_DEFAULT_CONFIG_FILE = CONFIG_FILE

config_lock = threading.RLock()
task_store = TaskStore(cleanup_interval=60, state_file=os.path.join(DATA_DIR, "study_tasks.json"))
qr_login_manager = QrLoginManager()
atexit.register(task_store.close)
atexit.register(qr_login_manager.close_all)
atexit.register(shutdown_ai_runtime)


def _resolve_security_paths() -> tuple[str, str, str]:
    """Resolve effective (data_dir, web_config_path, config_ini_path), honoring test patches."""
    base_dir = DATA_DIR
    web_cfg = CONFIG_FILE
    if DATA_DIR != _DEFAULT_DATA_DIR and CONFIG_FILE == _DEFAULT_CONFIG_FILE:
        web_cfg = os.path.join(base_dir, "web_config.json")
    ini_cfg = os.path.join(base_dir, "config.ini")
    return base_dir, web_cfg, ini_cfg


def load_web_config() -> Dict:
    """Read a complete configuration snapshot, transparently decrypting any ``enc:v1:`` values."""
    with config_lock:
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8") as config_file:
                data = json.load(config_file)
                if isinstance(data, dict):
                    cfg_dir = os.path.dirname(CONFIG_FILE) or DATA_DIR
                    decrypted = decrypt_config_mapping(data, data_dir_path=cfg_dir)
                    register_config(decrypted)
                    return decrypted
                return {}
        except FileNotFoundError:
            return {}
        except Exception as exc:
            logger.error(f"读取 Web 配置失败: {exc}")
            return {}


def save_web_config(data: Dict) -> bool:
    """Atomically save configuration under the same lock used for merging."""
    with config_lock:
        register_config(data)
        try:
            parent = os.path.dirname(CONFIG_FILE)
            if parent:
                os.makedirs(parent, exist_ok=True)
            cfg_dir = parent or DATA_DIR
            security_block = data.get("security") if isinstance(data, dict) else None
            if isinstance(security_block, dict) and isinstance(security_block.get("encrypt_secrets"), bool):
                encrypt_enabled = security_block["encrypt_secrets"]
            else:
                encrypt_enabled = is_encryption_enabled_in_dir(
                    data_dir_path=cfg_dir,
                    web_config_path=CONFIG_FILE,
                    config_ini_path=os.path.join(cfg_dir, "config.ini"),
                )
            payload_to_write = prepare_config_mapping_for_disk(
                data,
                enabled=encrypt_enabled,
                data_dir_path=cfg_dir,
            )
            tmp_path = CONFIG_FILE + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as config_file:
                json.dump(payload_to_write, config_file, ensure_ascii=False, indent=2)
                config_file.flush()
                os.fsync(config_file.fileno())
            os.replace(tmp_path, CONFIG_FILE)
            return True
        except Exception as exc:
            logger.error(f"保存 Web 配置失败: {exc}")
            return False


def _json_body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ValueError("请求必须为 JSON 对象")
    return data


_credentials = web_tasks.parse_credentials
_course_ids = web_tasks.parse_course_ids
_finite_number = web_tasks.parse_finite_number
_close_resource = web_tasks.close_resource
_initial_status = web_tasks.initial_study_status
_StudyProgress = web_tasks.StudyProgress


@contextmanager
def _login_client(username, password):
    tiku = Tiku()
    chaoxing = None
    try:
        chaoxing = Chaoxing(account=Account(username, password), tiku=tiku, query_delay=0)
        yield chaoxing
    finally:
        _close_resource(chaoxing if chaoxing is not None else tiku)


_parse_bool_flag = web_tasks.parse_bool_flag


def _sync_ai_engine_from_tiku(tiku_cfg) -> None:
    web_tasks.sync_ai_engine_from_tiku(tiku_cfg, get_ai_config_fn=get_ai_config)


def _run_study_task(task_id, store, common_config, tiku_config, notification_config):
    return web_tasks.run_study_task(
        task_id,
        store,
        common_config,
        tiku_config,
        notification_config,
        notification_cls=Notification,
        shutdown_mgr=shutdown_manager,
    )


def _launch_study_task(*args):
    return web_tasks.launch_study_task(*args, runner=_run_study_task)


def _launch_tool_task(task_id, store, config):
    return web_tasks.launch_tool_task(
        task_id,
        store,
        config,
        data_dir_path=DATA_DIR,
        login_client_factory=_login_client,
    )


def _start_course_tool(data):
    config = web_tasks.build_tool_config(data, load_web_config_fn=load_web_config)
    store = task_store
    try:
        task_id = web_tasks.start_course_tool_task(
            store,
            config,
            launch_tool=_launch_tool_task,
            load_catalog=True,
        )
    except TaskNotFound:
        label = "作业" if config["task_type"] == "homework" else "资源"
        return jsonify({"status": False, "msg": f"{label}列表已过期或不属于当前账号，请重新读取{label}"}), 404
    except TaskAlreadyRunning as exc:
        return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": exc.task_id}}), 409
    except web_tasks.TaskLaunchError as exc:
        logger.error(f"启动课程工具失败: {exc.cause}")
        return jsonify({"status": False, "msg": redact(exc.cause), "data": {"task_id": exc.task_id}}), 500
    except ValueError:
        raise
    except Exception as exc:
        logger.error(f"创建课程工具任务失败: {exc}")
        return jsonify({"status": False, "msg": redact(exc)}), 500
    return jsonify({"status": True, "data": {"task_id": task_id}})


chaoxing_agent_bridge = ChaoxingAgentBridge(
    get_task_store=lambda: task_store,
    get_data_dir=lambda: DATA_DIR,
    get_login_client=lambda: _login_client,
    get_load_web_config=lambda: load_web_config,
    get_save_web_config=lambda: save_web_config,
    config_lock=config_lock,
    get_launch_study=lambda: _launch_study_task,
    get_launch_tool=lambda: _launch_tool_task,
    get_shutdown_manager=lambda: shutdown_manager,
)


def shutdown_backend_resources() -> None:
    """Gracefully flush and close backend resources before stdin-EOF exit."""
    steps = (
        ("task_store.close", task_store.close),
        ("qr_login_manager.close_all", qr_login_manager.close_all),
        ("shutdown_ai_runtime", shutdown_ai_runtime),
        ("CacheDAO.flush", lambda: CacheDAO.get_shared().flush()),
        ("logger.complete", logger.complete),
    )
    for name, fn in steps:
        try:
            fn()
        except Exception as exc:
            if name != "logger.complete":
                logger.warning(f"退出清理步骤 {name} 失败: {redact(exc)}")


# 托盘与启动引导兼容入口（独立 exe 与单测使用）
is_port_in_use = tray_launcher.is_port_in_use
wait_for_server_ready = tray_launcher.wait_for_server_ready
watch_parent_stdin = tray_launcher.watch_parent_stdin


def create_tray_icon():
    return tray_launcher.create_tray_icon(SCRIPT_DIR)


def open_browser():
    tray_launcher.open_browser(PORT)


def tray_exit(icon, _item=None):
    tray_launcher.tray_exit(icon, _item, store=task_store, exit_fn=os._exit)


def setup_tray_icon():
    return tray_launcher.setup_tray_icon(script_dir=SCRIPT_DIR, port=PORT, on_exit=tray_exit)


def create_app(
    *,
    tauri_mode: bool | None = None,
    android_mode: bool | None = None,
    port: int | None = None,
    static_dir: str | None = None,
    get_bridge=None,
) -> Flask:
    """Create and configure the Flask application with all HTTP routes."""
    effective_tauri = TAURI_MODE if tauri_mode is None else bool(tauri_mode)
    effective_android = ANDROID_MODE if android_mode is None else bool(android_mode)
    effective_port = PORT if port is None else int(port)
    effective_static = STATIC_DIR if static_dir is None else static_dir

    if os.path.exists(effective_static):
        flask_app = Flask(__name__, static_folder=effective_static, static_url_path="")
    else:
        flask_app = Flask(__name__)

    # CORS 限定为本机来源, 防止用户浏览器中打开的任意网页跨域读取配置接口
    if not effective_tauri and not effective_android:
        CORS(flask_app, origins=[f"http://localhost:{effective_port}", f"http://127.0.0.1:{effective_port}"])

    flask_app.register_blueprint(ai_blueprint(get_chaoxing_bridge=get_bridge or (lambda: chaoxing_agent_bridge)))

    @flask_app.route("/api/login", methods=["POST"])
    def login():
        try:
            username, password, use_cookies = _credentials(_json_body())
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        try:
            with _login_client(username, password) as chaoxing:
                result = chaoxing.login(login_with_cookies=use_cookies)
                if not result["status"]:
                    return jsonify({"status": False, "msg": result.get("msg", "登录失败")}), 401
                display_name = ""
                get_display_name = getattr(chaoxing, "get_display_name", None)
                if callable(get_display_name):
                    try:
                        display_name = sanitize_display_name(get_display_name())
                    except Exception as exc:
                        logger.debug("登录后获取用户名失败: {}", exc)
                payload = {"username": username}
                if display_name:
                    payload["display_name"] = display_name
                return jsonify({"status": True, "msg": "登录成功", "data": payload})
        except requests.exceptions.RequestException as exc:
            _, message = classify_request_error(exc)
            logger.warning(f"登录网络/TLS异常: {redact(exc)}")
            return jsonify({"status": False, "transient": True, "msg": message}), 502
        except Exception as exc:
            logger.error(f"登录错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/login/qr/create", methods=["POST"])
    def login_qr_create():
        try:
            _json_body()
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        try:
            data = qr_login_manager.create_session()
            return jsonify({"status": True, "data": data})
        except QrLoginError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 502
        except Exception as exc:
            logger.error(f"创建扫码登录会话错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/login/qr/status", methods=["POST"])
    def login_qr_status():
        try:
            body = _json_body()
            data = qr_login_manager.poll_session(body.get("qr_token"))
            return jsonify({"status": True, "data": data})
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except QrLoginError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 502
        except Exception as exc:
            logger.error(f"轮询扫码登录状态错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/login/qr/cancel", methods=["POST"])
    def login_qr_cancel():
        try:
            body = _json_body()
            qr_login_manager.cancel_session(body.get("qr_token"))
            return jsonify({"status": True})
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"取消扫码登录会话错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/courses", methods=["POST"])
    def get_courses():
        try:
            username, password, use_cookies = _credentials(_json_body())
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        try:
            with _login_client(username, password) as chaoxing:
                result = chaoxing.login(login_with_cookies=use_cookies)
                if not result["status"]:
                    return jsonify({"status": False, "msg": result.get("msg", "登录失败")}), 401
                return jsonify({"status": True, "data": chaoxing.get_course_list()})
        except CookieSessionExpiredError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 401
        except requests.exceptions.RequestException as exc:
            _, message = classify_request_error(exc)
            logger.warning(f"获取课程列表网络/TLS异常: {redact(exc)}")
            return jsonify({"status": False, "transient": True, "msg": message}), 502
        except Exception as exc:
            logger.error(f"获取课程列表错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/course/statistics", methods=["POST"])
    def get_course_statistics():
        """Fetch visits and watched/total minutes for a single course via CourseTools.get_statistics."""
        try:
            username, password, use_cookies, course = web_tasks.parse_course_statistics_request(_json_body())
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        try:
            with _login_client(username, password) as chaoxing:
                result = chaoxing.login(login_with_cookies=use_cookies)
                if not result["status"]:
                    if result.get("transient"):
                        return jsonify({
                            "status": False,
                            "transient": True,
                            "msg": result.get("msg", "网络连接异常，请稍后重试"),
                        }), 502
                    return jsonify({"status": False, "msg": result.get("msg", "登录失败")}), 401
                target_course = dict(course)
                if not target_course.get("cpi"):
                    enrolled = chaoxing.get_course_list()
                    matched = next(
                        (
                            item for item in enrolled
                            if str(item.get("courseId", "")) == target_course["courseId"]
                            and str(item.get("clazzId", "")) == target_course["clazzId"]
                        ),
                        None,
                    )
                    if matched is None:
                        return jsonify({"status": False, "msg": "未找到对应的课程或班级"}), 404
                    target_course = matched
                stats = CourseTools(chaoxing).get_statistics(target_course)
                return jsonify({"status": True, "data": stats})
        except CookieSessionExpiredError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 401
        except requests.exceptions.RequestException as exc:
            _, message = classify_request_error(exc)
            logger.warning(f"获取课程统计网络/TLS异常: {redact(exc)}")
            return jsonify({"status": False, "transient": True, "msg": message}), 502
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"获取课程统计错误: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/config", methods=["GET", "POST"])
    def web_config():
        if request.method == "GET":
            return jsonify({
                "status": True,
                "data": web_tasks.enrich_web_config_with_ai_engine(load_web_config(), get_ai_config_fn=get_ai_config),
            })
        try:
            data = _json_body()
            normalized = web_tasks.parse_web_config_update(data)
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400

        with config_lock:
            stored = load_web_config()
            stored.pop("selectedCourses", None)
            incoming_tiku = None
            if "settings" in data:
                incoming_tiku = data["settings"].get("tiku_config")
                stored["settings"] = web_tasks.strip_tiku_ai_fields(data["settings"])
            accounts = stored.get("selectedCoursesByAccount", {})
            accounts = dict(accounts) if isinstance(accounts, dict) else {}
            accounts.update(normalized)
            stored["selectedCoursesByAccount"] = accounts
            if not save_web_config(stored):
                return jsonify({"status": False, "msg": "保存失败"}), 500
            if incoming_tiku is not None:
                _sync_ai_engine_from_tiku(incoming_tiku)
        return jsonify({"status": True, "msg": "保存成功"})

    @flask_app.route("/api/start", methods=["POST"])
    def start_study():
        try:
            data = _json_body()
            if data.get("task_type", "study") != "study":
                return _start_course_tool(data)
            common_config, configs = web_tasks.build_study_config(data)
        except (ValueError, InputFormatError) as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400

        try:
            task_id = web_tasks.start_study_task(
                task_store,
                common_config,
                configs,
                launch_study=_launch_study_task,
            )
        except TaskAlreadyRunning as exc:
            return jsonify({"status": False, "msg": redact(exc), "data": {"task_id": exc.task_id}}), 409
        except web_tasks.TaskLaunchError as exc:
            logger.error(f"启动任务错误: {exc.cause}")
            return jsonify({"status": False, "msg": redact(exc.cause), "data": {"task_id": exc.task_id}}), 500
        except Exception as exc:
            logger.error(f"创建任务失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500
        return jsonify({"status": True, "data": {"task_id": task_id}})

    @flask_app.route("/api/homework/list", methods=["POST"])
    def start_homework_list():
        """Scan standalone homeworks for selected courses or pasted homework list URLs as a background task."""
        try:
            data = _json_body()
            raw_options = data.get("tool_options")
            if raw_options is not None and not isinstance(raw_options, dict):
                raise ValueError("tool_options 必须为对象")
            merged_options = dict(raw_options or {})
            if "urls" in data and "urls" not in merged_options:
                merged_options["urls"] = data["urls"]
            payload = {**data, "task_type": "homework_list", "tool_options": merged_options}
            return _start_course_tool(payload)
        except (ValueError, InputFormatError) as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400

    @flask_app.route("/api/homework/run", methods=["POST"])
    def start_homework_run():
        """Solve selected standalone homeworks or pasted homework URLs governed by unified tiku submit settings."""
        try:
            data = _json_body()
            raw_options = data.get("tool_options")
            if raw_options is not None and not isinstance(raw_options, dict):
                raise ValueError("tool_options 必须为对象")
            merged_options = dict(raw_options or {})
            for key in ("source_task_id", "homework_ids", "resource_ids", "urls"):
                if key in data and key not in merged_options:
                    merged_options[key] = data[key]
            payload = {**data, "task_type": "homework", "tool_options": merged_options}
            return _start_course_tool(payload)
        except (ValueError, InputFormatError) as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400

    @flask_app.route("/api/task/<task_id>/resume", methods=["POST"])
    def resume_study(task_id):
        try:
            username, password, use_cookies = _credentials(_json_body())
            data = web_tasks.resume_study_task(
                task_store,
                task_id,
                username,
                password,
                use_cookies,
                data_dir_path=DATA_DIR,
                login_client_factory=_login_client,
                load_web_config_fn=load_web_config,
                launch_study=_launch_study_task,
                launch_tool=_launch_tool_task,
                require_saved=False,
            )
            return jsonify({"status": True, "data": data})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "上次任务已过期或没有可恢复的记录"}), 404
        except (ValueError, InputFormatError) as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except LoginError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 401
        except Exception as exc:
            logger.error(f"恢复任务失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>/stop", methods=["POST"])
    def stop_study(task_id):
        """Stop a task on request. Ownership comes from the stored account."""
        try:
            data = _json_body()
            username = data.get("username")
            if not isinstance(username, str) or not username.strip():
                raise ValueError("用户名不能为空")
            state = task_store.request_cancel(task_id, username.strip())
            return jsonify({"status": True, "data": {"task_id": task_id, "state": state}})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"停止任务失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>/open-downloads", methods=["POST"])
    def open_task_downloads(task_id):
        try:
            data = _json_body()
            username = data.get("username")
            if set(data) != {"username"} or not isinstance(username, str) or not username.strip():
                raise ValueError("打开下载目录需要当前账号，不能指定文件路径")
            path = course_tool_tasks.open_download_directory(task_store, username.strip(), task_id, DATA_DIR)
            return jsonify({"status": True, "data": {"path": path}})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"打开下载目录失败: {exc}")
            return jsonify({"status": False, "msg": f"无法打开下载目录：{redact(exc)}"}), 500

    @flask_app.route("/api/task/<task_id>/cancel-shutdown", methods=["POST"])
    def cancel_task_shutdown(task_id):
        """Cancel a scheduled shutdown or disarm auto-shutdown on a running task."""
        try:
            data = _json_body()
            username = data.get("username")
            if set(data) != {"username"} or not isinstance(username, str) or not username.strip():
                raise ValueError("取消关机需要当前账号")
            result = shutdown_manager.cancel_for_task(task_store, task_id, username.strip())
            return jsonify({"status": True, "data": {"task_id": task_id, **result}})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"取消关机失败: {exc}")
            return jsonify({"status": False, "msg": f"取消关机失败：{redact(exc)}"}), 500

    @flask_app.route("/api/task/<task_id>/quiz-review", methods=["POST"])
    def submit_task_quiz_review(task_id):
        """Submit a human review decision for a suspended chapter quiz."""
        try:
            username, decision = web_tasks.parse_quiz_review_decision(_json_body())
            result = task_store.submit_quiz_review(task_id, username, decision)
            return jsonify({"status": True, "data": result})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"提交人工核验决策失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>/face-verify", methods=["POST"])
    def resolve_task_face_verify(task_id):
        """Skip an active face verification prompt for a suspended video job."""
        try:
            username, action, verify_id = web_tasks.parse_face_verify_action(_json_body())
            result = task_store.resolve_face_verify(task_id, username, action, verify_id)
            return jsonify({"status": True, "data": result})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"处理人脸验证操作失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>/captcha", methods=["GET"])
    def get_task_captcha(task_id):
        """Return the active interactive captcha prompt for a task, or null."""
        try:
            prompt = task_store.get_captcha_prompt(task_id)
            return jsonify({"status": True, "data": prompt})
        except (TaskNotFound, KeyError):
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except Exception as exc:
            logger.error(f"获取验证码提示失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>/captcha", methods=["POST"])
    def resolve_task_captcha(task_id):
        """Submit, refresh, or skip an active interactive captcha prompt."""
        try:
            username, action, code, captcha_id = web_tasks.parse_captcha_action(_json_body())
            result = task_store.resolve_captcha(
                task_id, username, action, code=code, captcha_id=captcha_id
            )
            return jsonify({"status": True, "data": result})
        except TaskNotFound:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400
        except Exception as exc:
            logger.error(f"处理验证码操作失败: {exc}")
            return jsonify({"status": False, "msg": redact(exc)}), 500

    @flask_app.route("/api/task/<task_id>", methods=["GET"])
    def get_task_status(task_id):
        try:
            return jsonify({"status": True, "data": task_store.get_status(task_id)})
        except KeyError:
            return jsonify({"status": False, "msg": "任务不存在或已过期"}), 404

    @flask_app.route("/api/task/<task_id>/details", methods=["GET"])
    def get_task_details(task_id):
        try:
            return jsonify({"status": True, "data": task_store.get_details(task_id)})
        except KeyError:
            return jsonify({"status": False, "msg": "任务详情不存在或已过期"}), 404

    @flask_app.route("/api/logs/<task_id>", methods=["GET"])
    def get_logs(task_id):
        cursor = request.args.get("after", "0")
        if not cursor.isascii() or not cursor.isdecimal():
            return jsonify({"status": False, "msg": "after 必须为非负整数"}), 400
        try:
            after = int(cursor)
        except ValueError:
            return jsonify({"status": False, "msg": "after 必须为非负整数"}), 400
        try:
            return jsonify({"status": True, **task_store.read_logs(task_id, after)})
        except KeyError:
            return jsonify({"status": False, "msg": "任务日志不存在或已过期"}), 404

    @flask_app.route("/api/security/encryption", methods=["GET", "POST"])
    def security_encryption():
        """Inspect or toggle opt-in local credential & cookie encryption (enc:v1:)."""
        base_dir, web_cfg, ini_cfg = _resolve_security_paths()
        if request.method == "GET":
            with config_lock, cookie_lock:
                info = get_encryption_backend_info(data_dir_path=base_dir)
                enabled = is_encryption_enabled_in_dir(
                    data_dir_path=base_dir,
                    web_config_path=web_cfg,
                    config_ini_path=ini_cfg,
                )
                encrypted_cookies, plaintext_cookies = count_cookie_encryption_states(
                    data_dir_path=base_dir
                )
            return jsonify({
                "status": True,
                "data": {
                    "enabled": enabled,
                    "backend": info["backend"],
                    "available": info["available"],
                    "encrypted_cookies": encrypted_cookies,
                    "plaintext_cookies": plaintext_cookies,
                },
            })

        try:
            body = _json_body()
        except ValueError as exc:
            return jsonify({"status": False, "msg": redact(exc)}), 400

        enabled = body.get("enabled")
        if not isinstance(enabled, bool):
            return jsonify({"status": False, "msg": "enabled 必须为布尔值"}), 400

        with config_lock, cookie_lock:
            info = get_encryption_backend_info(data_dir_path=base_dir)
            if enabled and not info.get("available"):
                return jsonify({"status": False, "msg": "当前环境不支持本地凭据加密后端"}), 503
            try:
                counts = migrate_local_secrets(
                    enabled=enabled,
                    data_dir_path=base_dir,
                    web_config_path=web_cfg,
                    config_ini_path=ini_cfg,
                )
            except SecretDecryptionError as exc:
                logger.warning("解密迁移本地凭据失败: {}", redact(exc))
                return jsonify({"status": False, "msg": redact(exc)}), 422
            except (SecretEncryptionError, OSError, ValueError) as exc:
                logger.error("切换本地凭据加密失败: {}", redact(exc))
                return jsonify({"status": False, "msg": redact(exc)}), 500

        return jsonify({
            "status": True,
            "data": {
                "enabled": enabled,
                "backend": info["backend"],
                "available": info["available"],
                "migrated_config_fields": counts["migrated_config_fields"],
                "migrated_cookie_files": counts["migrated_cookie_files"],
                "restored_config_fields": counts["restored_config_fields"],
                "restored_cookie_files": counts["restored_cookie_files"],
            },
        })

    @flask_app.route("/api/diagnostics/report", methods=["GET"])
    def diagnostics_report():
        """返回已脱敏的诊断报告（可直接用于 GitHub Issue 反馈）。"""
        raw_include_logs = str(request.args.get("include_logs", "true")).strip().lower()
        include_logs = raw_include_logs not in {"0", "false", "no", "off"}
        description = str(request.args.get("description", ""))[:2000]
        report = build_diagnostic_report(
            data_dir=DATA_DIR,
            config=load_web_config(),
            description=description,
            include_logs=include_logs,
        )
        return jsonify({"status": True, "data": report})

    @flask_app.route("/api/health", methods=["GET"])
    def health():
        """健康检查"""
        return jsonify({"status": True, "msg": "OK"})

    @flask_app.route("/")
    def serve_index():
        """服务前端首页"""
        if os.path.exists(effective_static):
            return send_from_directory(effective_static, "index.html")
        return jsonify({"status": False, "msg": "前端未构建，请访问 http://localhost:5173 使用开发模式"}), 404

    @flask_app.route("/<path:path>")
    def serve_static(path):
        """服务静态文件，支持 SPA 客户端路由"""
        if not os.path.exists(effective_static):
            return jsonify({"status": False, "msg": "前端未构建"}), 404
        if path.startswith("api/"):
            return jsonify({"status": False, "msg": "Not Found"}), 404
        try:
            return send_from_directory(effective_static, path)
        except NotFound:
            return send_from_directory(effective_static, "index.html")

    return flask_app


app = create_app()


if __name__ == "__main__":
    tray_launcher.run_server_main(
        flask_app=app,
        host=HOST,
        port=PORT,
        headless=HEADLESS,
        tauri_mode=TAURI_MODE,
        script_dir=SCRIPT_DIR,
        static_dir=STATIC_DIR,
        data_dir_path=DATA_DIR,
        store=task_store,
        on_tray_exit=tray_exit,
        on_shutdown=shutdown_backend_resources,
    )
