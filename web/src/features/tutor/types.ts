import type { AgentProgressSnapshot } from '../../api/aiApi';

export interface AttachedImage {
  id: string;
  name: string;
  dataUrl: string;
  sizeBytes: number;
}

export interface PrepareAttachedImagesOptions {
  maxImages?: number;
}

export interface PrepareAttachedImagesResult {
  added: AttachedImage[];
  error: string;
}

export interface SlashCommandItem {
  readonly cmd: string;
  readonly label: string;
  readonly description: string;
  readonly prompt: string;
}

export type QuestionType = 'single' | 'multiple' | 'judgement' | 'completion' | 'short';

export interface QuestionFormDraft {
  id: number | string | null;
  question: string;
  options: string;
  questionType: QuestionType;
  answer: string;
  explanation: string;
  folderId: number;
  isAi: boolean;
  isPendingCorrection: boolean;
  difficulty: number;
  importance: number;
  mastery: number;
}

export interface QuestionFolder {
  id: number;
  name: string;
  parentId?: number | null;
}

export interface QuickPrompt {
  title: string;
  text: string;
}

export interface ExportMarkdownResult {
  method: 'download' | 'clipboard' | 'memory';
  markdown: string;
  displayPath?: string;
}

export interface ChaoxingUserInfo {
  username?: string;
  password?: string;
  use_cookies?: boolean;
}

export interface ChaoxingAgentContext {
  userInfo?: ChaoxingUserInfo | null;
  activeTaskId?: string | null;
  taskStatus?: string | null;
}

export interface ChaoxingAgentPayload {
  username: string;
  password: string;
  use_cookies: boolean;
  activeTaskId: string | null;
  taskStatus: string | null;
}

export interface AiPlatformModel {
  id: string;
  modelId?: string;
  displayName?: string;
  enabled?: boolean;
}

export interface AiPlatformConfig {
  id: string;
  name?: string;
  displayName?: string;
  apiKey?: string;
  enabled?: boolean;
  models?: AiPlatformModel[];
}

export interface AiConfigLike {
  platforms?: AiPlatformConfig[];
}

export interface AvailableModelOption {
  id: string;
  label: string;
}

export interface TutorSubject {
  id: number | string;
  name: string;
}

export interface CopilotSourceChip {
  id: string;
  type?: string;
  label: string;
  payload?: unknown;
}

export interface MessageUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AgentToolCall {
  id?: string;
  name: string;
  label?: string;
  ok?: boolean;
  rejected?: boolean;
  summary?: string;
  durationMs?: number;
  arguments?: Record<string, unknown>;
  resultPreview?: string;
}

export interface AgentActiveTool {
  id?: string;
  name: string;
  label?: string;
}

export interface HighRiskApproval {
  approvalId: string;
  risk?: 'high' | 'medium' | 'low' | string;
  title?: string;
  label?: string;
  details?: string[];
}

export type AgentProgressPhase =
  | 'thinking'
  | 'running_tools'
  | 'waiting_approval'
  | 'streaming'
  | 'summarizing'
  | string;

export interface AgentLiveProgress extends AgentProgressSnapshot {
  runId?: string;
  step?: number;
  maxSteps?: number;
  phase?: AgentProgressPhase;
  activeTools?: AgentActiveTool[];
  toolCalls?: AgentToolCall[];
  pendingApproval?: HighRiskApproval | null;
  elapsedMs?: number;
}

export interface AgentChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  imageCount?: number;
  modelName?: string;
  durationMs?: number;
  reasoning?: string;
  usage?: MessageUsage;
  toolCalls?: AgentToolCall[];
  createdAt?: string;
}

export interface AgentChatSession {
  id: string;
  title: string;
  summary?: string;
  messages?: AgentChatMessage[];
  createdAt?: string;
  updatedAt?: string;
}

export interface AgentSessionsCache {
  items?: AgentChatSession[];
  [key: string]: unknown;
}

export interface AgentUiEffect {
  type: string;
  taskId?: string;
  task_id?: string;
  taskType?: string;
  task_type?: string;
  username?: string;
  message?: string;
  [key: string]: unknown;
}

export interface AgentChatResponse {
  session?: AgentChatSession;
  uiEffects?: AgentUiEffect[];
  effects?: AgentUiEffect[];
}

export type ReviewQuality = 'good' | 'fair' | 'poor';

export interface DueKnowledgeNode {
  nodeId: number | string;
  name: string;
  subjectName?: string;
  retentionPct?: number;
}

export interface RichCourseItem {
  courseId: string | number;
  title: string;
  teacher?: string;
}

export interface MatchedSessionItem {
  session: AgentChatSession;
  hitCount: number;
  snippet: string;
}

export interface SessionRecencyGroup {
  id: 'today' | 'week' | 'older';
  label: string;
  items: MatchedSessionItem[];
}

export interface DraftCommand {
  text: string;
  seq: number;
}

export interface SendMessageOverrides {
  regenerate?: boolean;
  truncateFromIndex?: number;
  fromComposer?: boolean;
  imagesOverride?: AttachedImage[];
  sessionId?: string;
  includeBank?: boolean;
  includeMistakes?: boolean;
  subjectId?: string;
  enableTools?: boolean;
}

export interface FailedChatInput {
  text: string;
  overrides: SendMessageOverrides;
}

export type ToastType = 'info' | 'success' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export type NotifyFn = (message: string, type?: ToastType, action?: ToastAction) => void;

export interface ChatNavigateOptions {
  state?: unknown;
  replace?: boolean;
}

export type ChatNavigateFn = (path: string, options?: ChatNavigateOptions) => void;

export type SwitchTabFn = (tab: string, state?: unknown) => void;

export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return fallback;
}

export function isCancelledError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { cancelled?: unknown; name?: unknown };
  return (
    Boolean(candidate.cancelled)
    || candidate.name === 'AbortError'
    || candidate.name === 'CanceledError'
  );
}
