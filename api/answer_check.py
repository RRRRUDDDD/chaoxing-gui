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
    if answer in true_list:
        return 1
    elif answer in false_list:
        return 0
    else:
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


def check_answer(answer, type, tiku):  # 只会写小杯代码，这里用个tiku感觉怪怪的，但先这么写着
    if type == 'single':
        if check_single(answer) and not _looks_like_judgement(answer, tiku):
            return True
    elif type == 'multiple':
        if check_multiple(answer) and not _looks_like_judgement(answer, tiku):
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


def split_answers(answer, kind='multiple', expected=None):
    if isinstance(answer, list):
        return [str(item).strip() for item in answer if item is not None and str(item).strip()]
    text = str(answer or '').strip()
    if not text:
        return []
    if kind not in ('multiple', 'completion'):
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
    if kind == 'multiple' and _WEAK_COMMA_PATTERN.search(text):
        parts = [part.strip() for part in _WEAK_COMMA_PATTERN.split(text) if part.strip()]
        if len(parts) > 1:
            return parts
    return [text]


def parse_options(options):
    lines = options if isinstance(options, list) else str(options or '').splitlines()
    parsed = []
    for line in lines:
        found = re.fullmatch(r'\s*([A-Z])(?:[.．、:：)）]\s*|\s+)(.+?)\s*', str(line))
        if not found:
            return []
        parsed.append(found.groups())
    if len({label for label, _ in parsed}) != len(parsed):
        return []
    return parsed


_VARIANT_CHAR_MAP = str.maketrans({
    '⻛': '风',
    '⻔': '门',
    '⻋': '车',
    '⻢': '马',
})


def _normalized(text):
    return re.sub(r'\s+', '', unicodedata.normalize('NFC', str(text or '').translate(_VARIANT_CHAR_MAP))).strip()


def _semantic_marks(text):
    return re.findall(r'不|非|无|未|错误|正确|不能|可以|\b(?:not|no|never)\b|\d+(?:\.\d+)?|[+\-*/<>=!]', text)


def _match_text(text, options):
    normalized = _normalized(text)
    exact = [label for label, value in options if _normalized(value) == normalized]
    if exact:
        return exact[0] if len(exact) == 1 else None
    # Short strings, formulas and image URLs require exact matches.
    if len(normalized) < 10 or re.search(r'https?://|[+\-*/<>=!]', normalized):
        return None
    scores = sorted(((SequenceMatcher(None, normalized, _normalized(value)).ratio(), label)
                     for label, value in options if _semantic_marks(text) == _semantic_marks(value)), reverse=True)
    if not scores or scores[0][0] < 0.85:
        return None
    if len(scores) > 1 and scores[0][0] - scores[1][0] < 0.10:
        return None
    return scores[0][1]


def _match_choices(text, question):
    options = parse_options(question.get('options'))
    if not options:
        return AnswerMatch(reason='invalid_options')
    exact = [label for label, value in options if _normalized(value) == _normalized(text)]
    if exact:
        return AnswerMatch(exact[0], 'exact') if len(exact) == 1 else AnswerMatch(reason='ambiguous')
    plain = re.sub(r'^(?:答案|正确答案)\s*[:：]\s*', '', text).strip()
    if re.fullmatch(r'[A-Z](?:[A-Z]|[\s,，、#;；]+[A-Z])*', plain):
        letters = re.findall('[A-Z]', plain)
        available = {label for label, _ in options}
        if set(letters) <= available and (question['type'] == 'multiple' or len(set(letters)) == 1):
            return AnswerMatch(''.join(label for label, _ in options if label in letters), 'letters')
    parts = split_answers(text, question['type'])
    available = {label for label, _ in options}
    if parts and all(part in available for part in parts):
        if question['type'] == 'multiple' or len(set(parts)) == 1:
            return AnswerMatch(''.join(label for label, _ in options if label in parts), 'letters')
    selected = [_match_text(part, options) for part in parts]
    if selected and not any(label is None for label in selected):
        if question['type'] == 'single' and len(set(selected)) != 1:
            return AnswerMatch(reason='ambiguous')
        return AnswerMatch(''.join(label for label, _ in options if label in selected), 'text')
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
        blank_fields = question.get('blankFields')
        if isinstance(blank_fields, list) and blank_fields:
            keys = [str(k) for k in blank_fields if str(k)]
        else:
            prefix = 'answer' + str(question.get('id', '')) + '_'
            keys = [key for key in question.get('answerField', {}) if key.startswith(prefix) and key[len(prefix):].isdigit()]
            keys.sort(key=lambda key: int(key[len(prefix):]))
        if keys:
            parts = split_answers(answer, kind, len(keys))
            if len(parts) != len(keys):
                return AnswerMatch(reason='blank_count_mismatch')
            return AnswerMatch(text, 'completion', dict(zip(keys, parts)))
    return AnswerMatch(text, 'text')
