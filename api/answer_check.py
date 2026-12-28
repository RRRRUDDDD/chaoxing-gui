import json
import re
import unicodedata
from dataclasses import dataclass, field
from difflib import SequenceMatcher

_CUT_CHARS = frozenset({
    "\n", ",", "，", "|", "\r", "\t", "#", "*", "-", "_",
    "+", "@", "~", "/", "\\", ".", "&", " ", "、",
})

_SINGLE_MULTI_SEPARATORS = ("\n", "|", "#", "\t", "\r")

_CODE_PATTERN = re.compile(r'\b(?:return|def|class|function|printf|import)\b|[{}]|#include')
_STRONG_SPLIT_PATTERN = re.compile(r'###|===|---|#|\r?\n')
_WEAK_SEMI_PATTERN = re.compile(r'[;；]')
_WEAK_COMMA_PATTERN = re.compile(r'[|,，]')
_STRONG_COMPLETION_RE = re.compile(r'###|===|---')
_BLANK_GAP_RE = re.compile(r'\s{2,}')
_BLANK_MIXED_RE = re.compile(r'[;；,，\n|]+|\s{2,}')
_BLANK_EDGE_CHARS = ';；,，| \t\r\n\u3000'

# Built-in judgement vocabulary (normalized lowercase) used when custom lists are empty
# or for case-insensitive judgement evaluation.
TRUE_WORDS = frozenset({"true", "t", "1", "对", "正确", "√", "✓", "是", "yes", "y"})
FALSE_WORDS = frozenset({"false", "f", "0", "错", "错误", "×", "✗", "否", "no", "n", "不对", "不正确"})

# CJK Radicals Supplement & Kangxi Radicals -> standard CJK Unified Ideographs (upstream #655).
_RADICAL_PAIRS = (
    "⻛风⻔门⻋车⻢马⻣骨⻝食⻜飞⻥鱼⻦鸟⻓长⻅见⻆角⻚页⻨麦⻩黄⻬齐⻮齿⻯龙⻰龟⻊足⻁虎⻄西⻉贝⻈讠"
    "⻑镸⻒镸⻙韦⻗雨⻘青⻤鬼⻧卤⻪黾⻫齐⻭齿⻱龟⺁厂⺇几⺈刀⺊卜⺌小⺍小⺏尢⺒巳⺓幺⺛旡⺝月⺟母⺠民⺣火⺦丬⺨犭⺩王⺫目"
    "⺬示⺭礻⺮竹⺶羊⺷羊⺸羊⺻聿⺼肉⻃襾⻌辶⻍辶⻎辶⻏阝⻖阝⻟饣"
)
_VARIANT_CHAR_MAP = str.maketrans({
    _RADICAL_PAIRS[i]: _RADICAL_PAIRS[i + 1]
    for i in range(0, len(_RADICAL_PAIRS), 2)
})

_LEAD_ANSWER_RE = re.compile(r'^(?:参考|正确)?答案(?:是|为)?\s*[:：]\s*')
_LEAD_LETTER_RE = re.compile(r'^[A-Za-z]\s*[.．、:：)?）]?\s*')
_BRACKET_LETTER_RE = re.compile(r'^[（(\[【]\s*([A-Za-z])\s*[）)\]】]\s*(.+)$')
_OPTION_PREFIX_RE = re.compile(r'^([A-Za-z])(?:\s*[.．、:：)）]\s+|\s+|[.．、:：)）])(.+)$')
_PUNCT_RE = re.compile(r'[，。！？；：,.!?;:()（）\[\]【】"“”‘’\-_/\\|]')
_CJK_ONLY_RE = re.compile(r'^[\u3400-\u4dbf\u4e00-\u9fff]+$')
_EXACT_MULTI_SEPS = ('\n', '###', '===', '---', '#', '|', ';', '；', '\t', ',', '，', '、', ' ')


def normalize_chars(text: str) -> str:
    """Replace disguised CJK Radicals Supplement characters and apply NFKC normalization."""
    return unicodedata.normalize('NFKC', str(text or '').translate(_VARIANT_CHAR_MAP))


def normalize_text(text: str) -> str:
    """Normalize option/answer text for similarity comparison."""
    n = normalize_chars(text)
    n = _LEAD_LETTER_RE.sub('', n)
    n = re.sub(r'\s+', '', n)
    n = _PUNCT_RE.sub('', n)
    return n.lower()


def _plain_end(text: str) -> str:
    """Normalize look-alike chars and trim trailing sentence punctuation only."""
    return normalize_chars(str(text or '').strip()).rstrip('。.,;!、 ')


