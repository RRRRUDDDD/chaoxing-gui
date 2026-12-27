"""Lower-level AI study services (practice grading, question explanation, graph generation).

Kept free of `api.ai.tools` / `api.ai.agent_tools` imports so tool handlers and
`api.ai.study_ai` share a strict acyclic dependency graph.
"""
from __future__ import annotations

import json
import re
from typing import Any, Callable, Dict, List, Optional

from api.answer_check import match_answer
from api.ai.config import AIConfigStore
from api.ai.db import AIDB, normalize_for_match
from api.ai.engine import strip_markdown_code_block
from api.ai.llm import ModelCallResult, call_model


def resolve_model_or_raise(config_store: AIConfigStore, model_id: Optional[str] = None):
    cfg = config_store.load()
    pair = None
    if model_id:
        pair = config_store.find_model(str(model_id).strip(), cfg)
    if not pair:
        pair = config_store.resolve_agent_model(cfg)
    if not pair:
        raise ValueError("请先在「模型设置」中配置 API Key 并选择一个可用 AI 模型")
    return cfg, pair[0], pair[1]


def check_practice_answer(question: Dict[str, Any], user_answer: str) -> bool:
    correct = str(question.get("answer") or "").strip()
    given = str(user_answer or "").strip()
    if not correct or not given:
        return False
    if normalize_for_match(correct) == normalize_for_match(given):
        return True
    qtype = str(question.get("questionType") or "").strip().lower()
    if qtype in ("multiple", "completion"):
        expected_parts = {normalize_for_match(p) for p in re.split(r"###|[;；,，\n]+", correct) if normalize_for_match(p)}
        given_parts = {normalize_for_match(p) for p in re.split(r"###|[;；,，\n]+", given) if normalize_for_match(p)}
        if expected_parts and expected_parts == given_parts:
            return True
    if qtype in ("judgement", "judgment"):
        t_set = {"正确", "对", "t", "true", "√", "1", "yes", "是"}
        f_set = {"错误", "错", "f", "false", "×", "0", "no", "否"}
        c_low, g_low = correct.lower(), given.lower()
        if (c_low in t_set and g_low in t_set) or (c_low in f_set and g_low in f_set):
            return True
    # Try chaoxing option matcher (handles A/B/C/D vs option text!)
    opts = [ln.strip() for ln in str(question.get("options") or "").splitlines() if ln.strip()]
    if opts:
        q_info = {"title": question.get("question", ""), "options": opts, "type": qtype or "single"}
        m_corr = match_answer(correct, q_info)
        m_user = match_answer(given, q_info)
        if m_corr.answer is not None and m_user.answer is not None and m_corr.answer == m_user.answer:
            return True
    return False


def explain_question_with_ai(
    db: AIDB,
    config_store: AIConfigStore,
    question_id: int,
    user_answer: str = "",
    *,
    llm_caller: Optional[Callable[..., ModelCallResult]] = None,
) -> Dict[str, Any]:
    q = db.get_question(question_id)
    if not q:
        raise ValueError("题目不存在")
    cfg, platform, model = resolve_model_or_raise(config_store)
    prompt = [
        "你是耐心的学科辅导老师，请为下面这道题提供清晰、准确的中文解析（包含核心考点、排除干扰项理由和记忆要点）。",
        f"【题型】{q.get('questionType') or '通用'}",
        f"【题目】{q['question']}",
    ]
    if q.get("options"):
        prompt.append(f"【选项】\n{q['options']}")
    prompt.append(f"【参考答案】{q['answer']}")
    if user_answer:
        prompt.append(f"【学生作答】{user_answer}")
    caller = llm_caller or call_model
    res = caller(
        platform,
        model,
        [{"role": "user", "content": "\n".join(prompt)}],
        timeout=int(cfg["engine"].get("modelTimeout", 45)),
        retry_count=1,
    )
    explanation = res.content.strip()
    if explanation:
        db.save_question({**q, "explanation": explanation})
    return {
        "questionId": question_id,
        "explanation": explanation,
        "reasoning": res.reasoning,
        "modelName": res.model_name,
    }


