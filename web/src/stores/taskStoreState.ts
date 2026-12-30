import { isTerminalStatus, type TaskLogEntry, type TaskStatus } from '../lib/taskPolling';

export const TASK_POLL_INTERVAL_MS = 2000;
export const TASK_CRUISE_INTERVAL_MS = 3000;
export const TASK_HIDDEN_INTERVAL_MS = 15000;
export const TASK_BACKOFF_STEPS_MS: readonly number[] = Object.freeze([2000, 4000, 8000, 15000]);
const RECENT_TASKS_LIMIT = 10;

export interface PendingFaceVerify {
  verify_id?: string;
  course_name?: string;
  chapter_name?: string;
  job_name?: string;
  qr_base64?: string;
  poll_count?: number;
  status?: string;
  message?: string;
  created_at?: number | string;
  expires_at?: number | string;
}

export interface PendingQuizReview {
  review_id?: string;
  course_name?: string;
  chapter_name?: string;
  title?: string;
  status?: string;
  work_id?: string;
  submit_mode?: string;
  updated_at?: number | string;
  cover_rate?: number;
  questions?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface CaptchaPrompt {
  captcha_id?: string;
  image_data_url?: string;
  mime_type?: string;
  reason?: string;
  course_title?: string;
  chapter_title?: string;
  attempt?: number;
  max_attempts?: number;
  expires_at?: number | string;
  status?: string;
  refresh_count?: number;
  [key: string]: unknown;
}

export interface ShutdownInfo {
  state?: string;
  remaining_seconds?: number;
  delay_seconds?: number;
  shutdown_at?: number;
  message?: string;
}

export interface CompletionStat {
  course_id: string;
  clazz_id: string;
  title: string;
  done_chapters: number;
  total_chapters: number;
  percent: number;
}

export interface ManualReviewTask {
  course_id: string;
  chapter_id: string;
  job_id: string;
  type: string;
  title: string;
  course_title: string;
  reason: string;
  status: string;
}

export type QuizPreviewStage = 'questions' | 'filled' | 'saved' | 'submitted' | 'failed';
export type QuizPreviewSource = 'tiku' | 'ai' | 'cache' | 'manual';

export interface VideoPreview {
  video_id: string;
  title: string;
  stream_url: string;
  mirrors: string[];
  position: number;
  duration: number;
  paused: boolean;
  updated_at: number | null;
}

export interface QuizPreviewQuestion {
  id: string;
  stem: string;
  type: string;
  answer: string;
  source: QuizPreviewSource;
}

export interface QuizPreview {
  title: string;
  stage: QuizPreviewStage;
  questions: QuizPreviewQuestion[];
  updated_at: number | null;
}

export interface LivePreview {
  video: VideoPreview | null;
  quiz: QuizPreview | null;
}

export interface TaskStats {
  completed_chapters?: number;
  total_chapters?: number;
  completed_jobs?: number;
  total_jobs?: number;
  failed_jobs?: number;
  skipped_jobs?: number;
  completed_videos?: number;
  completed_quizzes?: number;
  completed_documents?: number;
  elapsed_seconds?: number;
}

export interface TaskData {
  task_id?: string;
  task_type?: string;
  status?: TaskStatus;
  current_course?: string;
  current_chapter?: string;
  current_job?: string;
  message?: string;
  error?: string;
  progress?: number;
  total?: number;
  cancel_requested?: boolean;
  shutdown_on_complete?: boolean;
  shutdown?: ShutdownInfo | null;
  stats?: TaskStats;
  active_jobs?: Array<Record<string, unknown>>;
  tool_options?: Record<string, unknown>;
  tool?: Record<string, unknown>;
  pending_face_verify?: PendingFaceVerify | null;
  pending_quiz_review?: PendingQuizReview | null;
  captcha_prompt?: CaptchaPrompt | null;
  completion_stats?: CompletionStat[];
  manual_review_tasks?: ManualReviewTask[];
  live_preview?: LivePreview | null;
}

export interface TaskDetails {
  courses?: Array<Record<string, unknown>>;
  tool?: Record<string, unknown>;
  completion_stats?: CompletionStat[];
  manual_review_tasks?: ManualReviewTask[];
  live_preview?: LivePreview | null;
  captcha_prompt?: CaptchaPrompt | null;
  [key: string]: unknown;
}

export interface RecentTaskEntry {
  taskId: string;
  username: string | null;
  taskType: string | null;
  status: TaskStatus | null;
  updatedAt: number;
}

export interface RecentTaskUpsertInput {
  taskId: string;
  username?: string | null;
  taskType?: string | null;
  status?: TaskStatus | null;
}

export interface NormalizedUserCredentials {
  username: string;
  password: string;
  use_cookies: boolean;
}

export interface UserCredentialsInput {
  username?: string;
  password?: string;
  use_cookies?: boolean;
}

export interface TaskBaseState {
  taskId: string | null;
  username: string | null;
  taskType: string | null;
  status: TaskStatus | null;
  taskData: TaskData | null;
  details: TaskDetails | null;
  finalDetailsReady: boolean;
  finalLogsReady: boolean;
  logs: TaskLogEntry[];
  logCursor: number;
  logsTruncated: boolean;
  detailSubscribed: boolean;
  recovering: boolean;
  recoveryError: string;
  expiredTaskMessage: string;
  pollError: string;
  isOfflineRetrying: boolean;
  retryAttempt: number;
  minimizedFaceVerifyId: string | null;
  minimizedQuizReviewId: string | null;
  lastActiveCourse: string | null;
  recentTasks: RecentTaskEntry[];
  taskNotice: string;
  starting: boolean;
  startError: string;
  shutdownOnComplete: boolean;
  coursesDraft: object | null;
  stopping: boolean;
  stopError: string;
  cancellingShutdown: boolean;
  cancelShutdownError: string;
  submittingFaceVerify: boolean;
  faceVerifyError: string;
  submittingQuizReview: boolean;
  quizReviewError: string;
}

export interface TaskDerivedState {
  isRunning: boolean;
  isTerminal: boolean;
  pendingFaceVerify: PendingFaceVerify | null;
  pendingQuizReview: PendingQuizReview | null;
  scheduledShutdown: boolean;
}

export interface TaskCaptchaState {
  captchaPrompt: CaptchaPrompt | null;
  minimizedCaptchaId: string | null;
  submittingCaptcha: boolean;
  refreshingCaptcha: boolean;
  captchaError: string;
}

export interface TaskLivePreviewState {
  livePreview: LivePreview | null;
}

export type TaskCoreState = TaskBaseState & TaskDerivedState;
export type TaskFullDataState = TaskCoreState & TaskCaptchaState & TaskLivePreviewState;

export interface AttachTaskOptions {
  username?: string | null;
  taskType?: string | null;
  persist?: boolean;
  startPolling?: boolean;
  waitForDetailSubscription?: boolean;
  initialStatus?: TaskStatus;
}

export interface RecoverActiveTaskOptions {
  signal?: AbortSignal;
  taskId?: string | null;
  credentials?: UserCredentialsInput;
  waitForDetailSubscription?: boolean;
}

export interface RecoverActiveTaskResult {
  recovered: boolean;
  reason?: 'no_username' | 'storage_error' | 'none';
  aborted?: boolean;
  taskId?: string;
  status?: TaskStatus | null;
  expired?: boolean;
  message?: string;
  error?: string;
}

export interface AdoptExistingTaskOptions {
  resume?: boolean;
  persist?: boolean;
  signal?: AbortSignal;
  credentials?: UserCredentialsInput;
  waitForDetailSubscription?: boolean;
}

export interface SubmitQuizReviewDecisionInput {
  action?: string;
  editedAnswers?: Record<string, unknown>;
  saveCorrections?: boolean;
}

export interface SubmitCaptchaActionInput {
  action?: 'submit' | 'refresh' | 'skip' | string;
  code?: string;
}

export interface ExternalStopEffect {
  state?: string;
  status?: string;
}

export interface StartTaskSettings {
  task_type?: string;
  course_list?: string[];
  tool_options?: {
    urls?: string[];
    [key: string]: unknown;
  };
  shutdown_on_complete?: boolean;
  [key: string]: unknown;
}

export interface StartTaskOptions {
  waitForDetailSubscription?: boolean;
}

export interface StartTaskResult {
  ok: boolean;
  skipped?: boolean;
  aborted?: boolean;
  taskId?: string;
  adopted?: boolean;
  error?: string;
}

export interface TaskBaseActions {
  attachTask: (taskId: string, options?: AttachTaskOptions) => void;
  ensurePolling: () => void;
  setDetailSubscription: (subscribed: boolean) => void;
  recoverActiveTask: (
    usernameOrUser: string | UserCredentialsInput | null | undefined,
    options?: RecoverActiveTaskOptions,
  ) => Promise<RecoverActiveTaskResult>;
  adoptExistingTask: (
    existingTaskId: string,
    usernameOrUser: string | UserCredentialsInput | null | undefined,
    options?: AdoptExistingTaskOptions,
  ) => Promise<RecoverActiveTaskResult>;
  stopTask: () => Promise<void>;
  cancelShutdown: () => Promise<void>;
  submitFaceVerifyAction: (action?: string) => Promise<void>;
  submitQuizReviewDecision: (input?: SubmitQuizReviewDecisionInput) => Promise<void>;
  minimizeFaceVerify: () => void;
  restoreFaceVerify: () => void;
  minimizeQuizReview: () => void;
  restoreQuizReview: () => void;
  applyExternalStop: (effect?: ExternalStopEffect) => void;
  setShutdownOnComplete: (enabled: boolean) => void;
  setCoursesDraft: (draft: object | null) => void;
  clearStartError: () => void;
  setTaskNotice: (message: string) => void;
  startTask: (
    settings: StartTaskSettings,
    userInfo: UserCredentialsInput | null | undefined,
    options?: StartTaskOptions,
  ) => Promise<StartTaskResult>;
  abortInFlightForLogout: () => void;
  resetForLogout: () => void;
}

export interface TaskCaptchaActions {
  submitCaptchaAction: (input?: SubmitCaptchaActionInput) => Promise<void>;
  minimizeCaptcha: () => void;
  restoreCaptcha: () => void;
}

export type TaskStoreState = TaskFullDataState & TaskBaseActions & TaskCaptchaActions;

export type TaskStatePatch =
  | Partial<TaskFullDataState>
  | ((state: TaskStoreState) => Partial<TaskFullDataState> | null | undefined);

export interface ApiResponseEnvelope<T = unknown> {
  status?: boolean;
  msg?: string;
  data?: T;
  next_cursor?: number;
  truncated?: boolean;
}

// Derived selectors (pure functions, safe for Zustand selector hooks and getState)
export const selectIsTerminal = (state: Pick<TaskBaseState, 'status'>): boolean => (
  isTerminalStatus(state.status) || state.status === 'missing'
);

export const selectIsRunning = (state: Pick<TaskBaseState, 'taskId' | 'status'>): boolean => (
  Boolean(state.taskId) && !selectIsTerminal(state)
);

export const selectPendingFaceVerify = (
  state: Pick<TaskBaseState, 'status' | 'taskData'>,
): PendingFaceVerify | null => (
  !selectIsTerminal(state) && state.taskData?.pending_face_verify
    ? state.taskData.pending_face_verify
    : null
);

export const selectPendingQuizReview = (
  state: Pick<TaskBaseState, 'status' | 'taskData'>,
): PendingQuizReview | null => (
  !selectIsTerminal(state) && state.taskData?.pending_quiz_review
    ? state.taskData.pending_quiz_review
    : null
);

export const selectShutdownInfo = (
  state: Pick<TaskBaseState, 'status' | 'taskData'>,
): ShutdownInfo | null => (
  state.status !== 'missing' ? (state.taskData?.shutdown || null) : null
);

export const selectScheduledShutdown = (
  state: Pick<TaskBaseState, 'status' | 'taskData'>,
): boolean => (
  state.status !== 'missing' && state.taskData?.shutdown?.state === 'scheduled'
);

export const selectFaceVerifyOpen = (
  state: Pick<TaskBaseState, 'status' | 'taskData' | 'minimizedFaceVerifyId'>,
): boolean => {
  const pending = selectPendingFaceVerify(state);
  if (!pending) return false;
  return state.minimizedFaceVerifyId !== (pending.verify_id || 'pending');
};

export const selectQuizReviewOpen = (
  state: Pick<TaskBaseState, 'status' | 'taskData' | 'minimizedQuizReviewId'>,
): boolean => {
  const pending = selectPendingQuizReview(state);
  if (!pending) return false;
  return state.minimizedQuizReviewId !== (pending.review_id || 'pending');
};

export function isSameFaceVerify(
  prev: PendingFaceVerify | null | undefined,
  next: PendingFaceVerify | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.verify_id === next.verify_id
    && prev.course_name === next.course_name
    && prev.chapter_name === next.chapter_name
    && prev.job_name === next.job_name
    && prev.qr_base64 === next.qr_base64
    && prev.poll_count === next.poll_count
    && prev.status === next.status
    && prev.message === next.message
  );
}

