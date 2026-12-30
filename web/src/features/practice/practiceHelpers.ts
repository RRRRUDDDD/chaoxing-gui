export type PracticeMode = 'smart' | 'wrong' | 'unmastered' | 'random';

export type QuestionTypeValue = 'single' | 'multiple' | 'judgement' | 'completion' | 'short';

export interface PracticeSelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface PracticeFolderItem {
  id: number;
  name: string;
  parentId?: number;
  questionCount: number;
}

export interface PracticeQuestionItem {
  id: number;
  question: string;
  options?: string;
  questionType?: string;
  answer?: string;
  explanation?: string;
  folderId?: number;
  folderName?: string;
  mastery?: number;
  wrongCount?: number;
  isPendingCorrection?: boolean;
}

export interface PracticeSubmitResult {
  isCorrect: boolean;
  correctAnswer: string;
  explanation?: string;
}

export interface PracticeRecord {
  singleAnswer: string;
  multiAnswers: string[];
  textAnswer: string;
  submitted: PracticeSubmitResult | null;
  aiExplain: string;
}

export interface PracticeHistoryItem {
  id: number | string;
  question: string;
  userAnswer: string;
  correctAnswer: string;
  isCorrect: boolean;
}

export interface PracticeHistoryData {
  total: number;
  correct: number;
  accuracy: number;
  items: PracticeHistoryItem[];
}

export interface PracticeGraphNodeInfo {
  nodeId: number;
  nodeName: string;
  subjectId?: number;
  subjectName: string;
  retention: number;
}

export interface PracticeSessionScore {
  correct: number;
  wrong: number;
  answered: number;
}

export interface PracticeIntent {
  folderId?: number | string;
  mode?: string;
  questionType?: string;
  linkedQuestionIds?: number[];
  nodeName?: string;
}

export interface PracticeAskTutorPayload {
  id: string;
  label: string;
  prompt: string;
}

export type PracticeToastType = 'info' | 'success' | 'error';

export interface PracticeWorkspaceStats {
  totalQuestions?: number;
  pendingCorrections?: number;
}

export const PRACTICE_MODES: PracticeSelectOption<PracticeMode>[] = [
  { value: 'smart', label: '智能薄弱' },
  { value: 'wrong', label: '错题专练' },
  { value: 'unmastered', label: '未掌握' },
  { value: 'random', label: '随机抽题' },
];

export const QUESTION_TYPE_OPTIONS: PracticeSelectOption<QuestionTypeValue>[] = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

const QUESTION_TYPE_LABELS: Record<string, string> = {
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

export function parseOptionLines(optionsText?: string | null): string[] {
  return String(optionsText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function stripOptionPrefix(opt?: string | null): string {
  return String(opt || '').replace(/^[A-Za-z][.、．\s]+/, '').trim() || String(opt || '');
}

export function normalizeToken(str?: string | null): string {
  return String(str || '').trim().toLowerCase().replace(/\s+/g, '');
}

export function isOptionInAnswer(
  optRaw: string,
  optStripped: string,
  idx: number,
  answerStr?: string | null,
): boolean {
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

export function emptyRecord(): PracticeRecord {
  return {
    singleAnswer: '',
    multiAnswers: [],
    textAnswer: '',
    submitted: null,
    aiExplain: '',
  };
}