def generate_study_graph_with_ai(
    db: AIDB,
    config_store: AIConfigStore,
    *,
    subject_id: int,
    topic: str = "",
    folder_id: Optional[int] = None,
    llm_caller: Optional[Callable[..., ModelCallResult]] = None,
) -> Dict[str, Any]:
    graph = db.get_study_graph(subject_id)
    subject = graph["subject"]
    cfg, platform, model = resolve_model_or_raise(config_store)

    sample_questions: List[Dict[str, Any]] = []
    if folder_id is not None and folder_id >= 0:
        sample_questions = db.list_questions(folder_id=folder_id, page=1, page_size=40)["items"]

    q_block = ""
    if sample_questions:
        lines = [f"- (id={q['id']}) {q['question'][:100]} -> 答案: {q['answer'][:60]}" for q in sample_questions[:30]]
        q_block = "\n【参考题库题目（请尽量提取这些题涉及的知识点，并在 linkedQuestionIds 中填入对应 id）】\n" + "\n".join(lines)

    prompt = (
        f"你是课程知识图谱设计师。请为学科「{subject['name']}」"
        + (f"（说明：{subject['description']}）" if subject.get("description") else "")
        + (f"，聚焦主题「{topic}」" if topic else "")
        + "生成结构化的知识图谱。\n"
        "请只输出一个合法 JSON 对象（不要代码块、不要多余文字），格式如下：\n"
        '{"nodes":[{"key":"k1","name":"核心概念","summary":"50字内精炼概括","parentKey":null,"linkedQuestionIds":[1,2]}],'
        '"edges":[{"fromKey":"k1","toKey":"k2","relation":"前置/包含/推导"}]}\n'
        "要求：生成 6 到 14 个清晰的知识点节点，层级合理，关系有意义。"
        + q_block
    )

    caller = llm_caller or call_model
    res = caller(
        platform,
        model,
        [{"role": "user", "content": prompt}],
        timeout=max(60, int(cfg["engine"].get("modelTimeout", 45))),
        retry_count=1,
        max_tokens=4096,
    )
    raw_text = strip_markdown_code_block(res.content)
    start = raw_text.find("{")
    end = raw_text.rfind("}")
    if start < 0 or end < start:
        raise ValueError("AI 未返回有效的知识图谱 JSON")
    parsed = json.loads(raw_text[start : end + 1])
    nodes_spec = parsed.get("nodes") or []
    edges_spec = parsed.get("edges") or []
    if not isinstance(nodes_spec, list) or not nodes_spec:
        raise ValueError("AI 生成的知识点列表为空")

    valid_qids = {int(q["id"]) for q in sample_questions}
    key_to_id: Dict[str, int] = {}
    created_nodes: List[Dict[str, Any]] = []

    tx_ctx = db._write_tx() if hasattr(db, "_write_tx") else db._connect()
    with tx_ctx:
        # Pass 1: create nodes
        for idx, spec in enumerate(nodes_spec[:24]):
            if not isinstance(spec, dict):
                continue
            name = str(spec.get("name") or "").strip()
            if not name:
                continue
            key = str(spec.get("key") or f"n{idx + 1}").strip()
            saved = db.save_graph_node(
                {
                    "subjectId": subject_id,
                    "nodeKey": key,
                    "name": name,
                    "summary": str(spec.get("summary") or "").strip(),
                    "sortOrder": idx,
                }
            )
            key_to_id[key] = saved["id"]
            created_nodes.append(saved)
            for qid in spec.get("linkedQuestionIds") or []:
                try:
                    qid_int = int(qid)
                    if qid_int in valid_qids:
                        db.link_question_node(qid_int, saved["id"])
                except (TypeError, ValueError):
                    continue

        # Pass 2: wire parentId + edges
        for spec in nodes_spec[:24]:
            if not isinstance(spec, dict):
                continue
            key = str(spec.get("key") or "").strip()
            pkey = str(spec.get("parentKey") or "").strip()
            if key in key_to_id and pkey in key_to_id and key_to_id[key] != key_to_id[pkey]:
                node_row = next((n for n in created_nodes if n["id"] == key_to_id[key]), None)
                if node_row:
                    db.save_graph_node({**node_row, "parentId": key_to_id[pkey]})
                db.save_graph_edge(subject_id, key_to_id[pkey], key_to_id[key], "包含")

        for edge in edges_spec[:40]:
            if not isinstance(edge, dict):
                continue
            fk = str(edge.get("fromKey") or "").strip()
            tk = str(edge.get("toKey") or "").strip()
            if fk in key_to_id and tk in key_to_id and key_to_id[fk] != key_to_id[tk]:
                db.save_graph_edge(subject_id, key_to_id[fk], key_to_id[tk], str(edge.get("relation") or "").strip())

    return {
        "graph": db.get_study_graph(subject_id),
        "createdNodeCount": len(created_nodes),
        "modelName": res.model_name,
    }