export function isSameQuizReview(
  prev: PendingQuizReview | null | undefined,
  next: PendingQuizReview | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.review_id === next.review_id
    && prev.course_name === next.course_name
    && prev.chapter_name === next.chapter_name
    && prev.title === next.title
    && prev.status === next.status
    && prev.work_id === next.work_id
    && prev.submit_mode === next.submit_mode
    && prev.updated_at === next.updated_at
    && (prev.questions?.length ?? 0) === (next.questions?.length ?? 0)
  );
}

export function computeDerived(
  state: Pick<TaskBaseState, 'taskId' | 'status' | 'taskData'>,
  prevState: Pick<TaskDerivedState, 'pendingFaceVerify' | 'pendingQuizReview'> | null = null,
): TaskDerivedState {
  const isTerminal = selectIsTerminal(state);
  const isRunning = Boolean(state.taskId) && !isTerminal;
  const rawFaceVerify = !isTerminal && state.taskData?.pending_face_verify
    ? state.taskData.pending_face_verify
    : null;
  const rawQuizReview = !isTerminal && state.taskData?.pending_quiz_review
    ? state.taskData.pending_quiz_review
    : null;
  const pendingFaceVerify = isSameFaceVerify(prevState?.pendingFaceVerify, rawFaceVerify)
    ? (prevState?.pendingFaceVerify ?? rawFaceVerify)
    : rawFaceVerify;
  const pendingQuizReview = isSameQuizReview(prevState?.pendingQuizReview, rawQuizReview)
    ? (prevState?.pendingQuizReview ?? rawQuizReview)
    : rawQuizReview;
  const scheduledShutdown = state.status !== 'missing' && state.taskData?.shutdown?.state === 'scheduled';
  return {
    isRunning,
    isTerminal,
    pendingFaceVerify,
    pendingQuizReview,
    scheduledShutdown,
  };
}

