# -*- coding: utf-8 -*-
import math
import time

from api.base import _is_cancelled, _wait_for_cancel
from api.live import Live, extract_live_metrics
from api.logger import logger

DEFAULT_HEARTBEAT_INTERVAL = 59.0
DEFAULT_FALLBACK_DURATION = 30 * 60.0
MIN_HEARTBEAT_INTERVAL = 15.0
PROGRESS_TICK_SECONDS = 1.0
RETRY_WAIT_SECONDS = 5.0
STATUS_RETRY_WAIT_SECONDS = 2.0
STATUS_POLL_EVERY = 5
MAX_CONSECUTIVE_FAILURES = 3
MAX_EXTRA_ROUNDS = 30
TAIL_MERGE_THRESHOLD = 10.0


def _report_progress(progress_callback, current_seconds: float, total_seconds: float) -> None:
    if not callable(progress_callback):
        return
    try:
        total = max(0.0, float(total_seconds))
        current = max(0.0, min(total, float(current_seconds))) if total > 0 else max(0.0, float(current_seconds))
        progress_callback(current, total)
    except Exception as exc:
        logger.debug("直播进度回调执行失败: {}", exc)


def _fetch_status_with_retry(live: Live, cancel_check=None) -> dict | None:
    """获取直播状态，首次失败时短退避重试一次。"""
    if _is_cancelled(cancel_check):
        return None
    status = live.get_status()
    if isinstance(status, dict) or _is_cancelled(cancel_check):
        return status if isinstance(status, dict) else None
    logger.warning("直播状态获取失败，{}秒后重试", int(STATUS_RETRY_WAIT_SECONDS))
    if _wait_for_cancel(STATUS_RETRY_WAIT_SECONDS, cancel_check):
        return None
    status = live.get_status()
    return status if isinstance(status, dict) else None


def _submit_heartbeat(live: Live, cancel_check=None, *, max_retries: int = 1) -> bool:
    """提交一次直播心跳，失败后按退避间隔重试。"""
    if _is_cancelled(cancel_check):
        return False
    if live.do_finish():
        return True
    if _is_cancelled(cancel_check):
        return False

    # 明确缺少参数或鉴权拒绝时重试无意义，直接失败
    if getattr(live, "last_finish_error", None) == "missing_params":
        return False
    if getattr(live, "last_finish_http_status", None) in (401, 403):
        return False

    for attempt in range(max_retries):
        logger.warning("直播时长提交失败，将在{}秒后重试 (第{}次)", int(RETRY_WAIT_SECONDS), attempt + 1)
        if _wait_for_cancel(RETRY_WAIT_SECONDS, cancel_check):
            return False
        if live.do_finish():
            return True
        if _is_cancelled(cancel_check):
            return False
    return False


def _wait_with_progress(
    wait_seconds: float,
    start_watched: float,
    logical_gain: float,
    total_duration: float,
    cancel_check=None,
    progress_callback=None,
) -> bool:
    """分段等待并持续上报进度（避免长等待导致前端 active_jobs 过期），返回 True 表示被取消。"""
    if wait_seconds <= 0:
        return _is_cancelled(cancel_check)

    # 无进度回调时直接走单次 _wait_for_cancel（内部已按 <=1s 分片响应取消）
    if not callable(progress_callback):
        return _wait_for_cancel(wait_seconds, cancel_check)

    deadline = time.monotonic() + wait_seconds
    elapsed = 0.0
    while elapsed < wait_seconds:
        remaining = wait_seconds - elapsed
        step = min(PROGRESS_TICK_SECONDS, remaining)
        if _wait_for_cancel(step, cancel_check):
            return True
        # 兼容单元测试中 mock time.sleep 不推进真实时钟的情况，同时在真实运行时贴合 monotonic 时钟
        now_elapsed = wait_seconds - max(0.0, deadline - time.monotonic())
        elapsed = max(elapsed + step, now_elapsed)
        ratio = min(1.0, elapsed / wait_seconds) if wait_seconds > 0 else 1.0
        _report_progress(progress_callback, start_watched + logical_gain * ratio, total_duration)
    return _is_cancelled(cancel_check)


