import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { appendLogPage, isTerminalStatus, LOG_LIMIT, type TaskLogEntry } from '../lib/taskPolling';
import {
  isDocumentHidden,
  isSameFaceVerify,
  isSameQuizReview,
  responseBody,
  TASK_BACKOFF_STEPS_MS,
  TASK_CRUISE_INTERVAL_MS,
  TASK_HIDDEN_INTERVAL_MS,
  TASK_POLL_INTERVAL_MS,
  upsertRecentTask,
  type ApiResponseEnvelope,
  type CaptchaPrompt,
  type CompletionStat,
  type LivePreview,
  type ManualReviewTask,
  type QuizPreview,
  type QuizPreviewQuestion,
  type QuizPreviewSource,
  type QuizPreviewStage,
  type RecoverActiveTaskResult,
  type TaskData,
  type TaskDetails,
  type TaskStatePatch,
  type TaskStoreState,
  type VideoPreview,
} from './taskStoreState';

export interface TaskActionControllers {
  start: AbortController | null;
  stop: AbortController | null;
  cancelShutdown: AbortController | null;
  faceVerify: AbortController | null;
  quizReview: AbortController | null;
  captcha: AbortController | null;
}

export interface TaskRuntime {
  generation: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollInFlight: boolean;
  pollStartedAt: number;
  pollController: AbortController | null;
  resyncDetailsAfterRound: boolean;
  detailSeenForGeneration: boolean;
  listenersAttached: boolean;
  recoveryController: AbortController | null;
  recoveryPromise: Promise<RecoverActiveTaskResult> | null;
  recoveryKey: string | null;
  actionControllers: TaskActionControllers;
  starting: boolean;
}

export interface PollingEngineDeps {
  runtime: TaskRuntime;
  get: () => TaskStoreState;
  patchState: (updater: TaskStatePatch) => void;
}

export interface PollingEngine {
  attachEnvironmentListeners: () => void;
  detachEnvironmentListeners: () => void;
  stopPollingLoop: (options?: { keepListeners?: boolean }) => void;
  needsPolling: (state: TaskStoreState) => boolean;
  computeNextDelay: (state: TaskStoreState) => number;
  scheduleNextPoll: (generation: number) => void;
  markTaskMissing: (generation?: number) => void;
  runPollRound: (generation: number) => Promise<void>;
}

interface HttpErrorLike {
  message?: string;
  response?: {
    status?: number;
    data?: {
      msg?: string;
    };
  };
}

function asHttpError(error: unknown): HttpErrorLike | null {
  return error && typeof error === 'object' ? (error as HttpErrorLike) : null;
}

export function normalizeCompletionStats(raw: unknown): CompletionStat[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => {
      const totalChapters = Math.max(0, Number(item.total_chapters) || 0);
      const doneChapters = Math.max(0, Number(item.done_chapters) || 0);
      const rawPercent = Number(item.percent);
      const fallbackPercent = totalChapters > 0 ? Math.round((doneChapters / totalChapters) * 100) : 0;
      const percent = Number.isFinite(rawPercent)
        ? Math.min(100, Math.max(0, Math.round(rawPercent)))
        : Math.min(100, Math.max(0, fallbackPercent));
      const courseId = String(item.course_id ?? '');
      return {
        course_id: courseId,
        clazz_id: String(item.clazz_id ?? ''),
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : (courseId || '未命名课程'),
        done_chapters: doneChapters,
        total_chapters: totalChapters,
        percent,
      };
    });
}

export function normalizeManualReviewTasks(raw: unknown): ManualReviewTask[] | null {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      course_id: String(item.course_id ?? ''),
      chapter_id: String(item.chapter_id ?? ''),
      job_id: String(item.job_id ?? ''),
      type: String(item.type ?? ''),
      title: typeof item.title === 'string' ? item.title : '',
      course_title: typeof item.course_title === 'string' ? item.course_title : '',
      reason: typeof item.reason === 'string' ? item.reason : '',
      status: typeof item.status === 'string' && item.status.trim() ? item.status.trim() : 'manual_required',
    }));
}