def _tidy(text: str) -> str:
    """Same as _plain_end with all internal whitespace removed."""
    return re.sub(r'\s+', '', _plain_end(text))


def check_single(answer):
    if answer is None:
        return False
    text = str(answer).strip()
    if not text:
        return False
    for sep in _SINGLE_MULTI_SEPARATORS:
        if sep in text:
            parts = [part.strip() for part in text.split(sep) if part.strip()]
            if len(parts) > 1:
                return False
    return True


def check_multiple(answer):
    _t = cut(answer)
    if _t is not None and len(_t) > 0:
        return True
    return False


def check_judgement(answer, true_list, false_list):
    if answer is None:
        return -1
    val = str(answer).strip().lower()
    if not val:
        return -1
    true_norm = {str(x).strip().lower() for x in (true_list or ()) if str(x).strip()}
    false_norm = {str(x).strip().lower() for x in (false_list or ()) if str(x).strip()}
    if true_norm or false_norm:
        if val in true_norm:
            return 1
        if val in false_norm:
            return 0
        return -1
    if val in TRUE_WORDS:
        return 1
    if val in FALSE_WORDS:
        return 0
    return -1


def check_completion(answer):
    if len(answer) > 0:
        return True
    else:
        return False


def _looks_like_judgement(answer, tiku) -> bool:
    return (
        check_judgement(answer, tiku.true_list, tiku.false_list) != -1
        and str(answer).strip() not in ("0", "1")
    )


def check_answer(answer, type, tiku, options=None):  # 只会写小杯代码，这里用个tiku感觉怪怪的，但先这么写着
    if type == 'single':
        if (check_single(answer) and not _looks_like_judgement(answer, tiku)) or (
            options is not None and is_an_option(answer, type, options)
        ):
            return True
    elif type == 'multiple':
        if (check_multiple(answer) and not _looks_like_judgement(answer, tiku)) or (
            options is not None and is_an_option(answer, type, options)
        ):
            return True
    elif type == 'completion':
        if check_completion(answer):
            return True
    elif type == 'judgement':
        if check_judgement(answer, tiku.true_list, tiku.false_list) != -1:
            return True
    elif type in ('short', 'shortanswer', 'translation'):
        if check_completion(str(answer or '').strip()):
            return True
    elif type == 'matching':
        return bool(_parse_matching_pairs(answer))
    else:  # 未知类型不匹配
        return True
    return False


def cut(answer):
    if answer is None:
        return None

    answer = str(answer)
    for char in _CUT_CHARS:
        if char not in answer:
            continue
        res = [opt.strip() for opt in answer.split(char) if opt.strip()]
        if res:
            return res
    stripped = answer.strip()
    return [stripped] if stripped else None


# Query candidate selection and form filling share these deterministic resolvers.


@dataclass
class AnswerMatch:
    answer: str | None = None
    reason: str = 'unmatched'
    fields: dict[str, str] = field(default_factory=dict)


