"""Question bank, AI answer query, practice stats, and web search tools."""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

from api.ai.search import perform_web_search
from api.ai.tools.registry import (
    ToolContext,
    ToolRegistry,
    ToolSpec,
    coerce_bool,
    coerce_int,
)


def _handle_search_bank(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    keyword = str(args.get("keyword") or "").strip()
    pending_only = bool(coerce_bool(args.get("pending_only")))
    folder_id = coerce_int(args.get("folder_id"))
    question_type = str(args.get("question_type") or "").strip()
    limit = max(1, min(20, coerce_int(args.get("limit"), 8) or 8))
    res = ctx.db.list_questions(
        folder_id=folder_id,
        keyword=keyword,
        question_type=question_type,
        pending_only=pending_only,
        page=1,
        page_size=limit,
    )
    slim_items = [
        {
            "id": q["id"],
            "question": q["question"][:180],
            "options": (q.get("options") or "")[:180],
            "answer": q["answer"][:140],
            "explanation": (q.get("explanation") or "")[:120],
            "questionType": q.get("questionType"),
            "pendingCorrection": bool(q.get("isPendingCorrection")),
            "mastery": q.get("mastery", 0),
            "folderName": q.get("folderName"),
        }
        for q in res.get("items") or []
    ]
    return {"ok": True, "total": res.get("total", 0), "items": slim_items}, effects


def _handle_save_question(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    question_text = str(args.get("question") or "").strip()
    answer_text = str(args.get("answer") or "").strip()
    if not question_text or not answer_text:
        return {"ok": False, "error": "题干和答案不能为空"}, effects
    folder_id = max(0, coerce_int(args.get("folder_id"), 0) or 0)
    saved = ctx.db.save_question({
        "question": question_text,
        "answer": answer_text,
        "options": str(args.get("options") or "").strip(),
        "questionType": str(args.get("question_type") or "short").strip(),
        "explanation": str(args.get("explanation") or "").strip(),
        "isAi": True,
        "folderId": folder_id,
    })
    effects.append({"type": "bank_changed"})
    return {
        "ok": True,
        "id": saved["id"],
        "question": saved["question"][:100],
        "answer": saved["answer"][:100],
    }, effects


def _handle_correct_question(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    qid = coerce_int(args.get("question_id"))
    if qid is None or qid <= 0:
        return {"ok": False, "error": "请提供有效的题目 ID"}, effects
    pending_flag = coerce_bool(args.get("pending"))
    corrected_answer = args.get("answer")
    explanation = args.get("explanation")
    updated = ctx.db.set_pending_correction(
        qid,
        bool(pending_flag) if pending_flag is not None else False,
        corrected_answer=str(corrected_answer).strip() if corrected_answer is not None else None,
        explanation=str(explanation).strip() if explanation is not None else None,
    )
    effects.append({"type": "bank_changed"})
    return {
        "ok": True,
        "id": updated["id"],
        "question": updated["question"][:100],
        "answer": updated["answer"][:120],
        "pendingCorrection": bool(updated.get("isPendingCorrection")),
    }, effects


def _handle_answer_question(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    if ctx.engine is None:
        return {"ok": False, "error": "查题引擎未就绪"}, effects
    title = str(args.get("title") or "").strip()
    if not title:
        return {"ok": False, "error": "题目题干不能为空"}, effects
    allow_local = coerce_bool(args.get("allow_local"))
    ans = ctx.engine.answer_question(
        {
            "title": title,
            "options": str(args.get("options") or ""),
            "type": str(args.get("type") or "single"),
            "images": [],
        },
        allow_local=True if allow_local is None else allow_local,
        allow_ai=True,
        record_log=True,
        request_path="/agent-query",
        request_method="POST",
    )
    effects.append({"type": "bank_changed"})
    return {
        "ok": bool(ans.get("ok")),
        "answer": ans.get("answer", ""),
        "source": ans.get("source", ""),
        "modelName": ans.get("modelName", ""),
        "error": ans.get("error", ""),
    }, effects


def _handle_practice_stats(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    mode = str(args.get("mode") or "wrong").strip().lower()
    if mode not in ("wrong", "unmastered", "smart"):
        mode = "wrong"
    limit = max(1, min(20, coerce_int(args.get("limit"), 8) or 8))
    hist = ctx.db.list_practice_history(limit=10)
    candidates = ctx.db.list_practice_candidates(mode=mode, limit=limit)
    return {
        "ok": True,
        "total": hist.get("total", 0),
        "correct": hist.get("correct", 0),
        "accuracy": hist.get("accuracy", 0.0),
        "mode": mode,
        "weakQuestions": [
            {
                "id": q["id"],
                "question": q["question"][:160],
                "answer": q["answer"][:100],
                "questionType": q.get("questionType"),
                "mastery": q.get("mastery", 0),
                "wrongCount": q.get("wrongCount", 0),
                "pendingCorrection": bool(q.get("isPendingCorrection")),
            }
            for q in candidates
        ],
    }, effects


def _handle_web_search(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    query = str(args.get("query") or "").strip()
    if not query:
        return {"ok": False, "error": "搜索关键词不能为空"}, effects
    cfg = ctx.config_store.load()
    search_cfg = cfg.get("search") or {}
    if not search_cfg.get("enabled"):
        return {
            "ok": False,
            "error": "联网搜索尚未启用，请先在「模型与搜题设置」中开启联网搜题并填写对应搜索引擎 API Key。",
        }, effects
    outcome = perform_web_search(query, search_cfg)
    if outcome.get("status") != "success":
        return {"ok": False, "error": outcome.get("error") or "联网搜索失败"}, effects
    return {
        "ok": True,
        "provider": outcome.get("provider"),
        "query": outcome.get("query"),
        "results": outcome.get("results") or [],
    }, effects


def _summarize_answer_question(result: Dict[str, Any]) -> str:
    ans = str(result.get("answer") or "")
    return f"答案：{ans[:60]}" if ans else "已完成查题"


def register_bank_tools(registry: ToolRegistry) -> None:
    """Register local question bank, answering, practice, and web search tools."""
    specs = [
        ToolSpec(
            name="ai_search_bank",
            label="检索本地题库",
            description="在本地 AI SQLite 题库中按关键词、文件夹或题型检索题目，或列出待修正错题。",
            parameters={
                "type": "object",
                "properties": {
                    "keyword": {"type": "string", "description": "搜索关键词（可为空）"},
                    "pending_only": {"type": "boolean", "description": "是否仅查看待修正错题"},
                    "folder_id": {"type": "integer", "description": "可选：按题库文件夹 ID 筛选"},
                    "question_type": {
                        "type": "string",
                        "enum": ["single", "multiple", "judgement", "completion", "short"],
                        "description": "可选：按题型筛选",
                    },
                    "limit": {"type": "integer", "description": "返回条数上限（默认 8，最多 20）"},
                },
                "required": [],
            },
            handler=_handle_search_bank,
            read_only=True,
            summarizer=lambda r: f"命中 {len(r.get('items') or [])} / 共 {r.get('total', 0)} 题",
        ),
        ToolSpec(
            name="ai_save_question",
            label="保存题目到本地题库",
            description="将一道题目、答案及解析保存到本地 AI 题库。",
            parameters={
                "type": "object",
                "properties": {
                    "question": {"type": "string", "description": "题目题干"},
                    "answer": {"type": "string", "description": "标准答案"},
                    "options": {"type": "string", "description": "选项（可选，每行一个）"},
                    "question_type": {
                        "type": "string",
                        "enum": ["single", "multiple", "judgement", "completion", "short"],
                        "description": "题型",
                    },
                    "explanation": {"type": "string", "description": "解析（可选）"},
                    "folder_id": {"type": "integer", "description": "目标文件夹 ID（默认 0 为默认文件夹）"},
                },
                "required": ["question", "answer"],
            },
            handler=_handle_save_question,
            summarizer=lambda r: f"已入库（ID #{r.get('id')}）",
        ),
        ToolSpec(
            name="ai_correct_question",
            label="修正本地题库题目",
            description="修正本地题库中指定 ID 题目的标准答案与解析，并可解除其「待修正」状态。",
            parameters={
                "type": "object",
                "properties": {
                    "question_id": {"type": "integer", "description": "本地题库题目 ID"},
                    "answer": {"type": "string", "description": "修正后的标准答案"},
                    "explanation": {"type": "string", "description": "补充或修正后的解析（可选）"},
                    "pending": {"type": "boolean", "description": "是否仍保持待修正标记，默认 false（解除待修正）"},
                },
                "required": ["question_id"],
            },
            handler=_handle_correct_question,
            summarizer=lambda r: f"已更新题目 #{r.get('id')}",
        ),
        ToolSpec(
            name="ai_answer_question",
            label="调用 AI 查题引擎答题",
            description="调用完整 AI 查题管线（本地题库 -> 同题判重 -> 联网搜题 -> 多模型投票）解答一道题目。",
            parameters={
                "type": "object",
                "properties": {
                    "title": {"type": "string", "description": "题目题干"},
                    "options": {"type": "string", "description": "选项（可选）"},
                    "type": {
                        "type": "string",
                        "enum": ["single", "multiple", "judgement", "completion", "short"],
                        "description": "题型（默认 single）",
                    },
                    "allow_local": {"type": "boolean", "description": "是否允许优先命中本地题库（默认 true）"},
                },
                "required": ["title"],
            },
            handler=_handle_answer_question,
            summarizer=_summarize_answer_question,
        ),
        ToolSpec(
            name="ai_practice_stats",
            label="查询刷题统计与薄弱错题",
            description="获取刷题历史正确率、最近练习记录以及优先需要巩固的薄弱/错题列表。",
            parameters={
                "type": "object",
                "properties": {
                    "mode": {
                        "type": "string",
                        "enum": ["wrong", "unmastered", "smart"],
                        "description": "筛选模式：wrong（错题/待修正）、unmastered（未满级）、smart（综合薄弱优先），默认 wrong。",
                    },
                    "limit": {"type": "integer", "description": "返回题目条数上限（默认 8，最多 20）"},
                },
                "required": [],
            },
            handler=_handle_practice_stats,
            read_only=True,
            summarizer=lambda r: f"正确率 {r.get('accuracy', 0)}%（共 {r.get('total', 0)} 次练习）",
        ),
        ToolSpec(
            name="ai_web_search",
            label="执行联网搜索",
            description="调用已配置的联网搜索引擎检索最新资料、概念定义、公式定理或冷门教材知识点。",
            parameters={
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索关键词或问题"},
                },
                "required": ["query"],
            },
            handler=_handle_web_search,
            read_only=True,
            requires_search=True,
            summarizer=lambda r: f"联网返回 {len(r.get('results') or [])} 条参考资料",
        ),
    ]
    for spec in specs:
        registry.register(spec)
