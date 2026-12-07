# -*- coding: utf-8 -*-
"""
题库门面与工厂注册模块。

保持对外的 `CacheDAO`、`Tiku`、`normalize_submit_mode` 公共导出完全兼容，
并将 `Tiku.get_tiku_from_config` 的具体实现注册至 `api.tiku_base`，
从而实现 `answer -> {tiku_base, ocs_tiku, ai.tiku_adapter}` 单向无环依赖。
"""
from api.logger import logger
from api.tiku_base import (
    CacheDAO as CacheDAO,
    Tiku as Tiku,
    VALID_SUBMIT_MODES as VALID_SUBMIT_MODES,
    _apply_ocr_to_title_if_needed as _apply_ocr_to_title_if_needed,
    _has_ocs_tiku_config as _has_ocs_tiku_config,
    _parse_bool_option as _parse_bool_option,
    _parse_clamped_int as _parse_clamped_int,
    _prepare_option_lines as _prepare_option_lines,
    apply_ocr_to_title_if_needed as apply_ocr_to_title_if_needed,
    has_ocs_tiku_config as has_ocs_tiku_config,
    normalize_submit_mode as normalize_submit_mode,
    register_tiku_factory,
)


def _resolve_tiku_from_config(tiku: Tiku) -> Tiku:
    """从配置文件加载具体题库实现（TikuHybrid 或 TikuOcs）。"""
    if not tiku._conf:
        tiku.config_set(tiku._get_conf())
    if tiku.DISABLE:
        return tiku
    conf = tiku._conf or {}
    has_ocs = has_ocs_tiku_config(conf)
    ai_override = conf.get("ai_enabled")
    if ai_override is not None:
        ai_enabled = str(ai_override).strip().lower() in ("true", "1", "yes")
    else:
        try:
            from api.ai import get_ai_config
            ai_enabled = bool(get_ai_config().load().get("engine", {}).get("enabled", False))
        except Exception:
            ai_enabled = False

    if ai_enabled:
        from api.ai.tiku_adapter import TikuHybrid
        new_cls = TikuHybrid()
        new_cls.config_set(conf)
        return new_cls

    if not has_ocs:
        tiku.DISABLE = True
        logger.error("未找到题库配置, 已忽略题库功能")
        return tiku
    from api.ocs_tiku import TikuOcs
    new_cls = TikuOcs()
    new_cls.config_set(conf)
    return new_cls


register_tiku_factory(_resolve_tiku_from_config)

__all__ = ["CacheDAO", "Tiku", "normalize_submit_mode"]
