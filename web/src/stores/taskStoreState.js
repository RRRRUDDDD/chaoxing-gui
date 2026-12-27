import { isTerminalStatus } from '../lib/taskPolling';

export const TASK_POLL_INTERVAL_MS = 2000;
export const TASK_CRUISE_INTERVAL_MS = 3000;
export const TASK_HIDDEN_INTERVAL_MS = 15000;
export const TASK_BACKOFF_STEPS_MS = Object.freeze([2000, 4000, 8000, 15000]);
const RECENT_TASKS_LIMIT = 10;

// Derived selectors (pure functions, safe for Zustand selector hooks and getState)
export const selectIsTerminal = (state) => isTerminalStatus(state.status) || state.status === 'missing';

export const selectIsRunning = (state) => Boolean(state.taskId) && !selectIsTerminal(state);

export const selectPendingFaceVerify = (state) => (
  !selectIsTerminal(state) && state.taskData?.pending_face_verify
    ? state.taskData.pending_face_verify
    : null
);

export const selectPendingQuizReview = (state) => (
  !selectIsTerminal(state) && state.taskData?.pending_quiz_review
    ? state.taskData.pending_quiz_review
    : null
);

export const selectShutdownInfo = (state) => (
  state.status !== 'missing' ? (state.taskData?.shutdown || null) : null
);

export const selectScheduledShutdown = (state) => (
  state.status !== 'missing' && state.taskData?.shutdown?.state === 'scheduled'
);

export const selectFaceVerifyOpen = (state) => {
  const pending = selectPendingFaceVerify(state);
  if (!pending) return false;
  return state.minimizedFaceVerifyId !== (pending.verify_id || 'pending');
};

export const selectQuizReviewOpen = (state) => {
  const pending = selectPendingQuizReview(state);
  if (!pending) return false;
  return state.minimizedQuizReviewId !== (pending.review_id || 'pending');
};

export function isSameFaceVerify(prev, next) {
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

export function isSameQuizReview(prev, next) {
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

export function computeDerived(state, prevState = null) {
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

export function createInitialTaskState() {
  const base = {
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

export function upsertRecentTask(recentTasks, entry) {
  if (!entry?.taskId) return recentTasks;
  const filtered = recentTasks.filter((item) => item.taskId !== entry.taskId);
  const existing = recentTasks.find((item) => item.taskId === entry.taskId);
  const merged = {
    taskId: entry.taskId,
    username: entry.username ?? existing?.username ?? null,
    taskType: entry.taskType ?? existing?.taskType ?? null,
    status: entry.status ?? existing?.status ?? null,
    updatedAt: Date.now(),
  };
  return [merged, ...filtered].slice(0, RECENT_TASKS_LIMIT);
}

export function responseBody(response) {
  if (!response?.data?.status) {
    throw new Error(response?.data?.msg || '获取任务信息失败');
  }
  return response.data;
}

export function normalizeUserCredentials(usernameOrUser, explicitCredentials) {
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

export const isDocumentHidden = () => typeof document !== 'undefined' && document.hidden === true;
