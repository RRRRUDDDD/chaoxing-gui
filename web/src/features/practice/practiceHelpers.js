export const PRACTICE_MODES = [
  { value: 'smart', label: '智能薄弱' },
  { value: 'wrong', label: '错题专练' },
  { value: 'unmastered', label: '未掌握' },
  { value: 'random', label: '随机抽题' },
];

export const QUESTION_TYPE_OPTIONS = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

const QUESTION_TYPE_LABELS = {
  single: '单选题',
  multiple: '多选题',
  judgement: '判断题',
  completion: '填空题',
  short: '简答题',
};

export function getQuestionTypeLabel(type) {
  if (!type) return '通用题';
  const key = String(type).trim().toLowerCase();
  return QUESTION_TYPE_LABELS[key] || type;
}

export function parseOptionLines(optionsText) {
  return String(optionsText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function stripOptionPrefix(opt) {
  return String(opt || '').replace(/^[A-Za-z][.、．\s]+/, '').trim() || String(opt || '');
}

export function normalizeToken(str) {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, '');
}

export function isOptionInAnswer(optRaw, optStripped, idx, answerStr) {
  const tokens = String(answerStr || '')
    .split(/###|\n/)
    .map((t) => normalizeToken(t))
    .filter(Boolean);
  if (!tokens.length) return false;
  const letter = String.fromCharCode(65 + idx).toLowerCase();
  const nRaw = normalizeToken(optRaw);
  const nStripped = normalizeToken(optStripped);
  return tokens.some((t) => t === nStripped || t === nRaw || t === letter);
}

export function emptyRecord() {
  return {
    singleAnswer: '',
    multiAnswers: [],
    textAnswer: '',
    submitted: null,
    aiExplain: '',
  };
}
