"""Core AI question-answering pipeline.

Combines:
1. Local SQLite exact match
2. AI same-question deduplication check
3. Web search enhancement
4. Vision multimodal direct answering for image questions (api/question_images.py)
5. Multi-model concurrent base answering with structured few-shot prompts
6. Summary/review tier model synthesis + majority-vote fallback
7. Auto-caching into SQLite + RequestLogs recording
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.answer_check import match_answer, parse_options, split_answers
from api.logger import logger
from api.privacy import redact
from api.question_images import download_image, png_data_url, validate_images
from api.ai.config import AIConfigStore
from api.ai.db import AIDB, normalize_question_text
from api.ai.llm import ModelCallError, ModelCallResult, call_model
from api.ai.search import perform_web_search

_IMG_SRC_RE = re.compile(r'<img[^>]*src=["\']([^"\']+)["\'][^>]*>', re.IGNORECASE)

_SYSTEM_RULES = (
    '你是专业答题助手。最终只输出一行 JSON：{"answer":"答案正文"}。\n'
    '选择题 answer 必须是选项正文（与选项原文去掉 A./B. 后一致），禁止写 A/B/C/D，禁止写「B. 传动角」这种带字母前缀的形式。\n'
    '判断题 answer 只能是「正确」或「错误」。\n'
    '多选题多个答案用 ### 连接；填空题多空也用 ### 连接。'
)

_FEW_SHOTS: Dict[str, List[Tuple[str, str]]] = {
    "single": [
        (
            "【题目类型：单选题】\n【题目】\n凸轮机构中，从动件运动规律取决于（ ）。\n"
            "【选项】\nA. 压力角\nB. 传动角\nC. 极力夹角\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"传动角"}',
        ),
        (
            '【题目类型：单选题】\n【题目】\nThe gerund of the verb "meet" is ____.\n'
            "【选项】\nA. meet\nB. meeted\nC. to meet\nD. meeting\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"meeting"}',
        ),
    ],
    "multiple": [
        (
            "【题目类型：多选题】\n【题目】\n下列属于输入设备的有（ ）。\n"
            "【选项】\nA. 键盘\nB. 显示器\nC. 鼠标\nD. 打印机\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"键盘###鼠标"}',
        ),
    ],
    "judgement": [
        (
            "【题目类型：判断题】\n【题目】\n地球绕太阳公转一周约为 365 天。\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"正确"}',
        ),
        (
            "【题目类型：判断题】\n【题目】\n纯净水的 pH 值一定等于 7。\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"错误"}',
        ),
    ],
    "completion": [
        (
            "【题目类型：填空题】\n【题目】\n中国的首都是____，最大的城市是____。\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"北京###上海"}',
        ),
    ],
    "matching": [
        (
            "【题目类型：连线题】\n【题目】\n匹配中英文。\n"
            "【选项】\n第1组 1 苹果\n第1组 2 书\n第2组 A book\n第2组 B apple\n\n请作答，并在最后输出答案 JSON：",
            '{"answer":"1:B;2:A"}',
        ),
    ],
}

_TYPE_LABELS = {
    "single": "单选题",
    "multiple": "多选题",
    "judgement": "判断题",
    "completion": "填空题",
    "short": "简答题",
    "translation": "翻译题",
    "matching": "连线题",
}

_BATCH_COMMON_PROMPT = (
    "你是专业答题助手。根据提供的共享阅读材料（如有）与题目数组作答，只输出一个 JSON 数组，不要 Markdown 代码块或任何额外解释。\n"
    '输出格式：[{"id":"题号","answer":"答案正文"}]\n'
    "要求：\n"
    "- 每题必须恰好返回一个对象，按输入顺序输出，id 与输入完全一致，严禁遗漏、重复或改写 id。\n"
    "- 如存在 material 字段，表示本批题目共享该阅读材料，请结合材料作答，不要为材料本身生成答案。\n"
    "- 如题目含 constraint 字段，必须严格遵守其中的排除或超集约束。\n"
    "- [公式: ...] 为还原后的 LaTeX 公式。\n"
    "以下仅包含本批实际出现的题型规则："
)

_BATCH_TYPE_RULES: Tuple[Tuple[str, str], ...] = (
    ("single", "【单选题规则】answer 必须是唯一正确选项的正文（去掉 A./B. 前缀），禁止只写字母或带字母前缀。"),
    ("multiple", "【多选题规则】answer 必须由多个正确选项的正文以 ### 连接组成（去掉字母前缀），不得遗漏或多选。"),
    ("judgement", "【判断题规则】answer 只能是「正确」或「错误」。"),
    ("completion", "【填空题规则】按空顺序作答，多空用 ### 连接；如给出 blank_count，答案空数必须与 blank_count 严格一致。"),
    ("short", "【简答题规则】直接给出准确、凝练的核心要点答案。"),
    ("translation", "【翻译题规则】直接给出忠实通顺的目标语言译文。"),
    ("matching", "【连线题规则】options 包含第1组与第2组条目，按第1组出现顺序输出「第1组标识:第2组标识」，各配对用英文分号 ; 分隔（如 1:B;2:A），每项第1组条目恰好匹配一个第2组标识，不要输出选项文字。"),
)


def build_batch_system_prompt(qtypes: List[str]) -> str:
    """Assemble batch system prompt dynamically including only rules for question types present."""
    present = {normalize_question_type(t) for t in qtypes}
    sections = [_BATCH_COMMON_PROMPT]
    for kind, rule in _BATCH_TYPE_RULES:
        if kind in present:
            sections.append(rule)
    return "\n\n".join(sections)


def extract_question_material(q_info: Dict[str, Any]) -> str:
    """Extract shared reading/passage material from compatible question fields."""
    if not isinstance(q_info, dict):
        return ""
    for key in ("material", "passage", "shared_material", "sharedMaterial", "passages"):
        val = q_info.get(key)
        if not val:
            continue
        if isinstance(val, str):
            text = val.strip()
            if text:
                return text
        elif isinstance(val, dict):
            parts = [str(val.get(k) or "").strip() for k in ("title", "text", "content")]
            text = "\n".join(p for p in parts if p)
            if text:
                return text
        elif isinstance(val, list):
            parts = []
            for item in val:
                if isinstance(item, str) and item.strip():
                    parts.append(item.strip())
                elif isinstance(item, dict):
                    sub = "\n".join(str(item.get(k) or "").strip() for k in ("title", "text", "content") if str(item.get(k) or "").strip())
                    if sub:
                        parts.append(sub)
            text = "\n\n".join(parts)
            if text:
                return text
    return ""


def _question_has_images(q_info: Dict[str, Any]) -> bool:
    if not isinstance(q_info, dict):
        return False
    raw_images = q_info.get("images")
    if isinstance(raw_images, list) and any(isinstance(x, str) and x.startswith("data:image/") for x in raw_images):
        return True
    ctx = q_info.get("_image_context")
    if isinstance(ctx, dict) and isinstance(ctx.get("urls"), list) and any(str(u).strip() for u in ctx["urls"]):
        return True
    for field_val in (q_info.get("title"), format_options_block(q_info.get("options"))):
        if isinstance(field_val, str) and "<img" in field_val.lower():
            return True
    return False


def group_questions_for_batch(items: List[Dict[str, Any]], batch_size: int = 5) -> List[Dict[str, Any]]:
    """Group consecutive questions sharing the same material into size-bounded batches."""
    size = max(1, int(batch_size or 5))
    if not items:
        return []

    def _material_key(entry: Dict[str, Any]) -> Tuple[str, str]:
        mat = str(entry.get("material") or "").strip()
        norm = re.sub(r"\s+", " ", mat)
        return norm, mat

    batches: List[Dict[str, Any]] = []
    current_key: Optional[str] = None
    current_mat = ""
    current_group: List[Dict[str, Any]] = []

    def _flush() -> None:
        if not current_group:
            return
        for start in range(0, len(current_group), size):
            batches.append(
                {
                    "material": current_mat,
                    "items": current_group[start : start + size],
                }
            )

    for entry in items:
        norm_key, raw_mat = _material_key(entry)
        if current_group and norm_key != current_key:
            _flush()
            current_group = []
        current_key = norm_key
        current_mat = raw_mat
        current_group.append(entry)
    _flush()
    return batches


def extract_retry_constraint(q_info: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    raw = q_info.get("_retry_constraint") or q_info.get("retry_constraint")
    return raw if isinstance(raw, dict) and raw else None


def format_retry_constraint_hint(constraint: Optional[Dict[str, Any]]) -> str:
    if not isinstance(constraint, dict) or not constraint:
        return ""
    lines: List[str] = []
    custom_hint = str(constraint.get("hint") or "").strip()
    if custom_hint:
        lines.append(custom_hint)
    superset_of = str(constraint.get("superset_of") or "").strip().upper()
    if superset_of and not custom_hint:
        lines.append(f"上次选择 {superset_of} 为半对（少选），答案必须严格包含 {superset_of} 且增加其他正确选项。")
    exclude = constraint.get("exclude")
    if isinstance(exclude, (list, tuple, set)) and exclude and not custom_hint:
        excluded_str = "、".join(str(x) for x in exclude if str(x).strip())
        if excluded_str:
            lines.append(f"以下答案已判错，严禁再次选择：{excluded_str}")
    return "\n".join(lines)


def _normalize_canonical_code(value: str, norm_type: str) -> str:
    val = str(value or "").strip()
    if norm_type == "multiple":
        letters = sorted({ch for ch in val.upper() if "A" <= ch <= "Z"})
        return "".join(letters)
    if norm_type == "single":
        letters = [ch for ch in val.upper() if "A" <= ch <= "Z"]
        return letters[0] if letters else val.upper()
    if norm_type == "judgement":
        low = val.lower()
        if low in ("true", "正确", "对", "t", "√", "✓", "a"):
            return "true"
        if low in ("false", "错误", "错", "f", "×", "✗", "b"):
            return "false"
        return low
    return val


def _check_retry_constraint(matched_answer: str, q_info: Dict[str, Any], norm_type: str) -> Tuple[bool, str]:
    constraint = extract_retry_constraint(q_info)
    if not constraint or norm_type not in ("single", "multiple", "judgement"):
        return True, ""
    code = _normalize_canonical_code(matched_answer, norm_type)
    exclude = constraint.get("exclude")
    if isinstance(exclude, (list, tuple, set)):
        excluded_codes = {_normalize_canonical_code(str(item), norm_type) for item in exclude if str(item).strip()}
        if code and code in excluded_codes:
            return False, f"答案 {code} 属于已判错选项，严禁再次选择，请重新选择其他有效选项。"
    superset_of = str(constraint.get("superset_of") or "").strip().upper()
    if superset_of and norm_type == "multiple":
        req_set = {ch for ch in superset_of if "A" <= ch <= "Z"}
        got_set = {ch for ch in code if "A" <= ch <= "Z"}
        if req_set and not (req_set < got_set):
            return False, f"本题上次选择 {''.join(sorted(req_set))} 为半对（少选），答案必须严格包含这些选项并补充更多正确选项。"
    return True, ""


def extract_batch_answers_from_output(raw: str) -> Tuple[Optional[List[Dict[str, str]]], str]:
    """Parse a JSON array of {id, answer} objects from LLM batch output."""
    text = strip_markdown_code_block(raw)
    if not text:
        return None, "模型返回内容为空"

    parsed: Any = None
    try:
        parsed = json.loads(text)
    except Exception:
        start_arr = text.find("[")
        end_arr = text.rfind("]")
        start_obj = text.find("{")
        end_obj = text.rfind("}")
        candidates: List[str] = []
        if 0 <= start_arr < end_arr:
            candidates.append(text[start_arr : end_arr + 1])
        if 0 <= start_obj < end_obj:
            candidates.append(text[start_obj : end_obj + 1])
        for cand in candidates:
            try:
                parsed = json.loads(cand)
                break
            except Exception:
                continue

    if isinstance(parsed, dict):
        for key in ("answers", "results", "data", "items"):
            if isinstance(parsed.get(key), list):
                parsed = parsed[key]
                break

    if not isinstance(parsed, list):
        return None, '返回内容不是合法 JSON 数组，请仅输出 [{"id":"...","answer":"..."}]'

    out: List[Dict[str, str]] = []
    for item in parsed:
        if not isinstance(item, dict):
            return None, "返回数组元素必须为包含 id 与 answer 的 JSON 对象"
        raw_id = item.get("id")
        if raw_id is None:
            raw_id = item.get("index")
        if raw_id is None or not str(raw_id).strip():
            return None, "返回数组存在缺少 id 的元素"
        ans = item.get("answer")
        if ans is None:
            ans = item.get("content")
        if isinstance(ans, list):
            ans_str = "###".join(str(x).strip() for x in ans if str(x).strip())
        elif ans is not None:
            ans_str = str(ans).strip()
        else:
            ans_str = ""
        out.append({"id": str(raw_id).strip(), "answer": ans_str})
    return out, ""


def strip_markdown_code_block(text: str) -> str:
    cleaned = str(text or "").strip()
    cleaned = re.sub(r"^```[\w-]*\s*\n?", "", cleaned)
    cleaned = re.sub(r"\n?```\s*$", "", cleaned)
    return cleaned.strip()


def extract_answer_from_output(raw: str) -> str:
    text = strip_markdown_code_block(raw)
    if not text:
        return ""
    # Try JSON object extraction (prefer last JSON block in case model echoed reasoning)
    for match in reversed(list(re.finditer(r"\{[^{}]*\"answer\"[^{}]*\}", text, flags=re.S))):
        try:
            parsed = json.loads(match.group(0))
            ans = parsed.get("answer")
            if isinstance(ans, list):
                joined = "###".join(str(x).strip() for x in ans if str(x).strip())
                if joined:
                    return joined
            elif ans is not None and str(ans).strip():
                return str(ans).strip()
        except Exception:
            continue
    start = text.find("{")
    end = text.rfind("}")
    if 0 <= start < end:
        try:
            parsed = json.loads(text[start : end + 1])
            ans = parsed.get("answer")
            if isinstance(ans, list):
                joined = "###".join(str(x).strip() for x in ans if str(x).strip())
                if joined:
                    return joined
            elif ans is not None and str(ans).strip():
                return str(ans).strip()
        except Exception:
            pass
    # Fallback: clean plain text
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1] if lines else text


def normalize_question_type(raw_type: Any) -> str:
    val = str(raw_type or "").strip().lower()
    if val in ("single", "单选题", "单选", "0"):
        return "single"
    if val in ("multiple", "多选题", "多选", "1"):
        return "multiple"
    if val in ("judgement", "judgment", "判断题", "判断", "3"):
        return "judgement"
    if val in ("completion", "填空题", "填空", "2"):
        return "completion"
    if val in ("short", "shortanswer", "简答题", "简答", "论述题", "论述", "计算题", "计算", "4"):
        return "short"
    if val in ("translation", "翻译题", "翻译"):
        return "translation"
    if val in ("matching", "连线题", "连线", "11"):
        return "matching"
    return val or "single"


def format_options_block(options: Any) -> str:
    if not options:
        return ""
    if isinstance(options, list):
        lines = [str(item).strip() for item in options if str(item).strip()]
    else:
        lines = [ln.strip() for ln in str(options).splitlines() if ln.strip()]
    return "\n".join(lines)


def build_question_prompt(
    title: str,
    options_text: str,
    qtype: str,
    *,
    has_images: bool = False,
    material: str = "",
    constraint_hint: str = "",
) -> str:
    label = _TYPE_LABELS.get(qtype, "通用题")
    parts = [f"【题目类型：{label}】"]
    if material.strip():
        parts.extend(["【阅读材料】", material.strip()])
    parts.extend(["【题目】", title.strip()])
    if options_text.strip():
        parts.extend(["【选项】", options_text.strip()])
    if constraint_hint.strip():
        parts.extend(["【重做约束】", constraint_hint.strip()])
    if has_images:
        parts.append("（注意：本题包含图片，请仔细识别附带图片中的公式、图表或文字后再作答。）")
    parts.append('\n请作答，并在最后输出答案 JSON：{"answer":"..."}')
    return "\n".join(parts)


def build_answer_messages(
    title: str,
    options_text: str,
    qtype: str,
    *,
    search_context: str = "",
    images: Optional[List[str]] = None,
    material: str = "",
    constraint_hint: str = "",
) -> List[Dict[str, Any]]:
    shots = _FEW_SHOTS.get(qtype) or [_FEW_SHOTS["single"][0], _FEW_SHOTS["judgement"][0]]
    messages: List[Dict[str, Any]] = [{"role": "system", "content": _SYSTEM_RULES}]
    for user_ex, asst_ex in shots:
        messages.append({"role": "user", "content": user_ex})
        messages.append({"role": "assistant", "content": asst_ex})
    prompt = build_question_prompt(
        title,
        options_text,
        qtype,
        has_images=bool(images),
        material=material,
        constraint_hint=constraint_hint,
    )
    if search_context:
        prompt = f"{search_context}\n\n{prompt}"
    user_msg: Dict[str, Any] = {"role": "user", "content": prompt}
    if images:
        user_msg["images"] = images
    messages.append(user_msg)
    return messages


_DEFAULT_TRUE_LIST = ("正确", "对", "T", "True", "true", "√", "✓")
_DEFAULT_FALSE_LIST = ("错误", "错", "F", "False", "false", "×", "✗")
MAX_CORRECTION_RETRIES = 2


def _extract_expected_blanks(q_info: Dict[str, Any]) -> Optional[int]:
    raw_count = q_info.get("blankCount")
    if isinstance(raw_count, int) and raw_count > 0:
        return raw_count
    blank_fields = q_info.get("blankFields")
    if isinstance(blank_fields, list) and blank_fields:
        return len(blank_fields)
    answer_field = q_info.get("answerField")
    if isinstance(answer_field, dict) and answer_field:
        prefix = "answer" + str(q_info.get("id", "")) + "_"
        keys = [k for k in answer_field if isinstance(k, str) and k.startswith(prefix) and k[len(prefix):].isdigit()]
        if keys:
            return len(keys)
    return None


def validate_question_answer(
    answer: str,
    q_info: Dict[str, Any],
    *,
    qtype: Optional[str] = None,
    true_list: Tuple[str, ...] = _DEFAULT_TRUE_LIST,
    false_list: Tuple[str, ...] = _DEFAULT_FALSE_LIST,
) -> Tuple[bool, str]:
    """Validate an AI-produced answer against question type, options, and blank count."""
    cleaned = str(answer or "").strip()
    if not cleaned:
        return False, '回答为空，请仅输出一行有效 JSON：{"answer":"答案正文"}'

    norm_type = qtype or normalize_question_type(q_info.get("type") or q_info.get("questionType"))
    options_text = format_options_block(q_info.get("options"))

    if norm_type in ("single", "multiple"):
        parsed_opts = parse_options(options_text)
        if parsed_opts:
            matched = match_answer(cleaned, {"type": norm_type, "options": options_text}, true_list, false_list)
            if matched.answer is not None:
                return _check_retry_constraint(matched.answer, q_info, norm_type)
            labels = "/".join(label for label, _ in parsed_opts)
            if norm_type == "single":
                return (
                    False,
                    f"回答无法匹配给定选项 {labels}，请仅输出唯一正确选项的正文（不要带 A./B. 前缀）。",
                )
            return (
                False,
                f"回答无法匹配给定选项 {labels}，请只输出正确选项正文并用 ### 连接。",
            )
        return True, ""

    if norm_type == "judgement":
        matched = match_answer(cleaned, {"type": "judgement"}, true_list, false_list)
        if matched.answer is not None:
            return _check_retry_constraint(matched.answer, q_info, norm_type)
        return False, "判断题答案只能是「正确」或「错误」，请重新输出。"

    if norm_type == "matching":
        matched = match_answer(
            cleaned,
            {
                "id": q_info.get("id", ""),
                "type": "matching",
                "options": options_text,
                **({"matchingMeta": q_info["matchingMeta"]} if isinstance(q_info.get("matchingMeta"), dict) else {}),
            },
            true_list,
            false_list,
        )
        if matched.answer is not None:
            return True, ""
        return False, "连线题答案格式无效或未完整匹配第1组全部条目，请按「1:B;2:A」格式输出所有配对。"

    if norm_type == "completion":
        expected = _extract_expected_blanks(q_info)
        if expected is not None:
            if isinstance(q_info.get("answerField"), dict) and q_info.get("answerField"):
                matched = match_answer(
                    cleaned,
                    {
                        "id": q_info.get("id", ""),
                        "type": "completion",
                        "answerField": q_info["answerField"],
                        **({"blankFields": q_info["blankFields"]} if isinstance(q_info.get("blankFields"), list) else {}),
                    },
                    true_list,
                    false_list,
                )
                if matched.answer is not None:
                    return True, ""
            parts = split_answers(cleaned, "completion", expected)
            if len(parts) != expected:
                if expected > 1:
                    return (
                        False,
                        f"本题共 {expected} 个空，请用 ### 分隔返回 {expected} 个非空答案。",
                    )
                return False, "本题共 1 个空，请返回 1 个非空答案。"
        else:
            parts = split_answers(cleaned, "completion")
            if not parts:
                return False, "填空题答案不能为空，请返回非空答案。"
        return True, ""

    return True, ""


def _run_validator(
    validator: Callable[..., Any],
    answer: str,
    q_info: Dict[str, Any],
) -> Tuple[bool, str]:
    try:
        res = validator(answer, q_info)
    except TypeError:
        res = validator(answer)
    if isinstance(res, tuple):
        ok = bool(res[0])
        reason = str(res[1] or "").strip() if len(res) > 1 else ""
        return ok, reason
    if isinstance(res, bool):
        return res, "" if res else "答案未通过校验，请重新核对后输出。"
    return bool(res), ""


def _call_model_with_correction(
    platform: Dict[str, Any],
    model: Dict[str, Any],
    messages: List[Dict[str, Any]],
    *,
    q_info: Dict[str, Any],
    validator: Callable[..., Any],
    timeout: int,
    retry_count: int,
    max_correction_retries: int = MAX_CORRECTION_RETRIES,
) -> Tuple[ModelCallResult, str, bool, str, int]:
    """Invoke a model and append up to `max_correction_retries` feedback turns on validation failure.

    Hard errors (HTTP 401/403/quota/network failures raised by `call_model`) propagate immediately
    without triggering format-correction retries.
    """
    conv = list(messages)
    max_corr = max(0, int(max_correction_retries))
    last_res: Optional[ModelCallResult] = None
    last_reason = ""

    for corr_attempt in range(max_corr + 1):
        res = call_model(
            platform,
            model,
            conv,
            timeout=timeout,
            retry_count=retry_count,
        )
        last_res = res
        ans = extract_answer_from_output(res.content)
        ok, reason = _run_validator(validator, ans, q_info)
        if ok:
            return res, ans, True, "", corr_attempt

        last_reason = reason or "答案格式或选项匹配无效"
        if corr_attempt < max_corr:
            logger.debug(
                "AI 答题结果未通过校验，触发第 {}/{} 次纠偏重试 ({}): {}",
                corr_attempt + 1,
                max_corr,
                res.model_name,
                last_reason,
            )
            conv.append({"role": "assistant", "content": res.content or ""})
            conv.append(
                {
                    "role": "user",
                    "content": (
                        f"上次回答未通过校验：{last_reason}\n"
                        '请修正后仅输出一行有效 JSON：{"answer":"..."}'
                    ),
                }
            )

    assert last_res is not None
    return last_res, "", False, f"答案校验失败: {last_reason}", max_corr


def get_most_frequent_answer(answers: List[str]) -> str:
    stats: Dict[str, Tuple[int, int, str]] = {}
    for idx, ans in enumerate(answers):
        orig = str(ans or "").strip()
        key = re.sub(r"\s+", " ", orig).lower()
        if not key:
            continue
        if key in stats:
            cnt, first_idx, sample = stats[key]
            stats[key] = (cnt + 1, first_idx, sample)
        else:
            stats[key] = (1, idx, orig)
    if not stats:
        return ""
    best = max(stats.values(), key=lambda item: (item[0], -item[1]))
    return best[2]


def _collect_question_images(q_info: Dict[str, Any]) -> List[str]:
    """Collect validated data-URL images from caller-provided images or Chaoxing img tags."""
    images: List[str] = []
    raw_images = q_info.get("images")
    if isinstance(raw_images, list) and raw_images:
        try:
            images.extend(validate_images([x for x in raw_images if isinstance(x, str) and x.startswith("data:image/")]))
        except ValueError as exc:
            logger.debug("AI 忽略无效图片列表: {}", exc)

    # Also check Chaoxing _image_context urls or <img> tags in title/options
    urls: List[str] = []
    ctx = q_info.get("_image_context")
    if isinstance(ctx, dict) and isinstance(ctx.get("urls"), list):
        urls.extend(str(u) for u in ctx["urls"] if isinstance(u, str))
    if not urls:
        for field_val in (q_info.get("title"), format_options_block(q_info.get("options"))):
            if isinstance(field_val, str) and "<img" in field_val.lower():
                urls.extend(_IMG_SRC_RE.findall(field_val))

    seen = set()
    for url in urls:
        u = url.strip()
        if not u or u in seen or len(images) >= 6:
            continue
        seen.add(u)
        try:
            raw_bytes = download_image(u)
            images.append(png_data_url(raw_bytes))
        except Exception as exc:
            logger.debug("AI 下载题目图片跳过 ({}): {}", redact(u), exc)
    return images


def _build_same_question_prompt(title: str, options_text: str, candidates: List[Dict[str, Any]]) -> str:
    cand_lines = []
    for idx, c in enumerate(candidates, start=1):
        opt = f"\n选项：{c['options']}" if c.get("options") else ""
        cand_lines.append(f"候选{idx}（id={c['id']}）：\n题干：{c['question']}{opt}")
    opt_block = f"\n【新题选项】\n{options_text}\n" if options_text else ""
    return "\n".join(
        [
            "你是题目判重助手。请判断「新题目」是否与下列候选中的某一道是同一道题（允许措辞略有差异，但题意与考点必须一致）。",
            "题型、否定词、关键数字、条件、公式、选项含义或已标明的填空位置不同，判为不同题。选项顺序变化可以忽略，但选项内容必须一致。",
            "只输出一个 JSON 对象，不要代码块，不要其他文字。",
            '若是同一题：{"same":true,"matched_id":<候选id>}',
            '若都不是：{"same":false}',
            "",
            "【新题目】",
            title,
            opt_block,
            "【候选题目】",
            "\n\n".join(cand_lines),
        ]
    )


def _parse_same_question_result(raw: str) -> Tuple[bool, Optional[int]]:
    text = strip_markdown_code_block(raw)
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end < start:
        return False, None
    try:
        parsed = json.loads(text[start : end + 1])
        if parsed.get("same") is True and parsed.get("matched_id") is not None:
            return True, int(parsed["matched_id"])
    except Exception:
        pass
    return False, None


class AIEngine:
    def __init__(self, db: AIDB, config_store: AIConfigStore) -> None:
        self.db = db
        self.config_store = config_store

    def lookup_local(
        self,
        q_info: Dict[str, Any],
        *,
        cfg: Optional[Dict[str, Any]] = None,
        allow_same_check: bool = True,
    ) -> Tuple[Optional[Dict[str, Any]], str]:
        """Lookup local SQLite DB (exact match first, then optional AI same-question check)."""
        title = normalize_question_text(str(q_info.get("title") or q_info.get("question") or ""))
        options_text = format_options_block(q_info.get("options"))
        qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))
        if not title:
            return None, "miss"

        exact = self.db.find_exact_local_match(title, options_text, qtype)
        if exact:
            return exact, "hit"

        config = cfg if cfg is not None else self.config_store.load()
        if not allow_same_check or not config["engine"].get("enableSameQuestionCheck", True):
            return None, "miss"

        candidates = self.db.find_similar_candidates(title, options_text, qtype, limit=5, min_ratio=0.58)
        if not candidates:
            return None, "miss"

        text_models = self.config_store.resolve_text_models(config)
        if not text_models:
            return None, "miss"

        platform, model = text_models[0]
        prompt = _build_same_question_prompt(title, options_text, candidates)
        try:
            res = call_model(
                platform,
                model,
                [{"role": "user", "content": prompt}],
                timeout=min(30, int(config["engine"].get("modelTimeout", 45))),
                retry_count=0,
                max_tokens=256,
            )
            same, matched_id = _parse_same_question_result(res.content)
            if same and matched_id is not None:
                for cand in candidates:
                    if int(cand["id"]) == matched_id:
                        return cand, "same_hit"
        except Exception as exc:
            logger.debug("AI 同题判重跳过: {}", redact(exc))
        return None, "miss"

    def answer_question(
        self,
        q_info: Dict[str, Any],
        *,
        allow_local: bool = True,
        allow_ai: bool = True,
        record_log: bool = True,
        request_path: str = "/query",
        request_method: str = "POST",
        validator: Optional[Callable[..., Any]] = None,
        max_correction_retries: int = MAX_CORRECTION_RETRIES,
        auto_save: Optional[bool] = None,
    ) -> Dict[str, Any]:
        started = time.monotonic()
        request_id = uuid.uuid4().hex[:12]
        cfg = self.config_store.load()
        engine_cfg = cfg["engine"]
        should_auto_save = bool(engine_cfg.get("autoSaveToBank", True)) if auto_save is None else bool(auto_save)
        title_raw = str(q_info.get("title") or q_info.get("question") or "").strip()
        title = normalize_question_text(title_raw)
        options_text = format_options_block(q_info.get("options"))
        qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))
        material_text = extract_question_material(q_info)
        constraint_hint = format_retry_constraint_hint(extract_retry_constraint(q_info))
        answer_validator = validator or (lambda ans, qi: validate_question_answer(ans, qi, qtype=qtype))

        req_snapshot = {
            "title": title,
            "options": options_text,
            "type": qtype,
        }

        if not title:
            return {
                "ok": False,
                "requestId": request_id,
                "answer": "",
                "source": "error",
                "error": "题目内容为空",
                "durationMs": 0,
            }

        # 1. Local SQLite lookup (exact + optional AI same-question check)
        local_status = "miss"
        if allow_local:
            matched, local_status = self.lookup_local(
                {"title": title, "options": options_text, "type": qtype},
                cfg=cfg,
                allow_same_check=allow_ai,
            )
            if matched and matched.get("answer"):
                elapsed = int((time.monotonic() - started) * 1000)
                result = {
                    "ok": True,
                    "requestId": request_id,
                    "answer": matched["answer"],
                    "source": "local_same" if local_status == "same_hit" else "local",
                    "localSearch": local_status,
                    "matchedQuestionId": matched["id"],
                    "modelName": matched.get("modelName") or "本地题库",
                    "reasoning": "",
                    "modelResponses": [],
                    "searchTraces": [],
                    "durationMs": elapsed,
                }
                if record_log:
                    self.db.record_request_log(
                        request_id=request_id,
                        method=request_method,
                        path=request_path,
                        status=200,
                        response_time_ms=elapsed,
                        request_body=req_snapshot,
                        response_body={"answer": result["answer"], "source": result["source"]},
                        local_search=local_status,
                        model_name=result["modelName"],
                    )
                return result

        if not allow_ai:
            elapsed = int((time.monotonic() - started) * 1000)
            return {
                "ok": False,
                "requestId": request_id,
                "answer": "",
                "source": "miss",
                "localSearch": local_status,
                "error": "本地题库未命中",
                "durationMs": elapsed,
            }

        # 2. Collect question images if present
        images: List[str] = []
        if engine_cfg.get("enableVisionForImages", True):
            images = _collect_question_images(q_info)

        # 3. Optional web search enhancement
        search_traces: List[Dict[str, Any]] = []
        search_context = ""
        if cfg["search"].get("enabled"):
            search_query = f"{title} {options_text[:160]}".strip()
            trace = perform_web_search(search_query, cfg["search"])
            search_traces.append(trace)
            if trace.get("status") == "success":
                search_context = trace.get("context") or ""

        timeout = int(engine_cfg.get("modelTimeout", 45))
        retry_count = int(engine_cfg.get("modelRetryCount", 2))

        # 4. Vision direct answering if images exist and a vision model is available
        if images:
            vision_pair = self.config_store.resolve_vision_model(cfg)
            if vision_pair:
                v_plat, v_model = vision_pair
                messages = build_answer_messages(
                    title,
                    options_text,
                    qtype,
                    search_context=search_context,
                    images=images,
                    material=material_text,
                    constraint_hint=constraint_hint,
                )
                try:
                    vres, answer, valid_ok, valid_err, corr_retries = _call_model_with_correction(
                        v_plat,
                        v_model,
                        messages,
                        q_info=q_info,
                        validator=answer_validator,
                        timeout=timeout,
                        retry_count=retry_count,
                        max_correction_retries=max_correction_retries,
                    )
                    if valid_ok and answer:
                        elapsed = int((time.monotonic() - started) * 1000)
                        if should_auto_save:
                            self.db.upsert_cached_answer(
                                question=title,
                                options=options_text,
                                question_type=qtype,
                                answer=answer,
                                model_name=vres.model_name,
                                folder_id=int(engine_cfg.get("defaultFolderId", 0)),
                                is_ai=True,
                            )
                        model_resp = [
                            {
                                "modelId": vres.model_id,
                                "modelName": f"{vres.model_name} (视觉)",
                                "platformName": vres.platform_name,
                                "raw": vres.content,
                                "answer": answer,
                                "reasoning": vres.reasoning,
                                "durationMs": vres.duration_ms,
                                "success": True,
                                "correctionRetries": corr_retries,
                            }
                        ]
                        result = {
                            "ok": True,
                            "requestId": request_id,
                            "answer": answer,
                            "source": "ai_vision",
                            "localSearch": local_status,
                            "modelName": f"{vres.model_name} (视觉)",
                            "reasoning": vres.reasoning,
                            "modelResponses": model_resp,
                            "searchTraces": search_traces,
                            "durationMs": elapsed,
                        }
                        if record_log:
                            self.db.record_request_log(
                                request_id=request_id,
                                method=request_method,
                                path=request_path,
                                status=200,
                                response_time_ms=elapsed,
                                request_body=req_snapshot,
                                response_body={"answer": answer, "source": "ai_vision", "models": model_resp},
                                local_search=local_status,
                                model_name=result["modelName"],
                                reasoning=vres.reasoning,
                                search_traces=search_traces,
                            )
                        return result
                    logger.warning("AI 视觉模型回答未通过校验，回退文本模型: {}", valid_err)
                except Exception as exc:
                    logger.warning("AI 视觉模型直答失败，回退文本模型: {}", redact(exc))

        # 5. Concurrent base text models
        base_models = self.config_store.resolve_text_models(cfg)
        if not base_models:
            elapsed = int((time.monotonic() - started) * 1000)
            err = "未选择任何答题模型，请先在 AI 模型设置中配置 API Key 并勾选模型"
            if record_log:
                self.db.record_request_log(
                    request_id=request_id,
                    method=request_method,
                    path=request_path,
                    status=400,
                    response_time_ms=elapsed,
                    request_body=req_snapshot,
                    response_body={"error": err},
                    stage="error",
                    local_search=local_status,
                    search_traces=search_traces,
                )
            return {
                "ok": False,
                "requestId": request_id,
                "answer": "",
                "source": "error",
                "localSearch": local_status,
                "error": err,
                "modelResponses": [],
                "searchTraces": search_traces,
                "durationMs": elapsed,
            }

        base_messages = build_answer_messages(
            title,
            options_text,
            qtype,
            search_context=search_context,
            material=material_text,
            constraint_hint=constraint_hint,
        )
        per_model_retry = retry_count if len(base_models) == 1 else min(1, retry_count)

        def _invoke_one(pair: Tuple[Dict[str, Any], Dict[str, Any]]) -> Dict[str, Any]:
            plat, mod = pair
            try:
                res, ans, valid_ok, valid_err, corr_retries = _call_model_with_correction(
                    plat,
                    mod,
                    base_messages,
                    q_info=q_info,
                    validator=answer_validator,
                    timeout=timeout,
                    retry_count=per_model_retry,
                    max_correction_retries=max_correction_retries,
                )
                return {
                    "modelId": res.model_id,
                    "modelName": res.model_name,
                    "platformName": res.platform_name,
                    "raw": res.content,
                    "answer": ans if valid_ok else "",
                    "reasoning": res.reasoning,
                    "durationMs": res.duration_ms,
                    "success": bool(valid_ok and ans),
                    "error": "" if (valid_ok and ans) else (valid_err or "模型返回空答案"),
                    "correctionRetries": corr_retries,
                }
            except Exception as exc:
                return {
                    "modelId": mod["id"],
                    "modelName": mod["displayName"],
                    "platformName": plat["displayName"],
                    "raw": "",
                    "answer": "",
                    "reasoning": "",
                    "durationMs": 0,
                    "success": False,
                    "error": redact(exc),
                }

        model_responses: List[Dict[str, Any]] = []
        if len(base_models) == 1:
            model_responses.append(_invoke_one(base_models[0]))
        else:
            with ThreadPoolExecutor(max_workers=min(5, len(base_models))) as pool:
                futures = [pool.submit(_invoke_one, pair) for pair in base_models]
                for fut in as_completed(futures):
                    model_responses.append(fut.result())

        successful = [m for m in model_responses if m["success"] and m["answer"]]
        if not successful:
            elapsed = int((time.monotonic() - started) * 1000)
            err = "; ".join(f"{m['modelName']}: {m['error']}" for m in model_responses) or "模型均未返回有效答案"
            if record_log:
                self.db.record_request_log(
                    request_id=request_id,
                    method=request_method,
                    path=request_path,
                    status=502,
                    response_time_ms=elapsed,
                    request_body=req_snapshot,
                    response_body={"error": err, "models": model_responses},
                    stage="error",
                    local_search=local_status,
                    search_traces=search_traces,
                )
            return {
                "ok": False,
                "requestId": request_id,
                "answer": "",
                "source": "error",
                "localSearch": local_status,
                "error": err,
                "modelResponses": model_responses,
                "searchTraces": search_traces,
                "durationMs": elapsed,
            }

        # 6. Summary / review tier model synthesis (if configured)
        summary_models = self.config_store.resolve_summary_models(cfg)
        final_answer = ""
        final_model_name = ""
        final_reasoning = ""

        if summary_models:
            s_plat, s_model = summary_models[0]
            combined = "\n\n".join(f"[{m['modelName']}]\n{m['answer']}" for m in successful)
            summary_prompt = (
                "你是一个严谨的答题总结复核专家。下面是原始题目以及多个基础 AI 模型的回答。\n"
                "请仔细核对题意、选项与逻辑，综合得出最准确的一条最终答案。\n"
                '只输出一行 JSON：{"answer":"最终答案正文"}。\n'
                "选择题 answer 必须是选项正文（不要带 A./B. 前缀），多选或填空多空用 ### 连接，判断题只能是 正确 或 错误。\n\n"
                f"{build_question_prompt(title, options_text, qtype)}\n"
                + (f"\n{search_context}\n" if search_context else "")
                + f"\n基础模型回答：\n{combined}\n\n请输出最终复核答案 JSON："
            )
            try:
                sres, s_ans, s_ok, s_err, s_corr = _call_model_with_correction(
                    s_plat,
                    s_model,
                    [{"role": "system", "content": _SYSTEM_RULES}, {"role": "user", "content": summary_prompt}],
                    q_info=q_info,
                    validator=answer_validator,
                    timeout=timeout,
                    retry_count=1,
                    max_correction_retries=max_correction_retries,
                )
                model_responses.append(
                    {
                        "modelId": f"summary:{sres.model_id}",
                        "modelName": f"总结复核: {sres.model_name}",
                        "platformName": sres.platform_name,
                        "raw": sres.content,
                        "answer": s_ans if s_ok else "",
                        "reasoning": sres.reasoning,
                        "durationMs": sres.duration_ms,
                        "success": bool(s_ok and s_ans),
                        "isSummary": True,
                        "error": "" if (s_ok and s_ans) else s_err,
                        "correctionRetries": s_corr,
                    }
                )
                if s_ok and s_ans:
                    final_answer = s_ans
                    final_model_name = f"{sres.model_name} (总结复核)"
                    final_reasoning = sres.reasoning
            except Exception as exc:
                logger.warning("AI 总结复核模型失败，回退基础模型多数投票: {}", redact(exc))
                model_responses.append(
                    {
                        "modelId": f"summary:{s_model['id']}",
                        "modelName": f"总结复核: {s_model['displayName']}",
                        "platformName": s_plat["displayName"],
                        "raw": "",
                        "answer": "",
                        "reasoning": "",
                        "durationMs": 0,
                        "success": False,
                        "isSummary": True,
                        "error": redact(exc),
                    }
                )

        if not final_answer:
            if len(successful) == 1:
                final_answer = successful[0]["answer"]
                final_model_name = successful[0]["modelName"]
                final_reasoning = successful[0]["reasoning"]
            else:
                final_answer = get_most_frequent_answer([m["answer"] for m in successful])
                final_model_name = " / ".join(m["modelName"] for m in successful)
                final_reasoning = "\n\n".join(
                    f"[{m['modelName']}]\n{m['reasoning']}" for m in successful if m.get("reasoning")
                )

        # 7. Auto-save answer into local SQLite question bank
        if final_answer and should_auto_save:
            try:
                self.db.upsert_cached_answer(
                    question=title,
                    options=options_text,
                    question_type=qtype,
                    answer=final_answer,
                    model_name=final_model_name,
                    folder_id=int(engine_cfg.get("defaultFolderId", 0)),
                    is_ai=True,
                )
            except Exception as exc:
                logger.warning("AI 自动写入本地题库失败: {}", exc)

        elapsed = int((time.monotonic() - started) * 1000)
        result = {
            "ok": True,
            "requestId": request_id,
            "answer": final_answer,
            "source": "ai",
            "localSearch": local_status,
            "modelName": final_model_name,
            "reasoning": final_reasoning,
            "modelResponses": model_responses,
            "searchTraces": search_traces,
            "durationMs": elapsed,
        }
        if record_log:
            self.db.record_request_log(
                request_id=request_id,
                method=request_method,
                path=request_path,
                status=200,
                response_time_ms=elapsed,
                request_body=req_snapshot,
                response_body={"answer": final_answer, "source": "ai", "models": model_responses},
                local_search=local_status,
                model_name=final_model_name,
                reasoning=final_reasoning,
                search_traces=search_traces,
            )
        return result

    def _solve_text_batch(
        self,
        batch: Dict[str, Any],
        platform: Dict[str, Any],
        model: Dict[str, Any],
        *,
        timeout: int,
        retry_count: int,
        max_batch_retries: int,
        cancel_check: Optional[Callable[[], bool]] = None,
    ) -> Tuple[Optional[Dict[str, str]], Optional[ModelCallResult], str]:
        """Call the model once for a pure-text batch, retrying up to `max_batch_retries` on validation errors."""
        items = batch["items"]
        material = batch.get("material") or ""
        system_prompt = build_batch_system_prompt([item["qtype"] for item in items])

        # Build deterministic unique ids within this batch
        used_ids = set()
        batch_id_map: Dict[str, Dict[str, Any]] = {}
        payload_questions: List[Dict[str, Any]] = []
        expected_ids: List[str] = []

        for idx, item in enumerate(items):
            raw_id = str(item["q_info"].get("id") or "").strip()
            bid = raw_id if (raw_id and raw_id not in used_ids) else f"q{idx + 1}"
            used_ids.add(bid)
            expected_ids.append(bid)
            batch_id_map[bid] = item

            q_entry: Dict[str, Any] = {
                "id": bid,
                "type": _TYPE_LABELS.get(item["qtype"], "通用题"),
                "title": item["title"],
            }
            if item["options_text"]:
                q_entry["options"] = item["options_text"].splitlines()
            if item["qtype"] == "completion":
                blanks = _extract_expected_blanks(item["q_info"])
                if blanks:
                    q_entry["blank_count"] = blanks
            constraint_hint = format_retry_constraint_hint(extract_retry_constraint(item["q_info"]))
            if constraint_hint:
                q_entry["constraint"] = constraint_hint
            payload_questions.append(q_entry)

        user_payload: Dict[str, Any] = {}
        if material:
            user_payload["material"] = material
        user_payload["questions"] = payload_questions

        conv: List[Dict[str, Any]] = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
        ]

        max_retries = max(0, int(max_batch_retries))
        last_reason = ""
        last_res: Optional[ModelCallResult] = None

        for attempt in range(max_retries + 1):
            if callable(cancel_check) and cancel_check():
                return None, last_res, "任务已取消"
            try:
                res = call_model(
                    platform,
                    model,
                    conv,
                    timeout=timeout,
                    retry_count=retry_count,
                )
            except ModelCallError as exc:
                return None, last_res, redact(exc)
            except Exception as exc:
                return None, last_res, redact(exc)

            last_res = res
            parsed_items, parse_err = extract_batch_answers_from_output(res.content)
            errors: List[str] = []
            answers_by_id: Dict[str, str] = {}

            if parse_err or parsed_items is None:
                errors.append(parse_err or "返回内容解析失败")
            else:
                seen = set()
                for row in parsed_items:
                    rid = row["id"]
                    if rid not in batch_id_map:
                        errors.append(f"包含未知题号 id={rid}")
                        continue
                    if rid in seen:
                        errors.append(f"题号 id={rid} 重复返回")
                        continue
                    seen.add(rid)
                    item = batch_id_map[rid]
                    ok, reason = validate_question_answer(
                        row["answer"], item["q_info"], qtype=item["qtype"]
                    )
                    if not ok:
                        errors.append(f"题号 {rid} 校验失败：{reason}")
                    else:
                        answers_by_id[rid] = row["answer"]

                missing = [eid for eid in expected_ids if eid not in seen]
                if missing:
                    errors.append(f"缺少题号：{', '.join(missing)}")

            if not errors and len(answers_by_id) == len(expected_ids):
                # Map batch id back to original item index key
                resolved = {str(batch_id_map[bid]["index"]): answers_by_id[bid] for bid in expected_ids}
                return resolved, res, ""

            last_reason = "；".join(errors)
            if attempt < max_retries:
                logger.debug(
                    "AI 批量答题批次未通过校验，触发第 {}/{} 次重试 ({}): {}",
                    attempt + 1,
                    max_retries,
                    res.model_name,
                    last_reason,
                )
                conv.append({"role": "assistant", "content": res.content or ""})
                conv.append(
                    {
                        "role": "user",
                        "content": (
                            f"上次批量回答未通过校验：{last_reason}\n"
                            '请修正并重新输出完整的 JSON 数组：[{"id":"...","answer":"..."}]，必须覆盖本批全部题号。'
                        ),
                    }
                )

        return None, last_res, f"批量答案校验失败: {last_reason}"

    def answer_questions_batch(
        self,
        questions: List[Dict[str, Any]],
        *,
        batch_size: Optional[int] = None,
        allow_local: bool = True,
        allow_ai: bool = True,
        record_log: bool = True,
        request_path: str = "/chaoxing/study/batch",
        request_method: str = "INTERNAL",
        cancel_check: Optional[Callable[[], bool]] = None,
        auto_save: Optional[bool] = None,
        max_batch_retries: int = MAX_CORRECTION_RETRIES,
    ) -> List[Dict[str, Any]]:
        """Answer a list of questions with material-aware batching and automatic single-question fallback."""
        if not questions:
            return []

        cfg = self.config_store.load()
        engine_cfg = cfg["engine"]
        should_auto_save = bool(engine_cfg.get("autoSaveToBank", True)) if auto_save is None else bool(auto_save)
        resolved_batch_size = max(
            1,
            min(20, int(batch_size if batch_size is not None else engine_cfg.get("batchSize", 5))),
        )
        timeout = int(engine_cfg.get("modelTimeout", 45))
        retry_count = int(engine_cfg.get("modelRetryCount", 2))
        enable_vision = bool(engine_cfg.get("enableVisionForImages", True))

        results: List[Optional[Dict[str, Any]]] = [None] * len(questions)
        pending_image: List[Dict[str, Any]] = []
        pending_text: List[Dict[str, Any]] = []

        def _cancelled() -> bool:
            return bool(callable(cancel_check) and cancel_check())

        # 1. Local SQLite lookup and partition image vs pure-text questions
        for idx, q_info in enumerate(questions):
            if _cancelled():
                results[idx] = {
                    "ok": False,
                    "id": str(q_info.get("id") or ""),
                    "answer": "",
                    "source": "cancelled",
                    "error": "任务已取消",
                    "durationMs": 0,
                }
                continue

            title = normalize_question_text(str(q_info.get("title") or q_info.get("question") or "").strip())
            options_text = format_options_block(q_info.get("options"))
            qtype = normalize_question_type(q_info.get("type") or q_info.get("questionType"))

            if not title:
                results[idx] = {
                    "ok": False,
                    "id": str(q_info.get("id") or ""),
                    "answer": "",
                    "source": "error",
                    "error": "题目内容为空",
                    "durationMs": 0,
                }
                continue

            if allow_local:
                started = time.monotonic()
                matched, local_status = self.lookup_local(
                    {"title": title, "options": options_text, "type": qtype},
                    cfg=cfg,
                    allow_same_check=allow_ai,
                )
                if matched and matched.get("answer"):
                    elapsed = int((time.monotonic() - started) * 1000)
                    results[idx] = {
                        "ok": True,
                        "id": str(q_info.get("id") or ""),
                        "requestId": uuid.uuid4().hex[:12],
                        "answer": matched["answer"],
                        "source": "local_same" if local_status == "same_hit" else "local",
                        "localSearch": local_status,
                        "matchedQuestionId": matched["id"],
                        "modelName": matched.get("modelName") or "本地题库",
                        "durationMs": elapsed,
                    }
                    continue

            if not allow_ai:
                results[idx] = {
                    "ok": False,
                    "id": str(q_info.get("id") or ""),
                    "answer": "",
                    "source": "miss",
                    "localSearch": "miss",
                    "error": "本地题库未命中",
                    "durationMs": 0,
                }
                continue

            entry = {
                "index": idx,
                "q_info": q_info,
                "title": title,
                "options_text": options_text,
                "qtype": qtype,
                "material": extract_question_material(q_info),
            }
            if enable_vision and _question_has_images(q_info):
                pending_image.append(entry)
            else:
                pending_text.append(entry)

        # 2. Image questions stay on single-question vision pipeline
        for entry in pending_image:
            if _cancelled():
                results[entry["index"]] = {
                    "ok": False,
                    "id": str(entry["q_info"].get("id") or ""),
                    "answer": "",
                    "source": "cancelled",
                    "error": "任务已取消",
                    "durationMs": 0,
                }
                continue
            res = self.answer_question(
                entry["q_info"],
                allow_local=False,
                allow_ai=True,
                record_log=record_log,
                request_path=request_path,
                request_method=request_method,
                auto_save=should_auto_save,
            )
            res.setdefault("id", str(entry["q_info"].get("id") or ""))
            results[entry["index"]] = res

        # 3. Material-aware batching for pure-text questions
        if pending_text:
            base_models = self.config_store.resolve_text_models(cfg)
            if not base_models:
                err = "未选择任何答题模型，请先在 AI 模型设置中配置 API Key 并勾选模型"
                for entry in pending_text:
                    results[entry["index"]] = {
                        "ok": False,
                        "id": str(entry["q_info"].get("id") or ""),
                        "answer": "",
                        "source": "error",
                        "error": err,
                        "durationMs": 0,
                    }
            else:
                primary_plat, primary_model = base_models[0]
                batches = group_questions_for_batch(pending_text, batch_size=resolved_batch_size)
                for batch in batches:
                    if _cancelled():
                        for entry in batch["items"]:
                            results[entry["index"]] = {
                                "ok": False,
                                "id": str(entry["q_info"].get("id") or ""),
                                "answer": "",
                                "source": "cancelled",
                                "error": "任务已取消",
                                "durationMs": 0,
                            }
                        continue

                    started = time.monotonic()
                    batch_answers, batch_res, batch_err = self._solve_text_batch(
                        batch,
                        primary_plat,
                        primary_model,
                        timeout=timeout,
                        retry_count=retry_count,
                        max_batch_retries=max_batch_retries,
                        cancel_check=cancel_check,
                    )
                    elapsed = int((time.monotonic() - started) * 1000)

                    if batch_answers is not None:
                        model_name = (batch_res.model_name if batch_res else primary_model["displayName"]) or primary_model["displayName"]
                        batch_req_id = uuid.uuid4().hex[:12]
                        for entry in batch["items"]:
                            idx = entry["index"]
                            ans = batch_answers[str(idx)]
                            if should_auto_save:
                                try:
                                    self.db.upsert_cached_answer(
                                        question=entry["title"],
                                        options=entry["options_text"],
                                        question_type=entry["qtype"],
                                        answer=ans,
                                        model_name=model_name,
                                        folder_id=int(engine_cfg.get("defaultFolderId", 0)),
                                        is_ai=True,
                                    )
                                except Exception as exc:
                                    logger.warning("AI 批量答题写入本地题库失败: {}", exc)
                            results[idx] = {
                                "ok": True,
                                "id": str(entry["q_info"].get("id") or ""),
                                "requestId": batch_req_id,
                                "answer": ans,
                                "source": "ai_batch",
                                "localSearch": "miss",
                                "modelName": model_name,
                                "durationMs": elapsed,
                            }
                        if record_log:
                            self.db.record_request_log(
                                request_id=batch_req_id,
                                method=request_method,
                                path=request_path,
                                status=200,
                                response_time_ms=elapsed,
                                request_body={"batchSize": len(batch["items"]), "hasMaterial": bool(batch.get("material"))},
                                response_body={"count": len(batch_answers), "source": "ai_batch"},
                                local_search="miss",
                                model_name=model_name,
                            )
                        continue

                    # Batch failed after retries: automatically fall back to single-question pipeline
                    logger.warning(
                        "AI 批量答题批次失败（{}），自动降级为单题作答（共 {} 题）",
                        batch_err,
                        len(batch["items"]),
                    )
                    for entry in batch["items"]:
                        if _cancelled():
                            results[entry["index"]] = {
                                "ok": False,
                                "id": str(entry["q_info"].get("id") or ""),
                                "answer": "",
                                "source": "cancelled",
                                "error": "任务已取消",
                                "durationMs": 0,
                            }
                            continue
                        single_res = self.answer_question(
                            entry["q_info"],
                            allow_local=False,
                            allow_ai=True,
                            record_log=record_log,
                            request_path=request_path,
                            request_method=request_method,
                            auto_save=should_auto_save,
                        )
                        single_res.setdefault("id", str(entry["q_info"].get("id") or ""))
                        results[entry["index"]] = single_res

        return [
            r if r is not None else {"ok": False, "id": str(questions[i].get("id") or ""), "answer": "", "source": "error", "error": "未获得结果", "durationMs": 0}
            for i, r in enumerate(results)
        ]
