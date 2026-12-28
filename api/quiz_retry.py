"""Feedback-driven quiz retry state machine (default off, explicitly opted-in).

Handles two retry modes after a submitted quiz fails grading and allows redo:
1. Per-question feedback mode:
   - Lock `right` questions so their selected answers are reused without re-querying.
   - Exclude previously `wrong` answers on objective questions (prompting AI with constraints).
   - Constrain `half` (partially correct multiple-choice) questions to strict supersets of
     the previously selected options.
2. No-feedback mode (when platform hides per-question grading marks):
   - Only applies to small objective-only quizzes (single/multiple/judgement, <= 5 questions,
     bounded candidate space) to prevent blind brute-forcing.
   - Records every tried answer combination so the exact same combination is never submitted twice.
"""
from __future__ import annotations

from itertools import combinations
from typing import Any, Dict, List, Optional, Set, Tuple

from api.answer_check import parse_options

OBJECTIVE_TYPES = frozenset({"single", "multiple", "judgement"})
MAX_NO_FEEDBACK_QUESTIONS = 5
MAX_NO_FEEDBACK_SPACE = 64


def canonical_objective_answer(answer: str, qtype: str) -> str:
    """Normalize an objective answer to canonical form ('A', 'AB', 'true', 'false')."""
    text = str(answer or "").strip()
    if qtype == "judgement":
        low = text.lower()
        if low in ("true", "正确", "对", "t", "√", "✓", "a"):
            return "true"
        if low in ("false", "错误", "错", "f", "×", "✗", "b"):
            return "false"
        return low
    if qtype == "multiple":
        letters = sorted({ch for ch in text.upper() if "A" <= ch <= "Z"})
        return "".join(letters)
    if qtype == "single":
        letters = [ch for ch in text.upper() if "A" <= ch <= "Z"]
        return letters[0] if letters else text.upper()
    return text


def objective_candidates(question: Dict[str, Any]) -> List[str]:
    """Return ordered list of all valid canonical candidates for an objective question."""
    qtype = str(question.get("type") or "")
    if qtype == "judgement":
        return ["true", "false"]
    parsed = parse_options(question.get("options"))
    labels = [label for label, _ in parsed]
    if not labels:
        return []
    if qtype == "single":
        return labels
    if qtype == "multiple":
        out: List[str] = []
        # Multi-select candidates: prefer combinations of size >= 2 first, then size 1
        for size in range(2, len(labels) + 1):
            for combo in combinations(labels, size):
                out.append("".join(sorted(combo)))
        for label in labels:
            out.append(label)
        return out
    return []


def combination_key(answers_by_id: Dict[str, str], question_order: List[str]) -> Tuple[Tuple[str, str], ...]:
    return tuple((qid, str(answers_by_id.get(qid, ""))) for qid in question_order)


def format_hidden_answer_feedback(my_answer: str, status: str) -> str:
    """Format redo feedback when Chaoxing marks right/wrong/half icons without publishing correct answers."""
    shown = str(my_answer or "").strip() or "(空)"
    if status == "half":
        return f"上次答案 {shown}（判为半对，正确答案未公布，请补充遗漏选项）"
    return f"上次答案 {shown}（判为错误，正确答案未公布，请换一个答案）"


def build_feedback_lines(
    questions: List[Dict[str, Any]],
    feedback_rows: List[Dict[str, Any]],
) -> List[str]:
    """Build per-question redo feedback lines from graded detail rows (including icon-only grading)."""
    by_id = {str(row.get("id") or ""): row for row in feedback_rows if row.get("id")}
    lines: List[str] = []
    for idx, q in enumerate(questions):
        qid = str(q.get("id") or "")
        row = by_id.get(qid)
        if row is None and idx < len(feedback_rows) and not feedback_rows[idx].get("id"):
            row = feedback_rows[idx]
        if not isinstance(row, dict):
            continue
        status = str(row.get("status") or "unknown")
        if status not in ("wrong", "half"):
            continue
        my_ans = str(row.get("my_answer") or "").strip() or "(空)"
        correct_ans = str(row.get("correct_answer") or "").strip()
        title = str(q.get("title") or qid)
        if not correct_ans:
            lines.append(f"- 题目：{title}\n  {format_hidden_answer_feedback(my_ans, status)}")
        else:
            lines.append(f"- 题目：{title}\n  上次答案：{my_ans}\n  正确答案：{correct_ans}")
    return lines