export function createInitialTaskState(): TaskCoreState {
  const base: TaskBaseState = {
    taskId: null,
    username: null,
    taskType: null,
    status: null,
    taskData: null,
    details: null,
    finalDetailsReady: false,
    finalLogsReady: false,
    logs: [],
    logCursor: 0,
    logsTruncated: false,
    detailSubscribed: false,
    recovering: false,
    recoveryError: '',
    expiredTaskMessage: '',
    pollError: '',
    isOfflineRetrying: false,
    retryAttempt: 0,
    minimizedFaceVerifyId: null,
    minimizedQuizReviewId: null,
    lastActiveCourse: null,
    recentTasks: [],
    taskNotice: '',
    starting: false,
    startError: '',
    shutdownOnComplete: false,
    coursesDraft: null,
    stopping: false,
    stopError: '',
    cancellingShutdown: false,
    cancelShutdownError: '',
    submittingFaceVerify: false,
    faceVerifyError: '',
    submittingQuizReview: false,
    quizReviewError: '',
  };
  return { ...base, ...computeDerived(base) };
}

export function upsertRecentTask(
  recentTasks: readonly RecentTaskEntry[],
  entry: RecentTaskUpsertInput | null | undefined,
): RecentTaskEntry[] {
  if (!entry?.taskId) return [...recentTasks];
  const filtered = recentTasks.filter((item) => item.taskId !== entry.taskId);
  const existing = recentTasks.find((item) => item.taskId === entry.taskId);
  const merged: RecentTaskEntry = {
    taskId: entry.taskId,
    username: entry.username ?? existing?.username ?? null,
    taskType: entry.taskType ?? existing?.taskType ?? null,
    status: entry.status ?? existing?.status ?? null,
    updatedAt: Date.now(),
  };
  return [merged, ...filtered].slice(0, RECENT_TASKS_LIMIT);
}

