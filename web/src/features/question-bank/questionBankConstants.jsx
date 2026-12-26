export const QUESTION_TYPE_OPTIONS = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

export const QUESTION_TYPE_LABELS = {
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

export const MASTERY_LABELS = ['未学习', '生疏', '熟悉', '已掌握'];

export const MASTERY_OPTIONS = [
  { value: 'all', label: '全部掌握度' },
  { value: '0', label: '0 · 未学习' },
  { value: '1', label: '1 · 生疏' },
  { value: '2', label: '2 · 熟悉' },
  { value: '3', label: '3 · 已掌握' },
];

export const DIFFICULTY_OPTIONS = [
  { value: 0, label: '未设' },
  { value: 1, label: '简单' },
  { value: 2, label: '中等' },
  { value: 3, label: '困难' },
];

export const IMPORTANCE_OPTIONS = [
  { value: 0, label: '未设' },
  { value: 1, label: '常规' },
  { value: 2, label: '重要' },
  { value: 3, label: '核心' },
];

export function getDifficultyLabel(level) {
  const safe = Number(level) || 0;
  return DIFFICULTY_OPTIONS.find((item) => item.value === safe)?.label || '';
}

export function getImportanceLabel(level) {
  const safe = Number(level) || 0;
  return IMPORTANCE_OPTIONS.find((item) => item.value === safe)?.label || '';
}

export function emptyQuestionForm(folderId = 0) {
  return {
    id: null,
    question: '',
    options: '',
    questionType: 'single',
    answer: '',
    explanation: '',
    folderId,
    isAi: false,
    isPendingCorrection: false,
    difficulty: 0,
    importance: 0,
    mastery: 0,
  };
}

export function buildFolderTree(folders = []) {
  const map = new Map();
  folders.forEach((f) => map.set(f.id, { ...f, children: [] }));
  const roots = [];
  map.forEach((node) => {
    if (node.id !== 0 && node.parentId && map.has(node.parentId)) {
      map.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  });
  return roots;
}

export function getFolderDescendantIds(folders = [], rootId) {
  const childrenMap = new Map();
  folders.forEach((f) => {
    const pid = Number(f.parentId || 0);
    if (!childrenMap.has(pid)) childrenMap.set(pid, []);
    childrenMap.get(pid).push(f.id);
  });
  const blocked = new Set([rootId]);
  const stack = [rootId];
  while (stack.length) {
    const cur = stack.pop();
    const children = childrenMap.get(cur) || [];
    for (const cid of children) {
      if (!blocked.has(cid)) {
        blocked.add(cid);
        stack.push(cid);
      }
    }
  }
  return blocked;
}

export function MasteryBars({ level = 0, showLabel = true }) {
  const safe = Math.max(0, Math.min(3, Number(level) || 0));
  const barColor = safe >= 3
    ? 'bg-tertiary'
    : safe === 2
      ? 'bg-primary'
      : safe === 1
        ? 'bg-warning'
        : 'bg-outline-variant';

  return (
    <span
      className="inline-flex items-center gap-1.5 text-[11px] text-on-surface-variant"
      title={`掌握度 ${safe}/3（${MASTERY_LABELS[safe]}）`}
    >
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {[1, 2, 3].map((idx) => (
          <span
            key={idx}
            className={`h-1.5 w-3 rounded-full transition-colors ${idx <= safe ? barColor : 'bg-outline-variant'}`}
          />
        ))}
      </span>
      {showLabel && <span className="tnum">{MASTERY_LABELS[safe]}</span>}
    </span>
  );
}