def _split_completion_parts(answer, expected=None) -> list[str]:
    """Split a completion answer using the separator strength hierarchy without padding or truncation.

    Priority (strong -> weak): ``###/===/---`` > ``\\n`` > ``;；`` > ``|`` > ``\\s{2,}``
    > ``,，`` > ``#`` (unless word-attached like ``C#, F#``) > ``、`` > CJK single-space.
    """
    if isinstance(answer, list):
        return [str(item).strip() for item in answer if item is not None and str(item).strip()]
    text = str(answer or '').strip()
    if not text:
        return []
    if text.startswith('[') and text.endswith(']'):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list) and all(isinstance(v, (str, int, float)) for v in parsed):
                items = [str(v).strip() for v in parsed if str(v).strip()]
                if items:
                    return items
        except (ValueError, TypeError):
            pass
    if expected == 1:
        return [text]
    if _CODE_PATTERN.search(text):
        return [text]

    def _clean_parts(raw_parts: list[str]) -> list[str]:
        cleaned_list: list[str] = []
        for item in raw_parts:
            cleaned = item.strip(_BLANK_EDGE_CHARS)
            if cleaned:
                cleaned_list.append(cleaned)
        return cleaned_list

    def _by_chars(seps: str) -> list[str]:
        pattern = '[' + re.escape(seps) + ']'
        return _clean_parts(re.split(pattern, text))

    strong_candidates = [
        _clean_parts(_STRONG_COMPLETION_RE.split(text)),
        _by_chars('\r\n'),
        _by_chars(';；'),
        _by_chars('|'),
        _clean_parts(_BLANK_GAP_RE.split(text)),
    ]
    strong = next((parts for parts in strong_candidates if len(parts) > 1), None)
    weak = strong is None

    commas = _by_chars(',，')
    mixed = _clean_parts(_BLANK_MIXED_RE.split(text))

    # "C#, F#" / "C#，F#": '#' is part of the token itself, not a delimiter.
    raw_hash = [p for p in text.split('#') if p.strip()]
    hash_is_word = (
        text.startswith('#')
        or text.endswith('#')
        or any(p[0] in ('，', ',', '、', ' ') for p in raw_hash)
    )
    hash_parts = _clean_parts(raw_hash) if (weak and not hash_is_word) else []

    stops = _by_chars('、') if (weak and (expected is None or len(mixed) < expected)) else []

    raw_words = _by_chars(' \u3000\t')
    words = (
        raw_words
        if len(mixed) < 2 and raw_words and all(any('\u4e00' <= ch <= '\u9fff' for ch in w) for w in raw_words)
        else []
    )

    if expected is None or expected < 2:
        for candidate in (strong or [], commas, mixed, hash_parts, stops, words):
            if len(candidate) > 1:
                return list(candidate)
        return [text]

    n = int(expected)
    more = [strong or [], commas]
    exact = [more[0], more[1], mixed, hash_parts, stops, words]
    first_candidate = next((p for p in more if len(p) > 1), None)
    first_over = first_candidate if (first_candidate is not None and len(first_candidate) > n) else None

    found = None
    if first_over is not None and not weak:
        found = first_over
    if found is None:
        for idx, parts in enumerate(exact):
            if len(parts) == n and (weak or idx != 1):
                found = parts
                break
    if found is None and first_over is not None:
        found = first_over
    if found is None:
        found = next((p for p in (mixed, hash_parts, stops, words) if len(p) > 1), None)
    if found is None:
        found = [text]
    return list(found)


def split_blanks(answer, n: int) -> list[str]:
    """按分隔符强度层级拆分多空填空题答案，返回固定长度为 ``n`` 的列表（不足补空串）。"""
    if n <= 1:
        if isinstance(answer, list):
            items = [str(item).strip() for item in answer if item is not None and str(item).strip()]
            return [items[0] if items else '']
        return [str(answer or '').strip()]

    found = _split_completion_parts(answer, n)
    result = list(found[:n])
    if len(result) < n:
        result.extend([''] * (n - len(result)))
    return result


def completion_blank_keys(question: dict) -> list[str]:
    """Return ordered per-blank form field keys for a completion question.

    Inspects ``blankFields``, ``answerEditor<qid>N``, ``answer<qid>_N``, and ``blankCount``.
    """
    blank_fields = question.get('blankFields')
    if isinstance(blank_fields, list) and blank_fields:
        keys = [str(k) for k in blank_fields if str(k)]
        if keys:
            return keys

    qid = str(question.get('id', '') or '').strip()
    answer_field = question.get('answerField') if isinstance(question.get('answerField'), dict) else {}
    if qid and answer_field:
        editor_prefix = f'answerEditor{qid}'
        editor_keys = [
            k for k in answer_field
            if isinstance(k, str) and k.startswith(editor_prefix) and k[len(editor_prefix):].isdigit()
        ]
        if editor_keys:
            editor_keys.sort(key=lambda k: int(k[len(editor_prefix):]))
            return editor_keys

        underscore_prefix = f'answer{qid}_'
        underscore_keys = [
            k for k in answer_field
            if isinstance(k, str) and k.startswith(underscore_prefix) and k[len(underscore_prefix):].isdigit()
        ]
        if underscore_keys:
            underscore_keys.sort(key=lambda k: int(k[len(underscore_prefix):]))
            return underscore_keys

    raw_count = question.get('blankCount')
    try:
        count = int(raw_count) if raw_count is not None and not isinstance(raw_count, bool) else 0
    except (TypeError, ValueError):
        count = 0
    if count > 0 and qid:
        return [f'answerEditor{qid}{idx}' for idx in range(1, count + 1)]
    return []


def expected_blank_count(question: dict) -> int:
    """Return expected blank count for a completion question (0 when unspecified)."""
    keys = completion_blank_keys(question)
    if keys:
        return len(keys)
    raw_count = question.get('blankCount')
    try:
        count = int(raw_count) if raw_count is not None and not isinstance(raw_count, bool) else 0
    except (TypeError, ValueError):
        count = 0
    return max(0, count)