const VALID_QUIZ_PREVIEW_STAGES = new Set<string>(['questions', 'filled', 'saved', 'submitted', 'failed']);
const VALID_QUIZ_PREVIEW_SOURCES = new Set<string>(['tiku', 'ai', 'cache', 'manual']);

export function normalizeLivePreview(raw: unknown): LivePreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawVideo = obj.video && typeof obj.video === 'object' ? (obj.video as Record<string, unknown>) : null;
  const rawQuiz = obj.quiz && typeof obj.quiz === 'object' ? (obj.quiz as Record<string, unknown>) : null;

  const video: VideoPreview | null = rawVideo
    ? {
      video_id: String(rawVideo.video_id ?? ''),
      title: typeof rawVideo.title === 'string' ? rawVideo.title : '',
      stream_url: typeof rawVideo.stream_url === 'string' ? rawVideo.stream_url : '',
      mirrors: Array.isArray(rawVideo.mirrors)
        ? rawVideo.mirrors.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [],
      position: Number.isFinite(Number(rawVideo.position)) ? Math.max(0, Number(rawVideo.position)) : 0,
      duration: Number.isFinite(Number(rawVideo.duration)) ? Math.max(0, Number(rawVideo.duration)) : 0,
      paused: Boolean(rawVideo.paused),
      updated_at: Number.isFinite(Number(rawVideo.updated_at)) ? Number(rawVideo.updated_at) : null,
    }
    : null;

  const rawStage = typeof rawQuiz?.stage === 'string' ? rawQuiz.stage.trim().toLowerCase() : '';
  const quiz: QuizPreview | null = rawQuiz && VALID_QUIZ_PREVIEW_STAGES.has(rawStage)
    ? {
      title: typeof rawQuiz.title === 'string' ? rawQuiz.title : '',
      stage: rawStage as QuizPreviewStage,
      questions: Array.isArray(rawQuiz.questions)
        ? rawQuiz.questions
          .filter((q): q is Record<string, unknown> => Boolean(q) && typeof q === 'object')
          .map((q): QuizPreviewQuestion => {
            const rawSource = typeof q.source === 'string' ? q.source.trim().toLowerCase() : '';
            return {
              id: String(q.id ?? ''),
              stem: typeof q.stem === 'string' ? q.stem : (typeof q.title === 'string' ? q.title : ''),
              type: typeof q.type === 'string' ? q.type : '',
              answer: typeof q.answer === 'string' ? q.answer : '',
              source: (VALID_QUIZ_PREVIEW_SOURCES.has(rawSource) ? rawSource : 'manual') as QuizPreviewSource,
            };
          })
        : [],
      updated_at: Number.isFinite(Number(rawQuiz.updated_at)) ? Number(rawQuiz.updated_at) : null,
    }
    : null;

  return { video, quiz };
}

function isSameVideoPreview(
  prev: VideoPreview | null | undefined,
  next: VideoPreview | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (
    prev.video_id !== next.video_id
    || prev.title !== next.title
    || prev.stream_url !== next.stream_url
    || prev.position !== next.position
    || prev.duration !== next.duration
    || prev.paused !== next.paused
    || prev.updated_at !== next.updated_at
  ) {
    return false;
  }
  const prevMirrors = Array.isArray(prev.mirrors) ? prev.mirrors : [];
  const nextMirrors = Array.isArray(next.mirrors) ? next.mirrors : [];
  if (prevMirrors.length !== nextMirrors.length) return false;
  for (let i = 0; i < prevMirrors.length; i += 1) {
    if (prevMirrors[i] !== nextMirrors[i]) return false;
  }
  return true;
}

function isSameQuizPreview(
  prev: QuizPreview | null | undefined,
  next: QuizPreview | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (
    prev.title !== next.title
    || prev.stage !== next.stage
    || prev.updated_at !== next.updated_at
  ) {
    return false;
  }
  const prevQ = Array.isArray(prev.questions) ? prev.questions : [];
  const nextQ = Array.isArray(next.questions) ? next.questions : [];
  if (prevQ.length !== nextQ.length) return false;
  for (let i = 0; i < prevQ.length; i += 1) {
    if (
      prevQ[i].id !== nextQ[i].id
      || prevQ[i].stem !== nextQ[i].stem
      || prevQ[i].type !== nextQ[i].type
      || prevQ[i].answer !== nextQ[i].answer
      || prevQ[i].source !== nextQ[i].source
    ) {
      return false;
    }
  }
  return true;
}

