# -*- coding: utf-8 -*-
import argparse
import base64
import configparser
import os
import sys
import tempfile
import threading
import time
import traceback
from typing import Any

from api.exceptions import InputFormatError, LoginError
from api.faceqr import poll_face_status
from api.logger import logger, set_console_level
from api.notification import Notification
from api.privacy import redact, register_config
from api.study_runner import (
    ChapterResult as ChapterResult,
    ChapterTask as ChapterTask,
    CourseResult as CourseResult,
    JobProcessor as JobProcessor,
    filter_courses as filter_courses,
    format_completion_summary as format_completion_summary,
    init_chaoxing as init_chaoxing,
    process_chapter as process_chapter,
    process_course as process_course,
    process_job as process_job,
    validate_jobs as validate_jobs,
)


def str_to_bool(value):
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "y", "on"}


def parse_args():
    """解析命令行参数"""
    parser = argparse.ArgumentParser(
        description="Samueli924/chaoxing",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )

    parser.add_argument("--use-cookies", action="store_true", help="使用cookies登录")

    parser.add_argument(
        "-c", "--config", type=str, default=None, help="使用配置文件运行程序"
    )
    parser.add_argument("-u", "--username", type=str, default=None, help="手机号账号")
    parser.add_argument("-p", "--password", type=str, default=None, help="登录密码")
    parser.add_argument(
        "-l", "--list", type=str, default=None, help="要学习的课程ID列表, 以 , 分隔"
    )
    parser.add_argument(
        "-s", "--speed", type=float, default=1.0, help="视频播放倍速 (默认1, 最大2)"
    )
    parser.add_argument(
        "-j", "--jobs", type=int, default=4, help="同时进行的章节数 (默认4, 如果一个章节有多个任务点，不会限制同时处理任务点的数量)"
    )

    parser.add_argument(
        "-v",
        "--verbose",
        "--debug",
        action="store_true",
        help="启用调试模式, 输出DEBUG级别日志",
    )
    parser.add_argument(
        "-a", "--notopen-action", type=str, default="retry",
        choices=["retry", "ask", "continue"],
        help="遇到关闭任务点时的行为: retry-重试, ask-询问, continue-继续"
    )
    parser.add_argument(
        "--retry-interval", type=float, default=1.0, help="重试等待时间, 单位秒 (默认1.0)"
    )
    parser.add_argument(
        "--parallel-media",
        action="store_true",
        default=False,
        help="允许同时播放多个视频/音频/直播任务（默认串行播放，避免超星进度回退）",
    )

    # 在解析之前捕获 -h 的行为
    if len(sys.argv) == 2 and sys.argv[1] in {"-h", "--help"}:
        parser.print_help()
        sys.exit(0)

    return parser.parse_args()


def _config_number(section, key, value, convert):
    """config.ini 数值转换, 坏值给可定位的报错而不是裸 traceback"""
    try:
        return convert(value)
    except (TypeError, ValueError) as exc:
        raise InputFormatError(
            f"config.ini [{section}] {key} 必须为数字, 当前值: {value!r}"
        ) from exc


def load_config_from_file(config_path):
    """从配置文件加载设置"""
    # 值可能含 %（密码、URL 编码），禁用插值避免 InterpolationSyntaxError
    config = configparser.ConfigParser(interpolation=None)
    if not config.read(config_path, encoding="utf8"):
        raise InputFormatError(f"配置文件不存在或无法读取: {config_path}")

    common_config: dict[str, Any] = {}
    tiku_config: dict[str, Any] = {}
    notification_config: dict[str, Any] = {}

    # 检查并读取common节
    if config.has_section("common"):
        common_config = dict(config.items("common"))
        # 处理course_list，将字符串转换为列表
        if "course_list" in common_config and common_config["course_list"]:
            common_config["course_list"] = [item.strip() for item in common_config["course_list"].split(",") if item.strip()]
        # 处理speed，将字符串转换为浮点数
        if "speed" in common_config:
            common_config["speed"] = _config_number("common", "speed", common_config["speed"], float)
        if "jobs" in common_config:
            common_config["jobs"] = _config_number("common", "jobs", common_config["jobs"], int)
        # 处理notopen_action，设置默认值为retry
        if "notopen_action" not in common_config:
            common_config["notopen_action"] = "retry"
        if "retry_interval" in common_config:
            common_config["retry_interval"] = _config_number("common", "retry_interval", common_config["retry_interval"], float)
        else:
            common_config["retry_interval"] = 1.0
        if "use_cookies" in common_config:
            common_config["use_cookies"] = str_to_bool(common_config["use_cookies"])
        if "parallel_media" in common_config:
            common_config["parallel_media"] = str_to_bool(common_config["parallel_media"])
        else:
            common_config["parallel_media"] = False
        if "username" in common_config and common_config["username"] is not None:
            common_config["username"] = common_config["username"].strip()
        if "password" in common_config and common_config["password"] is not None:
            common_config["password"] = common_config["password"].strip()

    # 检查并读取tiku节
    if config.has_section("tiku"):
        tiku_config = dict(config.items("tiku"))
        # 处理数值类型转换
        for key in ["delay", "cover_rate"]:
            if key in tiku_config:
                tiku_config[key] = _config_number("tiku", key, tiku_config[key], float)

    # 检查并读取notification节
    if config.has_section("notification"):
        notification_config = dict(config.items("notification"))

    return common_config, tiku_config, notification_config