def split_answers(answer, kind='multiple', expected=None):
    if kind == 'completion':
        return _split_completion_parts(answer, expected)
    if isinstance(answer, list):
        return [str(item).strip() for item in answer if item is not None and str(item).strip()]
    text = str(answer or '').strip()
    if not text:
        return []
    if kind != 'multiple':
        return [text]
    try:
        values = json.loads(text)
        if isinstance(values, list) and all(isinstance(v, (str, int, float)) for v in values):
            return [str(v).strip() for v in values if str(v).strip()]
    except (ValueError, TypeError):
        pass
    if expected == 1:
        return [text]
    # Code and formula punctuation are data, never generic delimiters.
    if _CODE_PATTERN.search(text):
        return [text]
    # Strong delimiters take strict precedence so commas/semicolons/pipes inside option text stay intact.
    if _STRONG_SPLIT_PATTERN.search(text):
        return [part.strip() for part in _STRONG_SPLIT_PATTERN.split(text) if part.strip()]
    # Weak delimiter layering: semicolons first, then pipes/commas for multiple choice.
    if _WEAK_SEMI_PATTERN.search(text):
        parts = [part.strip() for part in _WEAK_SEMI_PATTERN.split(text) if part.strip()]
        if len(parts) > 1:
            return parts
    if _WEAK_COMMA_PATTERN.search(text):
        parts = [part.strip() for part in _WEAK_COMMA_PATTERN.split(text) if part.strip()]
        if len(parts) > 1:
            return parts
    return [text]


def parse_options(options):
    lines = options if isinstance(options, list) else str(options or '').splitlines()
    parsed = []
    for line in lines:
        raw = str(line)
        if not raw.strip():
            continue
        found = re.fullmatch(r'\s*([A-Za-z])(?:\s*[.．、:：)）]\s+|\s+|[.．、:：)）])(.+?)\s*', raw)
        if not found:
            return []
        label, body = found.groups()
        parsed.append((label.upper(), body))
    if len({label for label, _ in parsed}) != len(parsed):
        return []
    return parsed


def _normalized(text):
    return re.sub(r'\s+', '', normalize_chars(text)).strip()


def _semantic_marks(text):
    return re.findall(r'不|非|无|未|错误|正确|不能|可以|\b(?:not|no|never)\b|\d+(?:\.\d+)?|[+\-*/<>=!]', text)


def _unique_option_label(options, pred):
    hits = [label for label, value in options if pred(value)]
    return hits[0] if len(hits) == 1 else None


def option_with_text(answer, options, *, several=False):
    """Return the unique option label matching `answer` by whole text (before stripping/subsequence).

    Handles:
    - Raw exact text match first ("是。" vs "是？" vs "是", "1.5" vs "15", "KB" vs "MB")
    - Optional answer prefix ("答案：...", "正确答案：...")
    - Option's own line with letter ("A B型" -> option A "B型", not option C "AB型")
    - Trailing sentence punctuation / look-alike radical + NFKC normalization
    - Case-insensitive fallback ("A little" -> option A "a little", not option B "little")
    """
    given = str(answer or '').strip()
    if not given or not options:
        return None
    a = _LEAD_ANSWER_RE.sub('', given).strip()
    if not a:
        return None

    # 1. Exact raw text match BEFORE any punctuation/space stripping.
    raw_hit = _unique_option_label(options, lambda text: text == given)
    if raw_hit is None and a != given:
        raw_hit = _unique_option_label(options, lambda text: text == a)
    if raw_hit is not None:
        return raw_hit

    forms = (_plain_end,) if several else (_plain_end, _tidy)

    def _same(left, right, form):
        fl = form(left)
        return bool(fl) and form(right) == fl

    # 2. Check optional leading option-letter prefix: "(A) 1.5" or "A B型" or "B. 上海"
    bare = None
    m_prefix = _BRACKET_LETTER_RE.match(a) or _OPTION_PREFIX_RE.match(a)
    if m_prefix:
        cand_letter = m_prefix.group(1).upper()
        cand_rest = m_prefix.group(2).strip()
        # For multi-choice, "C D" may name two option letters rather than letter C + text D.
        if cand_rest and not (several and any(l.upper() == cand_rest.upper() for l, _ in options)):
            bare = (cand_letter, cand_rest)

    # 3. Own-line match: the option copied with its own letter ("A B型" -> A, not "AB型").
    if bare is not None:
        letter, rest = bare
        for opt_label, opt_text in options:
            if opt_label.upper() == letter and (
                opt_text == rest or any(_same(rest, opt_text, f) for f in forms)
            ):
                return opt_label

    def _find_unique(val):
        for f in forms:
            hit = _unique_option_label(options, lambda text, _f=f, _v=val: _same(_v, text, _f))
            if hit is not None:
                return hit
        return None

    # 4. Full normalized match (including case-insensitive plain_end for "A little" vs "a little").
    full = _find_unique(a)
    if full is None:
        pa = _plain_end(a).lower()
        if pa:
            full = _unique_option_label(options, lambda text: _plain_end(text).lower() == pa)
    if full is not None:
        return full

    # 5. Rest match when answer carried a (possibly reordered) option letter prefix ("B. 上海").
    if bare is not None:
        _, rest = bare
        return _unique_option_label(options, lambda text: text == rest) or _find_unique(rest)

    return None