export function isSameLivePreview(
  prev: LivePreview | null | undefined,
  next: LivePreview | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return isSameVideoPreview(prev.video, next.video) && isSameQuizPreview(prev.quiz, next.quiz);
}

export function isSameCaptchaPrompt(
  prev: CaptchaPrompt | null | undefined,
  next: CaptchaPrompt | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.captcha_id === next.captcha_id
    && prev.image_data_url === next.image_data_url
    && prev.mime_type === next.mime_type
    && prev.reason === next.reason
    && prev.course_title === next.course_title
    && prev.chapter_title === next.chapter_title
    && prev.attempt === next.attempt
    && prev.max_attempts === next.max_attempts
    && prev.expires_at === next.expires_at
    && prev.status === next.status
    && prev.refresh_count === next.refresh_count
  );
}

export function createTaskRuntime(): TaskRuntime {
  return {
    generation: 0,
    pollTimer: null,
    pollInFlight: false,
    pollStartedAt: 0,
    pollController: null,
    resyncDetailsAfterRound: false,
    detailSeenForGeneration: false,
    listenersAttached: false,
    recoveryController: null,
    recoveryPromise: null,
    recoveryKey: null,
    actionControllers: {
      start: null,
      stop: null,
      cancelShutdown: null,
      faceVerify: null,
      quizReview: null,
      captcha: null,
    },
    starting: false,
  };
}

export function clearPollTimer(runtime: TaskRuntime): void {
  if (runtime.pollTimer !== null) {
    clearTimeout(runtime.pollTimer);
    runtime.pollTimer = null;
  }
}

export function abortController(ctrl: AbortController | null | undefined): void {
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort();
  }
}

export function abortAllActionControllers(runtime: TaskRuntime): void {
  for (const key of Object.keys(runtime.actionControllers) as Array<keyof TaskActionControllers>) {
    abortController(runtime.actionControllers[key]);
    runtime.actionControllers[key] = null;
  }
}

const POLL_REQUEST_TIMEOUT_MS = 9000;
const STALE_INFLIGHT_RESUME_MS = 3000;