export function responseBody<T = unknown>(
  response: { data?: ApiResponseEnvelope<T> } | null | undefined,
): ApiResponseEnvelope<T> {
  if (!response?.data?.status) {
    throw new Error(response?.data?.msg || '获取任务信息失败');
  }
  return response.data;
}

export function normalizeUserCredentials(
  usernameOrUser: string | UserCredentialsInput | null | undefined,
  explicitCredentials?: UserCredentialsInput | null,
): NormalizedUserCredentials {
  if (explicitCredentials && typeof explicitCredentials === 'object') {
    return {
      username: explicitCredentials.username || (typeof usernameOrUser === 'string' ? usernameOrUser : usernameOrUser?.username || ''),
      password: explicitCredentials.password || '',
      use_cookies: explicitCredentials.use_cookies !== false,
    };
  }
  if (usernameOrUser && typeof usernameOrUser === 'object') {
    return {
      username: usernameOrUser.username || '',
      password: usernameOrUser.password || '',
      use_cookies: usernameOrUser.use_cookies !== false,
    };
  }
  return {
    username: typeof usernameOrUser === 'string' ? usernameOrUser : '',
    password: '',
    use_cookies: true,
  };
}

export const isDocumentHidden = (): boolean => typeof document !== 'undefined' && document.hidden === true;