def option_with_letter(answer, options):
    """Return the option label when `answer` names an option purely by its letter ("B", "B.", "（B）")."""
    given = str(answer or '').strip()
    if not given or not options:
        return None
    stripped = _LEAD_ANSWER_RE.sub('', given).strip()
    token = _tidy(stripped).strip('()[]【】:')
    if len(token) != 1 or not token.isalpha():
        return None
    for label, _ in options:
        if label == token:
            return label
    return None


def exact_option(answer, options, *, several=False):
    """Match an answer to a single option by exact text or exact letter before any fuzzy logic."""
    text_hit = option_with_text(answer, options, several=several)
    letter_hit = option_with_letter(answer, options)
    if text_hit is not None and letter_hit is not None:
        if text_hit == letter_hit:
            return text_hit
        # Conflict between letter and single-letter option text (e.g. "B" in A E / B H / C B,
        # or "A." in A mA / B A / C V): prefer the explicit option letter.
        return letter_hit
    return text_hit or letter_hit


def exact_options(answer, options):
    """Split a multi-choice answer using the first separator whose parts ALL match exact options.

    Avoids mis-splitting decimals ("1.5、2.5") or symbols ("C++、C#") when a clean separator exists.
    """
    text = str(answer or '').strip()
    if not text or not options:
        return None
    text = _LEAD_ANSWER_RE.sub('', text).strip()
    for sep in _EXACT_MULTI_SEPS:
        if sep not in text:
            continue
        pieces = [p.strip() for p in text.split(sep) if p.strip()]
        if len(pieces) < 2:
            continue
        text_hits = [option_with_text(p, options, several=False) for p in pieces]
        letter_hits = [option_with_letter(p, options) for p in pieces]
        all_texts = all(h is not None for h in text_hits)
        all_letters = all(h is not None for h in letter_hits)
        if all_texts and all_letters:
            if text_hits == letter_hits:
                return text_hits
            # Disagreement (e.g., "C\nD" where C/D are both option texts and letters):
            # leave to caller's fallback or explicit resolution.
            return None
        if all_texts:
            return text_hits
        if all_letters:
            return letter_hits
    return None


def best_option_by_similarity(target, options, threshold=0.80, short_threshold=0.75):
    """Return the unique highest-similarity option label above threshold (<=4 chars uses short_threshold)."""
    parsed = options if (isinstance(options, list) and options and isinstance(options[0], tuple)) else parse_options(options)
    if not target or not parsed:
        return None
    tn = normalize_text(target)
    if not tn:
        return None
    eff_threshold = min(threshold, short_threshold) if len(tn) <= 4 else threshold
    scored = []
    for label, value in parsed:
        on = normalize_text(value)
        if not on:
            continue
        score = SequenceMatcher(None, tn, on).ratio()
        scored.append((score, label))
    if not scored:
        return None
    scored.sort(key=lambda item: item[0], reverse=True)
    if scored[0][0] < eff_threshold:
        return None
    if len(scored) > 1 and scored[0][0] - scored[1][0] < 1e-9:
        return None
    return scored[0][1]


def is_an_option(answer, qtype, options):
    """Guard preserving valid choice answers containing '、', '0'/'1', or '对'/'错' when matching an option (upstream #631)."""
    if qtype not in ('single', 'multiple') or not options:
        return False
    text = str(answer or '').strip()
    if not text:
        return False
    parsed = parse_options(options)
    if not parsed:
        return False
    # Multi-line answers are multiple answers, never a single option.
    if '\n' not in text and option_with_text(text, parsed, several=(qtype == 'multiple')) is not None:
        return True
    if qtype == 'single' and '、' in text:
        # Reject multiple single-char letters like "A、B" or "A、 B、C".
        pieces = [p.strip() for p in text.split('、')]
        if all(len(p) <= 1 for p in pieces):
            return False
        if not check_single(text.replace('、', '')):
            return False
        matched = _match_choices(text, {'type': 'single', 'options': options})
        return matched.answer is not None
    return False