def build_config_from_args(args):
    """从命令行参数构建配置"""
    common_config = {
        "use_cookies": args.use_cookies,
        "username": args.username,
        "password": args.password,
        "course_list": [item.strip() for item in args.list.split(",") if item.strip()] if args.list else None,
        "speed": args.speed if args.speed else 1.0,
        "jobs": args.jobs,
        "notopen_action": args.notopen_action if args.notopen_action else "retry",
        "retry_interval": args.retry_interval if args.retry_interval is not None else 1.0,
        "parallel_media": bool(getattr(args, "parallel_media", False)),
    }
    return common_config, {}, {}


def init_config():
    """初始化配置"""
    args = parse_args()
    if args.verbose:
        set_console_level("DEBUG")

    if args.config:
        return load_config_from_file(args.config)
    return build_config_from_args(args)


_CLI_FACE_LOCK = threading.Lock()


def wait_for_face_verification(
    payload: dict,
    *,
    cancel_check=None,
    poll_interval: float = 3.0,
) -> dict:
    """CLI 人脸识别扫码验证处理器：写入临时 PNG 文件、打印路径、每 3s 轮询并清理。"""
    raw_b64 = payload.get("qr_base64") or ""
    if isinstance(raw_b64, str) and "," in raw_b64 and raw_b64.startswith("data:"):
        raw_b64 = raw_b64.split(",", 1)[1]
    image = base64.b64decode(raw_b64, validate=True)
    chapter = payload.get("chapter_name") or "未知章节"
    session = payload.get("session")
    status_tokens = payload.get("status_tokens") or {}

    with _CLI_FACE_LOCK:
        qr_path = None
        try:
            with tempfile.NamedTemporaryFile(
                prefix="chaoxing_face_qr_", suffix=".png", delete=False
            ) as qr_file:
                qr_path = qr_file.name
                qr_file.write(image)
            print(f"章节「{chapter}」需要人脸验证。请使用登录对应账号的学习通 App 扫描二维码文件: {qr_path}")
            while True:
                if callable(cancel_check) and cancel_check():
                    return {"status": "cancelled"}
                state = poll_face_status(session, status_tokens)
                if state.get("failed"):
                    err = redact(state.get("error") or f"人脸验证状态查询失败 (status={state.get('status')})")
                    logger.warning("{}", err)
                    return {"status": "failed", "error": err}
                if state.get("done"):
                    print("人脸验证已通过，正在继续学习任务...")
                    return {"status": "verified"}
                time.sleep(poll_interval)
        finally:
            if qr_path is not None:
                try:
                    os.unlink(qr_path)
                except FileNotFoundError:
                    pass


def main():
    """主程序入口"""
    chaoxing = None
    notification = None
    try:
        # 初始化配置
        common_config, tiku_config, notification_config = init_config()
        register_config(common_config)
        register_config(tiku_config)
        register_config(notification_config)

        # 强制播放按照配置文件调节
        common_config["speed"] = min(2.0, max(1.0, common_config.get("speed", 1.0)))
        common_config["notopen_action"] = common_config.get("notopen_action", "retry")
        common_config.setdefault("parallel_media", False)
        common_config.setdefault("face_verify_handler", wait_for_face_verification)
        if not common_config.get("parallel_media", False) and int(common_config.get("jobs", 4)) > 1:
            logger.info("视频/音频/直播任务默认串行播放（避免超星进度回退），测验与文档任务照常并行")

        # 初始化超星实例
        chaoxing = init_chaoxing(common_config, tiku_config)

        # 设置外部通知
        notification = Notification()
        notification.config_set(notification_config)
        notification = notification.get_notification_from_config()
        notification.init_notification()

        # 检查当前登录状态
        _login_state = chaoxing.login(login_with_cookies=common_config.get("use_cookies", False))
        if not _login_state["status"]:
            raise LoginError(_login_state["msg"])

        # 获取所有的课程列表
        all_course = chaoxing.get_course_list()

        # 过滤要学习的课程
        course_task = filter_courses(all_course, common_config.get("course_list"), interactive=True)

        # 开始学习
        logger.info(f"课程列表过滤完毕, 当前课程任务数量: {len(course_task)}")
        results = [process_course(chaoxing, course, common_config) for course in course_task]
        summary = format_completion_summary(list(zip(course_task, results)))
        if summary:
            logger.info(summary)
        summary_tail = f"\n{summary}" if summary else ""
        failed = sum(len(result.failed) for result in results)
        skipped = sum(len(result.skipped) for result in results)
        unconfirmed = sum(not result.verification or result.verification.get("status") != "confirmed" for result in results)
        if failed or skipped or unconfirmed:
            message = f"课程处理结束：{failed} 个章节失败，{skipped} 个章节跳过，{unconfirmed} 门课程平台完成状态未确认"
            logger.warning(message)
            notification.send(f"chaoxing : {message}{summary_tail}")
            return 1

        logger.info("所有课程学习任务已完成")
        notification.send(f"chaoxing : 所有课程学习任务已完成{summary_tail}")
        return 0

    except SystemExit as e:
        if e.code != 0:
            logger.error(f"错误: 程序异常退出, 返回码: {e.code}")
        sys.exit(e.code)
    except KeyboardInterrupt as e:
        logger.error(f"错误: 程序被用户手动中断, {e}")
        return 130
    except InputFormatError as e:
        logger.error(f"配置或输入错误: {e}")
        return 2
    except BaseException as e:
        logger.error(f"错误: {type(e).__name__}: {e}")
        logger.error(traceback.format_exc())
        try:
            notification.send(f"chaoxing : 出现错误 {type(e).__name__}: {e}\n{traceback.format_exc()}")
        except Exception as notify_exc:
            logger.debug("异常告警通知发送失败（已忽略）: {}", redact(notify_exc))
        raise e
    finally:
        if chaoxing is not None:
            chaoxing.close()


if __name__ == "__main__":
    sys.exit(main())