export function createPollingEngine({ runtime, get, patchState }: PollingEngineDeps): PollingEngine {
  const detachEnvironmentListeners = () => {
    if (!runtime.listenersAttached) return;
    runtime.listenersAttached = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('pageshow', handlePageShow);
    }
  };

  const attachEnvironmentListeners = () => {
    if (runtime.listenersAttached) return;
    runtime.listenersAttached = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('pageshow', handlePageShow);
    }
  };

  const stopPollingLoop = ({ keepListeners = false }: { keepListeners?: boolean } = {}) => {
    clearPollTimer(runtime);
    abortController(runtime.pollController);
    runtime.pollController = null;
    runtime.pollInFlight = false;
    runtime.pollStartedAt = 0;
    runtime.resyncDetailsAfterRound = false;
    if (!keepListeners) {
      detachEnvironmentListeners();
    }
  };

  const needsPolling = (state: TaskStoreState): boolean => {
    if (!state.taskId || state.recovering || state.recoveryError || state.status === 'missing') {
      return false;
    }
    if (!isTerminalStatus(state.status)) return true;
    // Two-stage terminal fence: terminal status still requires both final details
    // and final logs to succeed whenever detailSubscribed is active.
    return state.detailSubscribed && (!state.finalDetailsReady || !state.finalLogsReady);
  };

  const computeNextDelay = (state: TaskStoreState): number => {
    if (state.isOfflineRetrying && state.retryAttempt > 0) {
      const idx = Math.min(state.retryAttempt - 1, TASK_BACKOFF_STEPS_MS.length - 1);
      const backoff = TASK_BACKOFF_STEPS_MS[idx];
      return isDocumentHidden() ? Math.max(backoff, TASK_HIDDEN_INTERVAL_MS) : backoff;
    }
    if (isDocumentHidden()) return TASK_HIDDEN_INTERVAL_MS;
    return state.detailSubscribed ? TASK_POLL_INTERVAL_MS : TASK_CRUISE_INTERVAL_MS;
  };

  const scheduleNextPoll = (generation: number) => {
    clearPollTimer(runtime);
    if (generation !== runtime.generation || runtime.pollInFlight) return;
    const state = get();
    if (!needsPolling(state)) {
      detachEnvironmentListeners();
      return;
    }
    attachEnvironmentListeners();
    const delay = computeNextDelay(state);
    runtime.pollTimer = setTimeout(() => {
      runtime.pollTimer = null;
      void runPollRound(generation);
    }, delay);
  };

  const markTaskMissing = (generation?: number) => {
    if (generation !== undefined && generation !== runtime.generation) return;
    stopPollingLoop();
    const currentId = get().taskId;
    patchState((state) => ({
      status: 'missing',
      taskData: state.taskData ? { ...state.taskData, status: 'missing', shutdown: null } : null,
      pollError: '',
      isOfflineRetrying: false,
      retryAttempt: 0,
      cancelShutdownError: '',
      minimizedFaceVerifyId: null,
      minimizedQuizReviewId: null,
      minimizedCaptchaId: null,
      captchaError: '',
      livePreview: null,
      recentTasks: currentId
        ? upsertRecentTask(state.recentTasks, { taskId: currentId, status: 'missing' })
        : state.recentTasks,
    }));
    sessionStore.rememberTask(null).catch(() => {});
  };

  const runPollRound = async (generation: number): Promise<void> => {
    if (generation !== runtime.generation || runtime.pollInFlight) return;
    const initial = get();
    if (!needsPolling(initial) || !initial.taskId) {
      detachEnvironmentListeners();
      return;
    }

    clearPollTimer(runtime);
    attachEnvironmentListeners();
    const controller = new AbortController();
    runtime.pollController = controller;
    runtime.pollInFlight = true;
    runtime.pollStartedAt = Date.now();
    runtime.resyncDetailsAfterRound = false;

    const { signal } = controller;
    const taskId = initial.taskId;
    const taskPath = `/task/${encodeURIComponent(taskId)}`;
    const includeDetailsAtStart = initial.detailSubscribed;
    let shouldStopAfterRound = false;
    let triggerAutoRecover = false;

    try {
      const statusBody = responseBody<TaskData>(await api.get<ApiResponseEnvelope<TaskData>>(taskPath, {
        signal,
        timeout: POLL_REQUEST_TIMEOUT_MS,
      }));
      if (signal.aborted || generation !== runtime.generation) return;
      const statusData: TaskData = statusBody.data || {};
      const nextStatus = statusData.status ?? null;
      const terminal = isTerminalStatus(nextStatus);
      const nextTaskType = statusData.task_type || get().taskType;
      const nextActiveCourse = statusData.current_course || get().lastActiveCourse;

      patchState((state) => {
        const stableStatusData: TaskData = { ...statusData };
        const normalizedStats = normalizeCompletionStats(statusData.completion_stats);
        if (normalizedStats !== null) {
          stableStatusData.completion_stats = normalizedStats;
        }
        const normalizedReviews = normalizeManualReviewTasks(statusData.manual_review_tasks);
        if (normalizedReviews !== null) {
          stableStatusData.manual_review_tasks = normalizedReviews;
        }
        const normalizedLivePreview = normalizeLivePreview(statusData.live_preview);
        if (normalizedLivePreview !== null) {
          stableStatusData.live_preview = isSameLivePreview(state.livePreview, normalizedLivePreview)
            ? state.livePreview
            : normalizedLivePreview;
        }
        if (isSameFaceVerify(state.pendingFaceVerify, stableStatusData.pending_face_verify)) {
          stableStatusData.pending_face_verify = state.pendingFaceVerify;
        }
        if (isSameQuizReview(state.pendingQuizReview, stableStatusData.pending_quiz_review)) {
          stableStatusData.pending_quiz_review = state.pendingQuizReview;
        }
        if (isSameCaptchaPrompt(state.captchaPrompt, stableStatusData.captcha_prompt)) {
          stableStatusData.captcha_prompt = state.captchaPrompt;
        }
        return {
          status: nextStatus,
          taskType: nextTaskType,
          taskData: stableStatusData,
          lastActiveCourse: nextActiveCourse,
          // Reset terminal readiness flags if status is non-terminal; keep existing values on terminal
          // until both details and logs fetches explicitly complete.
          finalDetailsReady: terminal ? state.finalDetailsReady : false,
          finalLogsReady: terminal ? state.finalLogsReady : false,
          cancelShutdownError: stableStatusData.shutdown?.state !== 'scheduled' ? '' : state.cancelShutdownError,
          recentTasks: upsertRecentTask(state.recentTasks, {
            taskId,
            username: state.username,
            taskType: nextTaskType,
            status: nextStatus,
          }),
        };
      });

      if (nextStatus === 'interrupted' && !runtime.recoveryController && get().username) {
        triggerAutoRecover = true;
      }

      const fetchDetailsNow = includeDetailsAtStart || get().detailSubscribed;
      let roundSucceeded = true;

      if (fetchDetailsNow) {
        runtime.resyncDetailsAfterRound = false;
        const cursorBefore = get().logCursor;
        const results = await Promise.allSettled([
          api.get<ApiResponseEnvelope<TaskDetails>>(`${taskPath}/details`, {
            signal,
            timeout: POLL_REQUEST_TIMEOUT_MS,
          }).then(responseBody),
          api.get<ApiResponseEnvelope<TaskLogEntry[]>>(`/logs/${encodeURIComponent(taskId)}`, {
            signal,
            timeout: POLL_REQUEST_TIMEOUT_MS,
            params: { after: cursorBefore },
          }).then(responseBody),
        ]);
        if (signal.aborted || generation !== runtime.generation) return;

        if (results.some((r) => r.status === 'rejected' && asHttpError(r.reason)?.response?.status === 404)) {
          markTaskMissing(generation);
          return;
        }

        const detailsResult = results[0];
        const logsResult = results[1];

        if (detailsResult.status === 'fulfilled') {
          const rawDetails = (detailsResult.value.data ?? null) as TaskDetails | null;
          const detailCompletionStats = rawDetails && typeof rawDetails === 'object'
            ? normalizeCompletionStats(rawDetails.completion_stats)
            : null;
          const detailManualReviews = rawDetails && typeof rawDetails === 'object'
            ? normalizeManualReviewTasks(rawDetails.manual_review_tasks)
            : null;
          const detailCaptchaPrompt = rawDetails && typeof rawDetails === 'object'
            && Object.prototype.hasOwnProperty.call(rawDetails, 'captcha_prompt')
            ? (rawDetails.captcha_prompt || null)
            : undefined;
          const detailLivePreview = rawDetails && typeof rawDetails === 'object'
            ? normalizeLivePreview(rawDetails.live_preview)
            : null;
          const nextDetails: TaskDetails | null = rawDetails && (
            detailCompletionStats !== null
            || detailManualReviews !== null
            || detailLivePreview !== null
          )
            ? {
              ...rawDetails,
              ...(detailCompletionStats !== null ? { completion_stats: detailCompletionStats } : {}),
              ...(detailManualReviews !== null ? { manual_review_tasks: detailManualReviews } : {}),
              ...(detailLivePreview !== null ? { live_preview: detailLivePreview } : {}),
            }
            : rawDetails;
          patchState((state) => {
            const stableDetailPreview = detailLivePreview !== null
              ? (isSameLivePreview(state.livePreview, detailLivePreview) ? state.livePreview : detailLivePreview)
              : null;
            const shouldSyncCaptcha = (
              detailCaptchaPrompt !== undefined
              && state.taskData
              && !Object.prototype.hasOwnProperty.call(state.taskData, 'captcha_prompt')
            );
            const nextTaskData = (
              state.taskData
              && (
                detailCompletionStats !== null
                || detailManualReviews !== null
                || stableDetailPreview !== null
                || shouldSyncCaptcha
              )
            )
              ? {
                ...state.taskData,
                ...(detailCompletionStats !== null ? { completion_stats: detailCompletionStats } : {}),
                ...(detailManualReviews !== null ? { manual_review_tasks: detailManualReviews } : {}),
                ...(stableDetailPreview !== null ? { live_preview: stableDetailPreview } : {}),
                ...(shouldSyncCaptcha ? { captcha_prompt: detailCaptchaPrompt } : {}),
              }
              : state.taskData;
            return {
              details: nextDetails,
              taskData: nextTaskData,
              finalDetailsReady: terminal,
            };
          });
        }

        if (logsResult.status === 'fulfilled') {
          patchState((state) => {
            const appended = appendLogPage(
              { logs: state.logs, cursor: state.logCursor, truncated: state.logsTruncated },
              logsResult.value,
              LOG_LIMIT,
            );
            return {
              logs: appended.logs,
              logCursor: appended.cursor,
              logsTruncated: appended.truncated,
              finalLogsReady: terminal,
            };
          });
        }

        const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failure) {
          roundSucceeded = false;
          throw failure.reason;
        }
      }

      if (roundSucceeded) {
        patchState({
          pollError: '',
          isOfflineRetrying: false,
          retryAttempt: 0,
        });
        if (terminal) {
          // Stop only if we are not subscribed to details, OR both final details and final logs succeeded.
          shouldStopAfterRound = !get().detailSubscribed || (get().finalDetailsReady && get().finalLogsReady);
        }
      }
    } catch (error) {
      if (signal.aborted || generation !== runtime.generation) return;
      const err = asHttpError(error);
      if (err?.response?.status === 404) {
        markTaskMissing(generation);
        return;
      }
      shouldStopAfterRound = false;
      const message = err?.response?.data?.msg || err?.message || '获取任务信息失败，将自动重试';
      patchState((state) => ({
        pollError: message,
        isOfflineRetrying: true,
        retryAttempt: state.retryAttempt + 1,
      }));
    } finally {
      if (runtime.pollController === controller) {
        runtime.pollController = null;
        runtime.pollInFlight = false;
        runtime.pollStartedAt = 0;
      }
    }

    if (generation !== runtime.generation) return;

    if (triggerAutoRecover) {
      const current = get();
      if (current.taskId === taskId && current.username) {
        void get().recoverActiveTask(current.username, { taskId });
      }
      return;
    }

    const latest = get();
    if (runtime.resyncDetailsAfterRound && latest.detailSubscribed && needsPolling(latest)) {
      runtime.resyncDetailsAfterRound = false;
      void runPollRound(generation);
      return;
    }

    if (!shouldStopAfterRound && needsPolling(latest)) {
      scheduleNextPoll(generation);
    } else if (!needsPolling(latest)) {
      detachEnvironmentListeners();
    }
  };

  function resumeFreshPollIfNeeded(resetRetry = false) {
    const gen = runtime.generation;
    const state = get();
    if (!needsPolling(state)) return;

    if (runtime.pollInFlight) {
      const elapsed = runtime.pollStartedAt > 0 ? Date.now() - runtime.pollStartedAt : 0;
      if (elapsed < STALE_INFLIGHT_RESUME_MS) return;
      // Abort stale pre-sleep / pre-network-switch request so foreground catches up immediately.
      abortController(runtime.pollController);
      runtime.pollController = null;
      runtime.pollInFlight = false;
      runtime.pollStartedAt = 0;
    }

    clearPollTimer(runtime);
    if (resetRetry) {
      patchState({ retryAttempt: 0 });
    }
    void runPollRound(gen);
  }

  function handleVisibilityChange() {
    const gen = runtime.generation;
    const state = get();
    if (!needsPolling(state)) return;

    if (!isDocumentHidden()) {
      resumeFreshPollIfNeeded(false);
    } else if (!runtime.pollInFlight && runtime.pollTimer !== null) {
      clearPollTimer(runtime);
      scheduleNextPoll(gen);
    }
  }

  function handleOnline() {
    const state = get();
    if (!needsPolling(state)) return;
    if (state.isOfflineRetrying || runtime.pollTimer !== null || runtime.pollInFlight) {
      resumeFreshPollIfNeeded(true);
    }
  }

  function handlePageShow() {
    if (!isDocumentHidden()) {
      resumeFreshPollIfNeeded(false);
    }
  }

  return {
    attachEnvironmentListeners,
    detachEnvironmentListeners,
    stopPollingLoop,
    needsPolling,
    computeNextDelay,
    scheduleNextPoll,
    markTaskMissing,
    runPollRound,
  };
}