def _match_text(text, options):
    # 1. Exact whole-option match (raw, radical+NFKC, trailing punct, own-line prefix).
    exact = option_with_text(text, options, several=False)
    if exact is not None:
        return exact
    normalized = _normalized(text)
    if not normalized:
        return None
    # Reject duplicate exact matches cleanly before similarity fallback.
    if sum(1 for _, value in options if _normalized(value) == normalized) > 1:
        return None
    # Formulas and image URLs require exact matches.
    if re.search(r'https?://|[+\-*/<>=!]', normalized):
        return None
    norm_t = normalize_text(text)
    is_pure_cjk = bool(norm_t and _CJK_ONLY_RE.fullmatch(norm_t))
    if is_pure_cjk and len(norm_t) >= 3:
        threshold = 0.75 if len(norm_t) <= 4 else 0.80
        scores = sorted(
            (
                (SequenceMatcher(None, norm_t, normalize_text(value)).ratio(), label)
                for label, value in options
                if _semantic_marks(text) == _semantic_marks(value) and normalize_text(value)
            ),
            reverse=True,
        )
    else:
        if len(normalized) < 10:
            return None
        threshold = 0.85
        scores = sorted(
            (
                (SequenceMatcher(None, normalized, _normalized(value)).ratio(), label)
                for label, value in options
                if _semantic_marks(text) == _semantic_marks(value)
            ),
            reverse=True,
        )
    if not scores or scores[0][0] < threshold:
        return None
    if len(scores) > 1 and scores[0][0] - scores[1][0] < 0.10:
        return None
    return scores[0][1]


def _order_labels(options, chosen):
    chosen_set = set(chosen)
    return ''.join(label for label, _ in options if label in chosen_set)


def _match_choices(text, question):
    options = parse_options(question.get('options'))
    if not options:
        return AnswerMatch(reason='invalid_options')
    kind = question.get('type')

    # Guard against ambiguous duplicate option text matching the entire answer.
    norm_full = _normalized(text)
    if norm_full and sum(1 for _, value in options if _normalized(value) == norm_full) > 1:
        return AnswerMatch(reason='ambiguous')

    # 1. Exact single-option match (raw text / own-line / option letter) BEFORE splitting or fuzzing.
    if kind == 'single':
        hit = exact_option(text, options, several=False)
        if hit is not None:
            return AnswerMatch(hit, 'exact')
    elif kind == 'multiple' and '\n' not in text:
        hit = exact_option(text, options, several=True)
        if hit is not None:
            return AnswerMatch(hit, 'exact')

    # 2. For multiple-choice, try separator-consistent exact full-option splits BEFORE split_answers.
    if kind == 'multiple':
        exact_multi = exact_options(text, options)
        if exact_multi:
            return AnswerMatch(_order_labels(options, exact_multi), 'exact_options')

    # 3. Compact letter-only format ("AC", "A,B,C", "答案：A、C").
    plain = _LEAD_ANSWER_RE.sub('', text).strip()
    if re.fullmatch(r'[A-Za-z](?:[A-Za-z]|[\s,，、#;；]+[A-Za-z])*', plain):
        letters = [ch.upper() for ch in re.findall('[A-Za-z]', plain)]
        available = {label for label, _ in options}
        if set(letters) <= available and (kind == 'multiple' or len(set(letters)) == 1):
            return AnswerMatch(_order_labels(options, letters), 'letters')

    # 4. General delimiter splitting + per-part matching.
    parts = split_answers(text, kind)
    available = {label for label, _ in options}
    if parts and all(part.upper() in available for part in parts):
        upper_parts = [part.upper() for part in parts]
        if kind == 'multiple' or len(set(upper_parts)) == 1:
            return AnswerMatch(_order_labels(options, upper_parts), 'letters')
    selected = [_match_text(part, options) for part in parts]
    if selected and not any(label is None for label in selected):
        if kind == 'single' and len(set(selected)) != 1:
            return AnswerMatch(reason='ambiguous')
        return AnswerMatch(_order_labels(options, selected), 'text')
    if len(parts) > 1 and not _STRONG_SPLIT_PATTERN.search(text):
        whole = _match_text(text, options)
        if whole is not None:
            return AnswerMatch(whole, 'text')
    return AnswerMatch(reason='ambiguous_or_unmatched')


