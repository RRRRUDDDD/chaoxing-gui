export type QuestionTypeCode = 'single' | 'multiple' | 'judgement' | 'completion' | 'short';

export interface QuestionOptionItem<T extends string | number = string> {
  value: T;
  label: string;
}

export interface QuestionFolder {
  id: number;
  name: string;
  parentId?: number;
  questionCount: number;
}

export interface FolderTreeNode extends QuestionFolder {
  children: FolderTreeNode[];
}

export interface QuestionBankItem {
  id: number;
  question: string;
  options?: string;
  questionType: string;
  answer: string;
  explanation?: string;
  folderId: number;
  folderName?: string;
  isAi?: boolean;
  isPendingCorrection?: boolean;
  difficulty?: number;
  importance?: number;
  mastery?: number;
}

export interface QuestionEditorDraft {
  id: number | null;
  question: string;
  options?: string;
  questionType: string;
  answer: string;
  explanation?: string;
  folderId: number;
  folderName?: string;
  isAi?: boolean;
  isPendingCorrection?: boolean;
  difficulty?: number;
  importance?: number;
  mastery?: number;
}

export interface QuestionBankIntent {
  openTriage?: boolean;
  folderId?: number;
  keyword?: string;
}

export interface QuestionBankAskTutorPayload {
  id: string;
  type?: string;
  label: string;
  prompt: string;
}

export type QuestionBankToastType = 'info' | 'success' | 'error';

export interface QuestionBankWorkspaceStats {
  totalQuestions?: number;
  pendingCorrections?: number;
}

export type QuestionImportFormat = 'json' | 'csv';

export interface QuestionImportResult {
  imported?: number;
  skipped?: number;
}

export const QUESTION_TYPE_OPTIONS: QuestionOptionItem<QuestionTypeCode>[] = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

export const QUESTION_TYPE_LABELS: Record<string, string> = {
  single: '单选题',
  multiple: '多选题',
  judgement: '判断题',
  completion: '填空题',
  short: '简答题',
};

export function getQuestionTypeLabel(type?: string | null): string {
  if (!type) return '通用题';
  const key = String(type).trim().toLowerCase();
  return QUESTION_TYPE_LABELS[key] || type;
}

export const MASTERY_LABELS = ['未学习', '生疏', '熟悉', '已掌握'] as const;

export const MASTERY_OPTIONS: QuestionOptionItem<string>[] = [
  { value: 'all', label: '全部掌握度' },
  { value: '0', label: '0 · 未学习' },
  { value: '1', label: '1 · 生疏' },
  { value: '2', label: '2 · 熟悉' },
  { value: '3', label: '3 · 已掌握' },
];

export const DIFFICULTY_OPTIONS: QuestionOptionItem<number>[] = [
  { value: 0, label: '未设' },
  { value: 1, label: '简单' },
  { value: 2, label: '中等' },
  { value: 3, label: '困难' },
];

export const IMPORTANCE_OPTIONS: QuestionOptionItem<number>[] = [
  { value: 0, label: '未设' },
  { value: 1, label: '常规' },
  { value: 2, label: '重要' },
  { value: 3, label: '核心' },
];

export function getDifficultyLabel(level?: number | null): string {
  const safe = Number(level) || 0;
  return DIFFICULTY_OPTIONS.find((item) => item.value === safe)?.label || '';
}

export function getImportanceLabel(level?: number | null): string {
  const safe = Number(level) || 0;
  return IMPORTANCE_OPTIONS.find((item) => item.value === safe)?.label || '';
}

export function emptyQuestionForm(folderId = 0): QuestionEditorDraft {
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

export function buildFolderTree(folders: QuestionFolder[] = []): FolderTreeNode[] {
  const map = new Map<number, FolderTreeNode>();
  folders.forEach((f) => map.set(f.id, { ...f, children: [] }));
  const roots: FolderTreeNode[] = [];
  map.forEach((node) => {
    if (node.id !== 0 && node.parentId && map.has(node.parentId)) {
      map.get(node.parentId)?.children.push(node);
    } else {
      roots.push(node);
    }
  });
  return roots;
}

export function getFolderDescendantIds(folders: QuestionFolder[] = [], rootId: number): Set<number> {
  const childrenMap = new Map<number, number[]>();
  folders.forEach((f) => {
    const pid = Number(f.parentId || 0);
    const list = childrenMap.get(pid);
    if (list) list.push(f.id);
    else childrenMap.set(pid, [f.id]);
  });
  const blocked = new Set<number>([rootId]);
  const stack: number[] = [rootId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === undefined) continue;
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

export interface MasteryBarsProps {
  level?: number;
  showLabel?: boolean;
}

export function MasteryBars({ level = 0, showLabel = true }: MasteryBarsProps) {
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
