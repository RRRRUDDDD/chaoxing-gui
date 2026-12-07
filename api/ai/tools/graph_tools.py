"""Knowledge graph and spaced-repetition (FSRS/Ebbinghaus) review tools."""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from api.ai.forgetting import utc_now_iso
from api.ai.tools.registry import ToolContext, ToolRegistry, ToolSpec, coerce_int


def _handle_get_study_overview(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    del args
    effects: List[Dict[str, Any]] = []
    stats = ctx.db.get_stats()
    folders = [
        {"id": f["id"], "name": f["name"], "questionCount": f.get("questionCount", 0)}
        for f in (ctx.db.list_folders() or [])[:20]
    ]
    subjects = ctx.db.list_subjects() or []
    practice = ctx.db.list_practice_history(limit=10)
    now_iso = utc_now_iso()
    due_nodes: List[Dict[str, Any]] = []
    for subj in subjects[:12]:
        try:
            g = ctx.db.get_study_graph(int(subj["id"]))
            for n in g.get("nodes") or []:
                ret = float(n.get("retention", 1.0))
                due_at = n.get("nextReviewDue")
                is_due = (
                    (ret < 0.75)
                    or (bool(due_at) and str(due_at) <= now_iso)
                    or int(n.get("mastery", 0)) == 0
                )
                if is_due:
                    due_nodes.append({
                        "nodeId": n["id"],
                        "subjectId": subj["id"],
                        "subjectName": subj["name"],
                        "name": n["name"],
                        "mastery": n["mastery"],
                        "retentionPct": int(round(ret * 100)),
                        "nextReviewDue": due_at,
                        "questionCount": len(n.get("questions") or []),
                    })
        except Exception:
            continue
    due_nodes.sort(key=lambda item: (item["retentionPct"], item["mastery"]))
    return {
        "ok": True,
        "stats": stats,
        "practiceAccuracy": practice.get("accuracy", 0.0),
        "folders": folders,
        "subjects": [
            {"id": s["id"], "name": s["name"], "nodeCount": s.get("nodeCount", 0)}
            for s in subjects[:20]
        ],
        "dueNodes": due_nodes[:15],
    }, effects


def _handle_get_knowledge_graph(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    subjects = ctx.db.list_subjects() or []
    sid = coerce_int(args.get("subject_id"))
    sname = str(args.get("subject_name") or "").strip()
    target_id: Optional[int] = sid
    if target_id is None and sname:
        low = sname.lower()
        exact = [s for s in subjects if str(s.get("name") or "").strip().lower() == low]
        matches = exact or [s for s in subjects if low in str(s.get("name") or "").lower()]
        if len(matches) == 1:
            target_id = int(matches[0]["id"])
        elif len(matches) > 1:
            names = "、".join(f"{m['name']}(id={m['id']})" for m in matches[:5])
            return {"ok": False, "error": f"匹配到多个学科：{names}，请指定 subject_id"}, effects
        else:
            return {"ok": False, "error": f"未找到名为「{sname}」的学科知识图谱"}, effects
    if target_id is None:
        if len(subjects) == 1:
            target_id = int(subjects[0]["id"])
        else:
            avail = "、".join(f"{s['name']}(id={s['id']})" for s in subjects[:8]) or "暂无学科"
            return {"ok": False, "error": f"请提供 subject_id 或 subject_name。当前学科：{avail}"}, effects
    g = ctx.db.get_study_graph(target_id)
    nodes_slim = [
        {
            "id": n["id"],
            "name": n["name"],
            "summary": (n.get("summary") or "")[:100],
            "mastery": n["mastery"],
            "retentionPct": int(round(float(n.get("retention", 0)) * 100)),
            "nextReviewDue": n.get("nextReviewDue"),
            "questionCount": len(n.get("questions") or []),
        }
        for n in (g.get("nodes") or [])[:40]
    ]
    return {
        "ok": True,
        "subject": g["subject"],
        "nodeCount": len(g.get("nodes") or []),
        "edgeCount": len(g.get("edges") or []),
        "nodes": nodes_slim,
    }, effects


def _handle_review_knowledge_node(args: Dict[str, Any], ctx: ToolContext) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    effects: List[Dict[str, Any]] = []
    nid = coerce_int(args.get("node_id"))
    quality = str(args.get("quality") or "good").strip()
    if nid is None or nid <= 0:
        return {"ok": False, "error": "请提供有效的知识点 node_id"}, effects
    res = ctx.db.review_graph_node(nid, quality)
    effects.append({"type": "graph_changed"})
    return {"ok": True, **res}, effects


def _summarize_study_overview(result: Dict[str, Any]) -> str:
    due = len(result.get("dueNodes") or [])
    return (
        f"{result.get('stats', {}).get('totalQuestions', 0)} 题 · "
        f"{len(result.get('subjects') or [])} 学科 · {due} 个待复习知识点"
    )


def _summarize_knowledge_graph(result: Dict[str, Any]) -> str:
    subj = (result.get("subject") or {}).get("name", "")
    return f"《{subj}》共 {result.get('nodeCount', 0)} 个知识点"


def register_graph_tools(registry: ToolRegistry) -> None:
    """Register study overview, knowledge graph, and node review tools."""
    specs = [
        ToolSpec(
            name="ai_get_study_overview",
            label="读取学习总览与到期复习",
            description="获取完整的个人学习总览：本地题库目录列表、学科知识图谱列表、刷题正确率以及按艾宾浩斯遗忘曲线筛选出的到期/低留存待复习知识点。",
            parameters={
                "type": "object",
                "properties": {},
                "required": [],
            },
            handler=_handle_get_study_overview,
            read_only=True,
            summarizer=_summarize_study_overview,
        ),
        ToolSpec(
            name="ai_get_knowledge_graph",
            label="查询学科知识图谱",
            description="查看指定学科的知识图谱全部知识点（含掌握度、记忆留存率、下次复习时间、关联题目数及概念关系边）。支持传 subject_id 或学科名称关键词。",
            parameters={
                "type": "object",
                "properties": {
                    "subject_id": {"type": "integer", "description": "学科 ID（与 subject_name 二选一）"},
                    "subject_name": {"type": "string", "description": "学科名称或关键词（模糊匹配）"},
                },
                "required": [],
            },
            handler=_handle_get_knowledge_graph,
            read_only=True,
            summarizer=_summarize_knowledge_graph,
        ),
        ToolSpec(
            name="ai_review_knowledge_node",
            label="记录知识点复习评价",
            description="在辅导或自测完成后，为某个知识图谱节点记录一次复习评价，自动推进艾宾浩斯记忆阶段与掌握度。",
            parameters={
                "type": "object",
                "properties": {
                    "node_id": {"type": "integer", "description": "知识图谱节点 ID"},
                    "quality": {
                        "type": "string",
                        "enum": ["poor", "fair", "good"],
                        "description": "本次复习掌握情况：poor（遗忘/不会）、fair（模糊/一般）、good（熟练掌握）",
                    },
                },
                "required": ["node_id", "quality"],
            },
            handler=_handle_review_knowledge_node,
            summarizer=lambda r: f"已记录复习（掌握度 {r.get('mastery', 0)}/3）",
        ),
    ]
    for spec in specs:
        registry.register(spec)