def parse_matching_options(options):
    """Parse '第1组 <label> <text>' / '第2组 <label> <text>' matching option lines."""
    lines = options if isinstance(options, list) else str(options or '').splitlines()
    group1 = []
    group2 = []
    for raw in lines:
        m = re.fullmatch(r'\s*第([12])组\s+(\S+)\s+([\s\S]+?)\s*', str(raw))
        if not m:
            continue
        grp, label, text = m.groups()
        entry = {'label': label.rstrip('.．、:：'), 'value': label.rstrip('.．、:：'), 'text': text.strip()}
        if grp == '1':
            group1.append(entry)
        else:
            group2.append(entry)
    return group1, group2


_MATCHING_CHUNK_SPLIT_RE = re.compile(r'###|[;；\r\n,，、|]+')
_MATCHING_STRONG_CONN_PATTERN = r'(?:[:：]|={1,2}[>＞]?|-{2,3}[>＞]?|-[>＞]|[—–―－]{1,2}[>＞]?|[→⇒⟶➔➜➞➝])'
_MATCHING_ANY_CONN_PATTERN = r'(?:[:：]|={1,2}[>＞]?|-{1,3}[>＞]?|[—–―－]{1,2}[>＞]?|[→⇒⟶➔➜➞➝])'
_MATCHING_STRONG_CONN_RE = re.compile(r'\s*' + _MATCHING_STRONG_CONN_PATTERN + r'\s*')
_MATCHING_ANY_CONN_RE = re.compile(r'\s*' + _MATCHING_ANY_CONN_PATTERN + r'\s*')
_MATCHING_PAIR_TOKEN = r'[^\s:：=\-—–―－→⇒⟶➔➜➞➝>＞]+'
_MATCHING_TOKEN_PAIR_PATTERN = (
    r'(' + _MATCHING_PAIR_TOKEN + r')\s*' + _MATCHING_ANY_CONN_PATTERN + r'\s*(' + _MATCHING_PAIR_TOKEN + r')'
)
_MATCHING_TOKEN_PAIR_RE = re.compile(_MATCHING_TOKEN_PAIR_PATTERN)
_MATCHING_MULTI_PAIR_RE = re.compile(
    _MATCHING_TOKEN_PAIR_PATTERN + r'(?:\s+' + _MATCHING_TOKEN_PAIR_PATTERN + r')+'
)


def _clean_matching_side(value, *, is_right=False):
    cleaned = str(value or '').strip()
    if cleaned.startswith(('>', '＞')) or cleaned.endswith(('>', '＞')):
        return ''
    cleaned = cleaned.rstrip('.．、。' if is_right else '.．、')
    return cleaned.strip()


def _parse_matching_pairs(answer):
    """Parse matching pairs such as '1:G;2:A', '1->B\\n2->A', or '1—B；2—A' into ordered (left, right) tuples."""
    text = str(answer or '').strip()
    if not text:
        return []
    text = re.sub(r'^(?:答案|正确答案)\s*[:：]\s*', '', text).strip()
    chunks = [chunk.strip() for chunk in _MATCHING_CHUNK_SPLIT_RE.split(text) if chunk.strip()]
    pairs = []
    for raw_chunk in chunks:
        chunk = re.sub(r'^(?:[-*•·]\s+)', '', raw_chunk).strip()
        if not chunk:
            continue
        strong_hits = _MATCHING_STRONG_CONN_RE.findall(chunk)
        if len(strong_hits) == 1:
            parts = _MATCHING_STRONG_CONN_RE.split(chunk, maxsplit=1)
            left = _clean_matching_side(parts[0], is_right=False)
            right = _clean_matching_side(parts[1], is_right=True)
            if not left or not right:
                return []
            pairs.append((left, right))
            continue

        any_hits = _MATCHING_ANY_CONN_RE.findall(chunk)
        if len(any_hits) == 1:
            parts = _MATCHING_ANY_CONN_RE.split(chunk, maxsplit=1)
            left = _clean_matching_side(parts[0], is_right=False)
            right = _clean_matching_side(parts[1], is_right=True)
            if not left or not right:
                return []
            pairs.append((left, right))
            continue

        if len(any_hits) > 1 and _MATCHING_MULTI_PAIR_RE.fullmatch(chunk):
            for m in _MATCHING_TOKEN_PAIR_RE.finditer(chunk):
                left = _clean_matching_side(m.group(1), is_right=False)
                right = _clean_matching_side(m.group(2), is_right=True)
                if not left or not right:
                    return []
                pairs.append((left, right))
            continue

        return []
    return pairs


