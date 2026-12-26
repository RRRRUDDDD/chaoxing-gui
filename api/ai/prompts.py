"""Question type normalization, prompt builders, LLM output parsers, and answer validators."""
from __future__ import annotations

import json
import re
from typing import Any, Callable, Dict, List, Optional, Tuple

from api.answer_check import match_answer, parse_options, split_answers
from api.logger import logger
from api.privacy import redact

SYSTEM_RULES = (
    '你是专业答题助手。最终只输出一行 JSON：{"answer":"答案正文"}。\n'
    '选择题 answer 必须是选项正文（与选项原文去掉 A./B. 后一致），禁止写 A/B/C/D，禁止写「B. 传动角」这种带字母前缀的形式。\n'
    '判断题 answer 只能是「正确」或「错误」。\n'
    '多选题多个答案用 ### 连接；填空题多空也用 ### 连接。\n'
    '连线题按第1组顺序输出「第1组标识:第2组标识」，各配对用英文分号 ; 分隔（如 1:B;2:A）。'
)
_SYSTEM_RULES = SYSTEM_RULES

FEW_SHOTS: Dict[str, List[Tuple[str, str]]] = {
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
_FEW_SHOTS = FEW_SHOTS

TYPE_LABELS: Dict[str, str] = {
    "single": "单选题",
    "multiple": "多选题",
    "judgement": "判断题",
    "completion": "填空题",
    "short": "简答题",
    "translation": "翻译题",
    "matching": "连线题",
}
_TYPE_LABELS = TYPE_LABELS

BATCH_COMMON_PROMPT = (
    "你是专业答题助手。根据提供的共享阅读材料（如有）与题目数组作答，只输出一个 JSON 数组，不要 Markdown 代码块或任何额外解释。\n"
    '输出格式：[{"id":"题号","answer":"答案正文"}]\n'
    "要求：\n"
    "- 每题必须恰好返回一个对象，按输入顺序输出，id 与输入完全一致，严禁遗漏、重复或改写 id。\n"
    "- 如存在 material 字段，表示本批题目共享该阅读材料，请结合材料作答，不要为材料本身生成答案。\n"
    "- 如题目含 constraint 字段，必须严格遵守其中的排除或超集约束。\n"
    "- [公式: ...] 为还原后的 LaTeX 公式。\n"
    "以下仅包含本批实际出现的题型规则："
)

BATCH_TYPE_RULES: Tuple[Tuple[str, str], ...] = (
    ("single", "【单选题规则】answer 必须是唯一正确选项的正文（去掉 A./B. 前缀），禁止只写字母或带字母前缀。"),
    ("multiple", "【多选题规则】answer 必须由多个正确选项的正文以 ### 连接组成（去掉字母前缀），不得遗漏或多选。"),
    ("judgement", "【判断题规则】answer 只能是「正确」或「错误」。"),
    ("completion", "【填空题规则】按空顺序作答，多空用 ### 连接；如给出 blank_count，答案空数必须与 blank_count 严格一致。"),
    ("short", "【简答题规则】直接给出准确、凝练的核心要点答案。"),
    ("translation", "【翻译题规则】直接给出忠实通顺的目标语言译文。"),
    ("matching", "【连线题规则】options 包含第1组与第2组条目，按第1组出现顺序输出「第1组标识:第2组标识」，各配对用英文分号 ; 分隔（如 1:B;2:A），每项第1组条目恰好匹配一个第2组标识，不要输出选项文字。"),
)

DEFAULT_TRUE_LIST = ("正确", "对", "T", "True", "true", "√", "✓")
DEFAULT_FALSE_LIST = ("错误", "错", "F", "False", "false", "×", "✗")
MAX_CORRECTION_RETRIES = 2


def normalize_question_type(raw_type: Any) -> str:
    """Normalize Chaoxing/Chinese/English question types into canonical internal names."""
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


def strip_markdown_code_block(text: str) -> str:
    cleaned = str(text or "").strip()
    cleaned = re.sub(r"^```[\w-]*\s*\n?", "", cleaned)
    cleaned = re.sub(r"\n?```\s*$", "", cleaned)
    return cleaned.strip()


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
                    sub = "\n".join(
                        str(item.get(k) or "").strip()
                        for k in ("title", "text", "content")
                        if str(item.get(k) or "").strip()
                    )
                    if sub:
                        parts.append(sub)
            text = "\n\n".join(parts)
            if text:
                return text
    return ""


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


def build_batch_system_prompt(qtypes: List[str]) -> str:
    """Assemble batch system prompt dynamically including only rules for question types present."""
    present = {normalize_question_type(t) for t in qtypes}
    sections = [BATCH_COMMON_PROMPT]
    for kind, rule in BATCH_TYPE_RULES:
        if kind in present:
            sections.append(rule)
    return "\n\n".join(sections)


def build_question_prompt(
    title: str,
    options_text: str,
    qtype: str,
    *,
    has_images: bool = False,
    material: str = "",
    constraint_hint: str = "",
) -> str:
    label = TYPE_LABELS.get(qtype, "通用题")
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
    shots = FEW_SHOTS.get(qtype) or [FEW_SHOTS["single"][0], FEW_SHOTS["judgement"][0]]
    messages: List[Dict[str, Any]] = [{"role": "system", "content": SYSTEM_RULES}]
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


def build_same_question_prompt(title: str, options_text: str, candidates: List[Dict[str, Any]]) -> str:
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


def parse_same_question_result(raw: str) -> Tuple[bool, Optional[int]]:
    text = strip_markdown_code_block(raw)
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end < start:
        return False, None
    try:
        parsed = json.loads(text[start : end + 1])
        if parsed.get("same") is True and parsed.get("matched_id") is not None:
            return True, int(parsed["matched_id"])
    except Exception as exc:
        logger.debug("解析题目判重结果 JSON 失败: {}", redact(exc))
    return False, None


def build_summary_prompt(
    title: str,
    options_text: str,
    qtype: str,
    successful_responses: List[Dict[str, Any]],
    *,
    search_context: str = "",
) -> str:
    combined = "\n\n".join(f"[{m['modelName']}]\n{m['answer']}" for m in successful_responses)
    return (
        "你是一个严谨的答题总结复核专家。下面是原始题目以及多个基础 AI 模型的回答。\n"
        "请仔细核对题意、选项与逻辑，综合得出最准确的一条最终答案。\n"
        '只输出一行 JSON：{"answer":"最终答案正文"}。\n'
        "选择题 answer 必须是选项正文（不要带 A./B. 前缀），多选或填空多空用 ### 连接，判断题只能是 正确 或 错误。\n\n"
        f"{build_question_prompt(title, options_text, qtype)}\n"
        + (f"\n{search_context}\n" if search_context else "")
        + f"\n基础模型回答：\n{combined}\n\n请输出最终复核答案 JSON："
    )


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
        except Exception as exc:
            logger.debug("解析模型整段 JSON 答案失败，回退纯文本提取: {}", redact(exc))
    # Fallback: clean plain text
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return lines[-1] if lines else text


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
        if 0 <= start_arr < end_arr:
            try:
                parsed = json.loads(text[start_arr : end_arr + 1])
            except Exception:
                parsed = None
        # 思考过程可能包含前置方括号（如 [题目1]），从后往前定位最后一个合法 JSON 数组
        if parsed is None:
            decoder = json.JSONDecoder()
            for match in reversed(list(re.finditer(r"\[", text))):
                try:
                    candidate_obj, _ = decoder.raw_decode(text, match.start())
                except Exception:
                    continue
                if isinstance(candidate_obj, list) and all(isinstance(item, dict) for item in candidate_obj):
                    parsed = candidate_obj
                    break
        if parsed is None:
            start_obj = text.find("{")
            end_obj = text.rfind("}")
            if 0 <= start_obj < end_obj:
                try:
                    parsed = json.loads(text[start_obj : end_obj + 1])
                except Exception:
                    parsed = None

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


def extract_expected_blanks(q_info: Dict[str, Any]) -> Optional[int]:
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
    true_list: Tuple[str, ...] = DEFAULT_TRUE_LIST,
    false_list: Tuple[str, ...] = DEFAULT_FALSE_LIST,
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
        expected = extract_expected_blanks(q_info)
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


def run_validator(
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