class QuizRetryState:
    """Tracks locked/wrong/half feedback and previously attempted combinations across retries."""

    def __init__(self) -> None:
        self.locked_right: Dict[str, str] = {}
        self.wrong_answers: Dict[str, Set[str]] = {}
        self.half_answers: Dict[str, str] = {}
        self.hidden_correct_wrong: Dict[str, str] = {}
        self.published_correct: Dict[str, str] = {}
        self.last_answers: Dict[str, str] = {}
        self.tried_combinations: Set[Tuple[Tuple[str, str], ...]] = set()
        self.question_order: List[str] = []

    def record_submission(self, questions: List[Dict[str, Any]]) -> None:
        """Record the submitted answers combination to avoid ever re-submitting it."""
        order = [str(q["id"]) for q in questions]
        if not self.question_order:
            self.question_order = order
        snapshot: Dict[str, str] = {}
        for q in questions:
            qid = str(q["id"])
            qtype = str(q.get("type") or "")
            raw = str((q.get("answerField") or {}).get(f"answer{qid}", "") or "")
            val = canonical_objective_answer(raw, qtype) if qtype in OBJECTIVE_TYPES else raw.strip()
            snapshot[qid] = val
            self.last_answers[qid] = val
        self.tried_combinations.add(combination_key(snapshot, order))

    def has_tried_combination(self, answers_by_id: Dict[str, str], question_order: Optional[List[str]] = None) -> bool:
        order = question_order or self.question_order
        return combination_key(answers_by_id, order) in self.tried_combinations

    def apply_feedback(self, questions: List[Dict[str, Any]], feedback_rows: List[Dict[str, Any]]) -> Dict[str, int]:
        """Ingest per-question grading feedback (`right` / `wrong` / `half`)."""
        by_id = {str(row.get("id") or ""): row for row in feedback_rows if row.get("id")}
        counts = {"right": 0, "wrong": 0, "half": 0, "unknown": 0}

        for idx, q in enumerate(questions):
            qid = str(q["id"])
            qtype = str(q.get("type") or "")
            row = by_id.get(qid)
            if row is None and idx < len(feedback_rows) and not feedback_rows[idx].get("id"):
                row = feedback_rows[idx]
            status = str((row or {}).get("status") or "unknown")
            if status not in counts:
                status = "unknown"
            counts[status] += 1

            submitted = self.last_answers.get(qid, "")
            if not submitted and row and row.get("my_answer"):
                submitted = canonical_objective_answer(str(row["my_answer"]), qtype) if qtype in OBJECTIVE_TYPES else str(row["my_answer"]).strip()

            published_right = str((row or {}).get("correct_answer") or "").strip()
            if published_right:
                self.published_correct[qid] = published_right

            if status == "right" and submitted:
                self.locked_right[qid] = submitted
                self.hidden_correct_wrong.pop(qid, None)
            elif status == "wrong" and submitted:
                self.wrong_answers.setdefault(qid, set()).add(submitted)
                if not published_right:
                    self.hidden_correct_wrong[qid] = submitted
            elif status == "half" and submitted:
                canon = canonical_objective_answer(submitted, qtype) if qtype in OBJECTIVE_TYPES else submitted
                if canon:
                    self.half_answers[qid] = canon
                    self.wrong_answers.setdefault(qid, set()).add(canon)
                    if not published_right:
                        self.hidden_correct_wrong[qid] = canon

        return counts

    def valid_candidates_for(self, question: Dict[str, Any]) -> List[str]:
        """Filter objective candidates by locked right, excluded wrong, and half superset rules."""
        qid = str(question["id"])
        qtype = str(question.get("type") or "")
        if qid in self.locked_right:
            return [self.locked_right[qid]]
        all_cands = objective_candidates(question)
        if not all_cands:
            return []
        wrong_set = self.wrong_answers.get(qid, set())
        half_val = self.half_answers.get(qid, "")
        half_set = set(half_val) if (half_val and qtype == "multiple") else set()

        filtered: List[str] = []
        for cand in all_cands:
            if cand in wrong_set:
                continue
            if half_set and not (half_set < set(cand)):
                continue
            filtered.append(cand)
        return filtered

    def build_constraint_for(self, question: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Build AI retry constraint payload for an unlocked question (objective or icon-graded)."""
        qid = str(question["id"])
        qtype = str(question.get("type") or "")
        if qid in self.locked_right:
            return None

        wrong_set = sorted(self.wrong_answers.get(qid, set()))
        hidden_prev = self.hidden_correct_wrong.get(qid, "")

        if qtype not in OBJECTIVE_TYPES:
            if not wrong_set and not hidden_prev:
                return None
            prev = hidden_prev or wrong_set[-1]
            return {
                "exclude": wrong_set,
                "hint": format_hidden_answer_feedback(prev, "wrong"),
            }

        half_val = self.half_answers.get(qid, "") if qtype == "multiple" else ""
        if not wrong_set and not half_val:
            return None

        def _readable(val: str) -> str:
            if qtype == "judgement":
                return "正确" if val == "true" else "错误" if val == "false" else val
            return val

        hints: List[str] = []
        if half_val:
            hints.append(
                f"上次选择 {half_val} 判为半对（少选），正确选项必须严格包含 {half_val} 且额外补充其他正确选项。"
            )
        if wrong_set:
            if hidden_prev and not half_val:
                hints.append(format_hidden_answer_feedback(_readable(hidden_prev), "wrong"))
            readable = "、".join(_readable(w) for w in wrong_set)
            hints.append(f"以下答案已判错，严禁再次选择：{readable}。")

        constraint: Dict[str, Any] = {
            "exclude": wrong_set,
            "hint": " ".join(hints),
        }
        if half_val:
            constraint["superset_of"] = half_val
        return constraint

    def pick_fallback_candidate(self, question: Dict[str, Any]) -> Optional[str]:
        """Pick the first valid non-excluded candidate if AI fails or violates constraint."""
        cands = self.valid_candidates_for(question)
        return cands[0] if cands else None

    def next_no_feedback_combination(
        self,
        questions: List[Dict[str, Any]],
    ) -> Tuple[Optional[Dict[str, str]], str]:
        """Choose the next untried combination when the platform provides no per-question feedback.

        Strictly limited to small objective-only quizzes to prevent blind brute-forcing.
        """
        if not questions:
            return None, "题目列表为空，无法重做"
        if len(questions) > MAX_NO_FEEDBACK_QUESTIONS:
            return None, f"无逐题批改反馈且题数（{len(questions)}）超过小规模上限（{MAX_NO_FEEDBACK_QUESTIONS}），跳过盲目重做"

        order = [str(q["id"]) for q in questions]
        per_q_candidates: Dict[str, List[str]] = {}
        space = 1
        for q in questions:
            qid = str(q["id"])
            qtype = str(q.get("type") or "")
            if qtype not in OBJECTIVE_TYPES:
                return None, "无逐题批改反馈且包含非客观题，跳过重做"
            cands = self.valid_candidates_for(q)
            if not cands:
                return None, f"题目 {qid} 无可用候选答案"
            # Keep previous answer first on non-multiple questions so fewer answers flip per attempt
            prev = self.last_answers.get(qid)
            if prev and prev in cands:
                cands = [prev] + [c for c in cands if c != prev]
            per_q_candidates[qid] = cands
            space *= len(cands)
            if space > MAX_NO_FEEDBACK_SPACE:
                return None, f"无逐题批改反馈且组合空间过大（>{MAX_NO_FEEDBACK_SPACE}），跳过盲目重做"

        # Vary single-choice & judgement questions before multiple-choice (matching uxuescript/retry.js)
        ordered_indices = sorted(
            range(len(questions)),
            key=lambda i: 0 if questions[i].get("type") == "multiple" else 1,
        )
        chosen: Dict[str, str] = {qid: per_q_candidates[qid][0] for qid in order}

        def _search(pos: int) -> bool:
            if pos == len(ordered_indices):
                return combination_key(chosen, order) not in self.tried_combinations
            qid = str(questions[ordered_indices[pos]]["id"])
            for cand in per_q_candidates[qid]:
                chosen[qid] = cand
                if _search(pos + 1):
                    return True
            return False

        if _search(0):
            return dict(chosen), ""
        return None, "可尝试的答案组合已用尽"