def _lookup_matching_item(raw_token, by_label, by_text):
    item = by_label.get(raw_token.upper()) or by_text.get(_normalized(raw_token))
    if item is not None:
        return item
    nfkc = unicodedata.normalize('NFKC', raw_token).strip()
    item = by_label.get(nfkc.upper()) or by_text.get(_normalized(nfkc))
    if item is not None:
        return item
    unwrapped = re.fullmatch(r'[\(（\[【]\s*(.+?)\s*[\)）\]】]', nfkc)
    if unwrapped:
        inner = unwrapped.group(1).strip()
        return by_label.get(inner.upper()) or by_text.get(_normalized(inner))
    return None


def _match_matching(text, question):
    pairs = _parse_matching_pairs(text)
    if not pairs:
        return AnswerMatch(reason='invalid_matching_format')

    meta = question.get('matchingMeta') if isinstance(question.get('matchingMeta'), dict) else None
    if meta and meta.get('group1') and meta.get('group2'):
        group1 = list(meta['group1'])
        group2 = list(meta['group2'])
        template = meta.get('template')
    else:
        group1, group2 = parse_matching_options(question.get('options'))
        template = None

    if not group1 or not group2:
        return AnswerMatch(reason='invalid_options')

    # Map display label (case-insensitive) and normalized text -> entry
    g1_by_label = {str(item['label']).strip().upper(): item for item in group1}
    g2_by_label = {str(item['label']).strip().upper(): item for item in group2}
    g1_by_text = {_normalized(str(item.get('text', ''))): item for item in group1 if str(item.get('text', '')).strip()}
    g2_by_text = {_normalized(str(item.get('text', ''))): item for item in group2 if str(item.get('text', '')).strip()}

    resolved = {}  # left display label -> (left_item, right_item)
    for raw_left, raw_right in pairs:
        left_item = _lookup_matching_item(raw_left, g1_by_label, g1_by_text)
        right_item = _lookup_matching_item(raw_right, g2_by_label, g2_by_text)
        if left_item is None or right_item is None:
            return AnswerMatch(reason='matching_item_not_found')
        left_label = str(left_item['label'])
        if left_label in resolved:
            return AnswerMatch(reason='duplicate_matching_left')
        resolved[left_label] = (left_item, right_item)

    if len(resolved) != len(group1):
        return AnswerMatch(reason='incomplete_matching')

    # Canonical display string ordered by group1 appearance
    canonical_pairs = []
    value_map = {}  # str(left internal value) -> str(right internal value)
    for left_item in group1:
        left_label = str(left_item['label'])
        _, right_item = resolved[left_label]
        canonical_pairs.append(f"{left_label}:{right_item['label']}")
        value_map[str(left_item.get('value', left_label))] = str(right_item.get('value', right_item['label']))

    # Serialize Chaoxing matching JSON array for answer{qid}
    serialized_items = []
    if isinstance(template, list) and template:
        for row in template:
            if not isinstance(row, dict) or 'name' not in row:
                continue
            name_val = row['name']
            key = str(name_val)
            serialized_items.append({'name': name_val, 'content': value_map.get(key, '')})
    if not serialized_items:
        for left_item in group1:
            raw_val = str(left_item.get('value', left_item['label']))
            name_val = int(raw_val) if raw_val.isdigit() else raw_val
            serialized_items.append({'name': name_val, 'content': value_map.get(raw_val, '')})
        serialized_items.sort(key=lambda item: (0, item['name']) if isinstance(item['name'], int) else (1, str(item['name'])))

    fields = {}
    qid = str(question.get('id', ''))
    if qid:
        fields[f'answer{qid}'] = json.dumps(serialized_items, ensure_ascii=False, separators=(',', ':'))

    return AnswerMatch(';'.join(canonical_pairs), 'matching', fields)


def match_answer(answer, question, true_list=(), false_list=()):
    text = str(answer or '').strip()
    if not text:
        return AnswerMatch(reason='empty')
    kind = question.get('type')
    if kind in ('single', 'multiple'):
        return _match_choices(text, question)
    if kind == 'judgement':
        value = check_judgement(text, true_list, false_list)
        return AnswerMatch('true' if value == 1 else 'false', 'judgement') if value != -1 else AnswerMatch(reason='unknown_judgement')
    if kind == 'matching':
        return _match_matching(text, question)
    if kind == 'completion':
        keys = completion_blank_keys(question)
        expected = len(keys) or expected_blank_count(question)
        if expected > 0:
            parts = split_answers(answer, kind, expected)
            if len(parts) != expected:
                return AnswerMatch(reason='blank_count_mismatch')
            fields = dict(zip(keys, parts)) if keys else {}
            return AnswerMatch(text, 'completion', fields)
    return AnswerMatch(text, 'text')