class LiveProcessor:
    @staticmethod
    def run_live(
        live: Live,
        speed: float = 1.0,
        cancel_check=None,
        progress_callback=None,
        heartbeat_interval: float = DEFAULT_HEARTBEAT_INTERVAL,
    ) -> bool:
        """循环提交直播时长，支持断点续刷、实时进度回调、状态回查与补刷。"""
        if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not math.isfinite(speed) or speed <= 0:
            logger.error("直播倍速无效，必须大于零: {}", speed)
            return False
        if (
            isinstance(heartbeat_interval, bool)
            or not isinstance(heartbeat_interval, (int, float))
            or not math.isfinite(heartbeat_interval)
            or heartbeat_interval <= 0
        ):
            heartbeat_interval = DEFAULT_HEARTBEAT_INTERVAL

        if _is_cancelled(cancel_check):
            return False

        # 1. 获取直播状态（包含总时长、已看时长、流参数等）
        live_status = _fetch_status_with_retry(live, cancel_check=cancel_check)
        if _is_cancelled(cancel_check):
            return False
        if not live_status:
            logger.error("直播状态获取失败，无法继续")
            return False

        metrics = extract_live_metrics(live_status)
        has_server_progress = (metrics["is_passed"] is not None) or (metrics["watched"] is not None)

        # 2. 若平台已确认通过，直接完成
        if metrics["is_passed"] is True:
            done_total = metrics["required_duration"] or metrics["duration"] or DEFAULT_FALLBACK_DURATION
            _report_progress(progress_callback, done_total, done_total)
            logger.success("直播'{}'平台已确认完成，无需重复刷取", live.name)
            return True

        # 3. 明确尚未开播且无回放时，提前中止，避免白等默认 30 分钟
        has_finish_params = live.has_finish_params() if hasattr(live, "has_finish_params") and callable(live.has_finish_params) else True
        if metrics["live_status"] == 0 and not metrics["duration"] and not metrics["vdoid"] and not has_finish_params:
            logger.warning("直播'{}'尚未开播且暂无回放内容，暂无法刷取时长", live.name)
            return False

        # 4. 确定目标总时长与已看时长（支持断点续刷）
        duration = metrics["duration"]
        required_duration = metrics["required_duration"]
        target_duration = required_duration if required_duration and (not duration or required_duration <= duration) else duration
        if not target_duration or target_duration <= 0:
            logger.warning("无法获取直播总时长，默认按30分钟处理")
            target_duration = DEFAULT_FALLBACK_DURATION

        current_watched = min(target_duration, metrics["watched"] or 0.0)
        remaining = max(0.0, target_duration - current_watched)

        # 5. 计算心跳节奏（修复旧版对次数和间隔双重除 speed 的问题，同时做最小间隔风控保护）
        logical_step = float(heartbeat_interval)
        min_real_step = min(MIN_HEARTBEAT_INTERVAL, logical_step)
        real_step = max(min_real_step, logical_step / float(speed))
        effective_speed = logical_step / real_step

        if speed > effective_speed + 0.05:
            logger.info(
                "直播'{}'请求倍速 {:.2f}x 已按安全心跳间隔({:.0f}s)限制为约 {:.2f}x",
                live.name,
                float(speed),
                real_step,
                effective_speed,
            )

        logger.info(
            "开始刷取直播'{}'，目标时长{}秒，已观看{}秒，剩余{}秒（当前节奏 {:.2f}x）",
            live.name,
            int(math.ceil(target_duration)),
            int(current_watched),
            int(math.ceil(remaining)),
            effective_speed,
        )
        _report_progress(progress_callback, current_watched, target_duration)

        # 6. 初始心跳（进入播放页即上报一次，建立服务端计时起点）
        if not _submit_heartbeat(live, cancel_check=cancel_check):
            if _is_cancelled(cancel_check):
                return False
            logger.error("直播时长提交重试失败")
            return False

        if remaining <= 0:
            _report_progress(progress_callback, target_duration, target_duration)
            logger.success("直播'{}'时长已达标，确认完成", live.name)
            return True

        # 7. 主循环：等待周期 -> 上报心跳 -> 周期回查服务端状态
        success_beats = 1
        consecutive_failures = 0
        extra_rounds = 0
        last_server_watched = metrics["watched"]
        stagnant_checks = 0

        while True:
            if _is_cancelled(cancel_check):
                return False

            remaining = max(0.0, target_duration - current_watched)
            if remaining <= 0:
                # 仅当服务端此前返回过进度/通过标记时，才在收尾时再回查一次并视需要补刷
                if not has_server_progress:
                    break
                verify_status = live.get_status()
                if _is_cancelled(cancel_check):
                    return False
                if not isinstance(verify_status, dict):
                    break
                verify_metrics = extract_live_metrics(verify_status)
                if verify_metrics["is_passed"] is True:
                    break
                server_watched = verify_metrics["watched"]
                if server_watched is not None and server_watched < target_duration - 1.0:
                    if last_server_watched is not None and server_watched <= last_server_watched + 1.0:
                        stagnant_checks += 1
                    else:
                        stagnant_checks = 0
                    last_server_watched = server_watched
                    if stagnant_checks >= 2 or extra_rounds >= MAX_EXTRA_ROUNDS:
                        logger.warning(
                            "直播'{}'服务端已看时长停滞({:.0f}/{:.0f}s)或已达补刷上限，停止补刷",
                            live.name,
                            server_watched,
                            target_duration,
                        )
                        return False
                    # 服务端计入时长不足（常见于平台忽略倍速按墙钟计时），降回 1x 补刷
                    if effective_speed > 1.01:
                        logger.info(
                            "直播'{}'服务端累计时长为 {:.0f}/{:.0f}s，降为 1.0x 自动补刷剩余时长",
                            live.name,
                            server_watched,
                            target_duration,
                        )
                        effective_speed = 1.0
                    current_watched = server_watched
                    _report_progress(progress_callback, current_watched, target_duration)
                    extra_rounds += 1
                    continue
                break

            # 合并尾部极短零头，避免发出间隔仅 1~2 秒的超短心跳
            if remaining <= logical_step + TAIL_MERGE_THRESHOLD:
                step_logical = remaining
            else:
                step_logical = logical_step
            step_real = step_logical / effective_speed

            if _wait_with_progress(
                step_real,
                current_watched,
                step_logical,
                target_duration,
                cancel_check=cancel_check,
                progress_callback=progress_callback,
            ):
                return False

            if _submit_heartbeat(live, cancel_check=cancel_check):
                consecutive_failures = 0
                success_beats += 1
                current_watched = min(target_duration, current_watched + step_logical)
                _report_progress(progress_callback, current_watched, target_duration)
                watched_min = int(math.ceil(current_watched / 60.0))
                total_min = max(1, int(math.ceil(target_duration / 60.0)))
                logger.info("直播'{}'已观看{}/{}分钟", live.name, min(watched_min, total_min), total_min)

                # 周期性回查服务端状态，若已提前通过则直接结束
                if current_watched < target_duration and success_beats % STATUS_POLL_EVERY == 0:
                    polled = live.get_status()
                    if _is_cancelled(cancel_check):
                        return False
                    if isinstance(polled, dict):
                        polled_metrics = extract_live_metrics(polled)
                        if polled_metrics["is_passed"] is not None or polled_metrics["watched"] is not None:
                            has_server_progress = True
                        if polled_metrics["is_passed"] is True:
                            _report_progress(progress_callback, target_duration, target_duration)
                            logger.success("直播'{}'平台已提前确认完成", live.name)
                            return True
                        if polled_metrics["watched"] is not None:
                            last_server_watched = polled_metrics["watched"]
                            if polled_metrics["watched"] >= target_duration and polled_metrics["is_passed"] is not False:
                                _report_progress(progress_callback, target_duration, target_duration)
                                logger.success("直播'{}'平台时长已达标，提前完成", live.name)
                                return True
                            if polled_metrics["watched"] > current_watched:
                                current_watched = min(target_duration, polled_metrics["watched"])
                                _report_progress(progress_callback, current_watched, target_duration)
            else:
                if _is_cancelled(cancel_check):
                    return False
                consecutive_failures += 1
                if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                    logger.error("直播'{}'连续{}轮时长提交失败，中止刷取", live.name, consecutive_failures)
                    return False
                logger.warning(
                    "直播'{}'本轮时长提交重试仍失败（连续第{}/{}次），将在下一周期继续尝试",
                    live.name,
                    consecutive_failures,
                    MAX_CONSECUTIVE_FAILURES,
                )

        _report_progress(progress_callback, target_duration, target_duration)
        logger.success("直播'{}'时长刷取完成", live.name)
        return True
