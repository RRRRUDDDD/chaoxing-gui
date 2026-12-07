"""Hybrid Tiku adapter integrating AI (Local SQLite + AI) with existing TikuOcs.

Supports user-selected dual-bank cooperation order:
- local_ocs_ai: Local SQLite -> External OCS -> Built-in AI
- local_ai_ocs: Local SQLite -> Built-in AI -> External OCS
- local_ai_only: Local SQLite -> Built-in AI
- ocs_only: External OCS only (still auto-saves new answers to local SQLite if enabled)
"""
from __future__ import annotations

from re import sub
from typing import Any, Callable, Dict, List, Optional

from api.answer import CacheDAO, Tiku, _apply_ocr_to_title_if_needed, _has_ocs_tiku_config
from api.answer_check import check_answer, match_answer
from api.logger import logger
from api.ocs_tiku import TikuOcs
from api.ai.config import VALID_PRIORITIES
from api.ai.engine import normalize_question_type


class TikuHybrid(Tiku):
    """Dual-bank Tiku coordinating local SQLite bank, AI engine, and external OCS Tiku."""

    SUPPORTS_BATCH_QUERY = True

    def __init__(self, *, ai_engine=None, config_store=None) -> None:
        super().__init__()
        self.name = "AI 协同题库"
        self._engine = ai_engine
        self._config_store = config_store
        self._ocs: Optional[TikuOcs] = None
        self._priority: str = "local_ocs_ai"
        self._ai_enabled: bool = False
        self._auto_save: bool = True
        self._default_folder_id: int = 0
        self._batch_size: int = 5
        self.last_batch_meta: List[Dict[str, Any]] = []

    def _get_engine(self):
        if self._engine is None:
            from api.ai import get_ai_engine
            self._engine = get_ai_engine()
        return self._engine

    def _get_config_store(self):
        if self._config_store is None:
            from api.ai import get_ai_config
            self._config_store = get_ai_config()
        return self._config_store

    def _init_tiku(self):
        conf = self._conf or {}
        ai_cfg = self._get_config_store().load()
        ai_engine_cfg = ai_cfg.get("engine", {})

        # Allow task-level tiku_config overrides, fallback to AI global engine config
        if "ai_enabled" in conf:
            self._ai_enabled = str(conf.get("ai_enabled")).strip().lower() in ("true", "1", "yes")
        else:
            self._ai_enabled = bool(ai_engine_cfg.get("enabled", False))

        raw_priority = str(conf.get("ai_priority") or ai_engine_cfg.get("priority") or "local_ocs_ai").strip()
        self._priority = raw_priority if raw_priority in VALID_PRIORITIES else "local_ocs_ai"
        self._auto_save = bool(ai_engine_cfg.get("autoSaveToBank", True))
        self._default_folder_id = int(ai_engine_cfg.get("defaultFolderId", 0))
        if "batch_size" in conf:
            self._batch_size = self.BATCH_SIZE
        else:
            try:
                self._batch_size = max(1, min(20, int(ai_engine_cfg.get("batchSize", 5))))
            except (TypeError, ValueError):
                self._batch_size = 5

        has_ocs = _has_ocs_tiku_config(conf)
        if has_ocs and self._priority != "local_ai_only":
            ocs = TikuOcs()
            ocs.config_set(conf)
            ocs.init_tiku()
            if not ocs.DISABLE:
                self._ocs = ocs

        if not self._ai_enabled and self._ocs is None:
            self.DISABLE = True
            logger.info("AI 与外部 OCS 题库均未启用，已停用题库功能")

    def _validate_candidate(self, answer: str, q_info: Dict[str, Any]) -> Optional[str]:
        cleaned = str(answer or "").strip()
        if not cleaned:
            return None
        if q_info.get("options") or q_info.get("type") in ("completion", "matching"):
            matched = match_answer(cleaned, q_info, self.true_list, self.false_list)
            if matched.answer is not None:
                return cleaned
            return None
        if check_answer(cleaned, q_info.get("type", ""), self):
            return cleaned
        return None

    def _save_to_local_bank(self, q_info: Dict[str, Any], answer: str, *, is_ai: bool, model_name: str) -> None:
        if not self._auto_save:
            return
        raw_type = q_info.get("type") or q_info.get("questionType") or ""
        norm_type = normalize_question_type(raw_type) if str(raw_type).strip() else ""
        try:
            self._get_engine().db.upsert_cached_answer(
                question=str(q_info.get("title") or ""),
                options=q_info.get("options") or "",
                question_type=norm_type,
                answer=answer,
                model_name=model_name,
                folder_id=self._default_folder_id,
                is_ai=is_ai,
            )
        except Exception as exc:
            logger.debug("写入 AI 本地题库失败: {}", exc)

    def _try_ocs(self, q_info: Dict[str, Any]) -> Optional[str]:
        if self._ocs is None:
            return None
        ans = self._ocs._query(q_info)
        if self._ocs.query_diagnostics:
            self.query_diagnostics.extend(self._ocs.query_diagnostics)
        if not ans:
            return None
        valid = self._validate_candidate(ans, q_info)
        if valid:
            self._save_to_local_bank(q_info, valid, is_ai=False, model_name="外部 OCS 题库")
            return valid
        return None

    def _try_ai(self, q_info: Dict[str, Any]) -> Optional[str]:
        if not self._ai_enabled:
            return None
        res = self._get_engine().answer_question(
            q_info,
            allow_local=False,
            allow_ai=True,
            record_log=True,
            request_path="/chaoxing/study",
            request_method="INTERNAL",
        )
        self.query_diagnostics.append(
            {
                "source": "ai_engine",
                "status": "selected" if res.get("ok") else "failed",
                "model": res.get("modelName") or "",
                "error": res.get("error") or "",
            }
        )
        if res.get("ok") and res.get("answer"):
            return str(res["answer"]).strip()
        return None

    def _query(self, q_info: Dict[str, Any]) -> Optional[str]:
        engine = self._get_engine()

        # Step 1: Always check local SQLite bank first (unless ocs_only without ai)
        if self._ai_enabled or self._priority != "ocs_only":
            matched, local_status = engine.lookup_local(q_info, allow_same_check=self._ai_enabled)
            if matched and matched.get("answer"):
                valid = self._validate_candidate(matched["answer"], q_info)
                if valid:
                    self.query_diagnostics.append({"source": f"ai_{local_status}", "status": "selected"})
                    logger.info("AI 本地题库命中 ({}): {} -> {}", local_status, q_info.get("title"), valid)
                    return valid

        # Step 2: Execute configured cooperation order
        if self._priority == "local_ai_ocs":
            ans = self._try_ai(q_info)
            if ans:
                return ans
            return self._try_ocs(q_info)

        if self._priority == "local_ai_only":
            return self._try_ai(q_info)

        if self._priority == "ocs_only":
            return self._try_ocs(q_info)

        # Default: local_ocs_ai
        ans = self._try_ocs(q_info)
        if ans:
            return ans
        return self._try_ai(q_info)

    def _prepare_question(self, q_info: Dict[str, Any]) -> tuple[Dict[str, Any], str]:
        prepared = dict(q_info)
        _apply_ocr_to_title_if_needed(prepared)
        cache_key = CacheDAO.question_key(prepared)
        prepared["title"] = sub(r"^\d+", "", str(prepared.get("title") or ""))
        prepared["title"] = sub(r"（\d+\.\d+分）$", "", prepared["title"])
        return prepared, cache_key

    def query_batch(
        self,
        questions: List[Dict[str, Any]],
        *,
        cancel_check: Optional[Callable[[], bool]] = None,
        batch_size: Optional[int] = None,
        skip_cache: bool = False,
        query_delay: float = 0.0,
        wait_fn: Optional[Callable[[float], bool]] = None,
        auto_save: Optional[bool] = None,
    ) -> List[Optional[str]]:
        """Batch-query a list of questions: fast local SQLite / OCS pass first, then batched AI."""
        self.query_diagnostics = []
        self.last_batch_meta = [{"source": "none", "modelName": ""} for _ in questions]
        if self.DISABLE or not questions:
            return [None for _ in questions]

        def _cancelled() -> bool:
            return bool(callable(cancel_check) and cancel_check())

        def _sleep_delay() -> bool:
            if query_delay and query_delay > 0:
                if callable(wait_fn):
                    return bool(wait_fn(query_delay))
            return _cancelled()

        engine = self._get_engine()
        cache_dao = CacheDAO.get_shared()
        answers: List[Optional[str]] = [None] * len(questions)
        prepared_list: List[Optional[Dict[str, Any]]] = [None] * len(questions)
        cache_keys: List[str] = [""] * len(questions)
        unresolved: List[int] = []

        # Step 1: Preprocess & fast local CacheDAO + SQLite lookup (+ OCS first if configured)
        for idx, raw_q in enumerate(questions):
            if _cancelled():
                return answers
            if raw_q.get("undecodable"):
                self.last_batch_meta[idx] = {"source": "undecodable", "modelName": ""}
                continue
            if raw_q.get("unsupported"):
                self.last_batch_meta[idx] = {"source": "unsupported", "modelName": ""}
                continue

            prepared, cache_key = self._prepare_question(raw_q)
            prepared_list[idx] = prepared
            cache_keys[idx] = cache_key

            if not skip_cache:
                cached = cache_dao.get_cache(cache_key)
                if cached and prepared.get("options") and prepared.get("type") in ("single", "multiple"):
                    if match_answer(cached, prepared).answer is None:
                        cached = None
                if cached:
                    answers[idx] = cached.strip()
                    self.last_batch_meta[idx] = {"source": "cache", "modelName": "本地缓存"}
                    self.query_diagnostics.append({"source": "cache", "status": "selected"})
                    logger.info("从缓存中获取答案：{} -> {}", prepared["title"], answers[idx])
                    continue

                if self._ai_enabled or self._priority != "ocs_only":
                    matched, local_status = engine.lookup_local(prepared, allow_same_check=self._ai_enabled)
                    if matched and matched.get("answer"):
                        valid = self._validate_candidate(matched["answer"], prepared)
                        if valid:
                            answers[idx] = valid
                            self.last_batch_meta[idx] = {
                                "source": "local_same" if local_status == "same_hit" else "local",
                                "modelName": matched.get("modelName") or "本地题库",
                            }
                            self.query_diagnostics.append({"source": f"ai_{local_status}", "status": "selected"})
                            cache_dao.add_cache(cache_key, valid)
                            logger.info("AI 本地题库命中 ({}): {} -> {}", local_status, prepared["title"], valid)
                            continue

            if self._priority in ("local_ocs_ai", "ocs_only") and self._ocs is not None and not skip_cache:
                if _sleep_delay():
                    return answers
                ocs_ans = self._try_ocs(prepared)
                if ocs_ans:
                    answers[idx] = ocs_ans
                    self.last_batch_meta[idx] = {"source": "ocs", "modelName": "外部 OCS 题库"}
                    cache_dao.add_cache(cache_key, ocs_ans)
                    continue

            unresolved.append(idx)

        # Step 2: Batch AI solving for remaining questions
        still_unresolved: List[int] = []
        if unresolved and self._ai_enabled and self._priority != "ocs_only" and not _cancelled():
            batch_inputs = [prepared_list[idx] for idx in unresolved]
            resolved_size = batch_size if batch_size is not None else self._batch_size
            should_auto_save = self._auto_save if auto_save is None else bool(auto_save)
            ai_results = engine.answer_questions_batch(
                batch_inputs,
                batch_size=resolved_size,
                allow_local=False,
                allow_ai=True,
                record_log=True,
                request_path="/chaoxing/study/batch",
                request_method="INTERNAL",
                cancel_check=cancel_check,
                auto_save=should_auto_save,
            )
            for idx, res in zip(unresolved, ai_results):
                prepared = prepared_list[idx]
                raw_ans = str(res.get("answer") or "").strip() if res.get("ok") else ""
                valid = self._validate_candidate(raw_ans, prepared) if raw_ans else None
                self.query_diagnostics.append(
                    {
                        "source": res.get("source") or "ai_engine",
                        "status": "selected" if valid else "failed",
                        "model": res.get("modelName") or "",
                        "error": res.get("error") or "",
                    }
                )
                if valid:
                    answers[idx] = valid
                    self.last_batch_meta[idx] = {
                        "source": res.get("source") or "ai",
                        "modelName": res.get("modelName") or "AI",
                    }
                    if not skip_cache:
                        cache_dao.add_cache(cache_keys[idx], valid)
                else:
                    still_unresolved.append(idx)
        else:
            still_unresolved = unresolved

        # Step 3: If priority is local_ai_ocs, try OCS for any questions AI could not solve
        if still_unresolved and self._priority == "local_ai_ocs" and self._ocs is not None and not skip_cache:
            for idx in still_unresolved:
                if _cancelled() or _sleep_delay():
                    return answers
                prepared = prepared_list[idx]
                ocs_ans = self._try_ocs(prepared)
                if ocs_ans:
                    answers[idx] = ocs_ans
                    self.last_batch_meta[idx] = {"source": "ocs", "modelName": "外部 OCS 题库"}
                    cache_dao.add_cache(cache_keys[idx], ocs_ans)

        return answers

    def close(self) -> bool:
        ocs_ok = True
        if self._ocs is not None:
            try:
                ocs_ok = self._ocs.close()
            except Exception as exc:
                logger.warning("关闭外部 OCS 题库失败: {}", exc)
                ocs_ok = False
        base_ok = super().close()
        return ocs_ok and base_ok
