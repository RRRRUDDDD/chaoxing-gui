import { create } from 'zustand';
import api from '../api/axios';
import { sessionStore, validTaskId } from '../lib/sessionStore';
import { appendLogPage, isTerminalStatus, LOG_LIMIT } from '../lib/taskPolling';
import { expiredTaskMessage } from '../lib/uiText';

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

function isSameFaceVerify(prev, next) {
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

function isSameQuizReview(prev, next) {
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

function computeDerived(state, prevState = null) {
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

function createInitialTaskState() {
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

function upsertRecentTask(recentTasks, entry) {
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

function responseBody(response) {
  if (!response?.data?.status) {
    throw new Error(response?.data?.msg || '获取任务信息失败');
  }
  return response.data;
}

function normalizeUserCredentials(usernameOrUser, explicitCredentials) {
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

const isDocumentHidden = () => typeof document !== 'undefined' && document.hidden === true;

// Module-level singleton runtime engine state (outside Zustand reactive state).
const runtime = {
  generation: 0,
  pollTimer: null,
  pollInFlight: false,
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
  },
  starting: false,
};

function clearPollTimer() {
  if (runtime.pollTimer !== null) {
    clearTimeout(runtime.pollTimer);
    runtime.pollTimer = null;
  }
}

function abortController(ctrl) {
  if (ctrl && !ctrl.signal.aborted) {
    ctrl.abort();
  }
}

function abortAllActionControllers() {
  for (const key of Object.keys(runtime.actionControllers)) {
    abortController(runtime.actionControllers[key]);
    runtime.actionControllers[key] = null;
  }
}

/**
 * Global singleton TaskEngine store (Zustand v5).
 * Consolidates polling from App.jsx and StudyProgress.jsx into one single-flight
 * engine with dynamic detail subscription (2s/3s/15s), buffered incremental logs,
 * exponential backoff + online recovery, and global interrupt signals.
 */
export const useTaskStore = create((set, get) => {
  const patchState = (updater) => {
    set((state) => {
      const partial = typeof updater === 'function' ? updater(state) : updater;
      if (!partial || typeof partial !== 'object') return state;
      const merged = { ...state, ...partial };
      return { ...partial, ...computeDerived(merged, state) };
    });
  };

  const detachEnvironmentListeners = () => {
    if (!runtime.listenersAttached) return;
    runtime.listenersAttached = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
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
    }
  };

  const stopPollingLoop = ({ keepListeners = false } = {}) => {
    clearPollTimer();
    abortController(runtime.pollController);
    runtime.pollController = null;
    runtime.pollInFlight = false;
    runtime.resyncDetailsAfterRound = false;
    if (!keepListeners) {
      detachEnvironmentListeners();
    }
  };

  const needsPolling = (state) => {
    if (!state.taskId || state.recovering || state.recoveryError || state.status === 'missing') {
      return false;
    }
    if (!isTerminalStatus(state.status)) return true;
    // Two-stage terminal fence: terminal status still requires both final details
    // and final logs to succeed whenever detailSubscribed is active.
    return state.detailSubscribed && (!state.finalDetailsReady || !state.finalLogsReady);
  };

  const computeNextDelay = (state) => {
    if (state.isOfflineRetrying && state.retryAttempt > 0) {
      const idx = Math.min(state.retryAttempt - 1, TASK_BACKOFF_STEPS_MS.length - 1);
      const backoff = TASK_BACKOFF_STEPS_MS[idx];
      return isDocumentHidden() ? Math.max(backoff, TASK_HIDDEN_INTERVAL_MS) : backoff;
    }
    if (isDocumentHidden()) return TASK_HIDDEN_INTERVAL_MS;
    return state.detailSubscribed ? TASK_POLL_INTERVAL_MS : TASK_CRUISE_INTERVAL_MS;
  };

  const scheduleNextPoll = (generation) => {
    clearPollTimer();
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

  const markTaskMissing = (generation) => {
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
      recentTasks: currentId
        ? upsertRecentTask(state.recentTasks, { taskId: currentId, status: 'missing' })
        : state.recentTasks,
    }));
    sessionStore.rememberTask(null).catch(() => {});
  };

  const runPollRound = async (generation) => {
    if (generation !== runtime.generation || runtime.pollInFlight) return;
    const initial = get();
    if (!needsPolling(initial)) {
      detachEnvironmentListeners();
      return;
    }

    clearPollTimer();
    attachEnvironmentListeners();
    const controller = new AbortController();
    runtime.pollController = controller;
    runtime.pollInFlight = true;
    runtime.resyncDetailsAfterRound = false;

    const { signal } = controller;
    const taskId = initial.taskId;
    const taskPath = `/task/${encodeURIComponent(taskId)}`;
    const includeDetailsAtStart = initial.detailSubscribed;
    let shouldStopAfterRound = false;
    let triggerAutoRecover = false;

    try {
      const statusBody = responseBody(await api.get(taskPath, { signal }));
      if (signal.aborted || generation !== runtime.generation) return;
      const statusData = statusBody.data || {};
      const nextStatus = statusData.status;
      const terminal = isTerminalStatus(nextStatus);
      const nextTaskType = statusData.task_type || get().taskType;
      const nextActiveCourse = statusData.current_course || get().lastActiveCourse;

      patchState((state) => {
        const stableStatusData = { ...statusData };
        if (isSameFaceVerify(state.pendingFaceVerify, stableStatusData.pending_face_verify)) {
          stableStatusData.pending_face_verify = state.pendingFaceVerify;
        }
        if (isSameQuizReview(state.pendingQuizReview, stableStatusData.pending_quiz_review)) {
          stableStatusData.pending_quiz_review = state.pendingQuizReview;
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
          api.get(`${taskPath}/details`, { signal }).then(responseBody),
          api.get(`/logs/${encodeURIComponent(taskId)}`, {
            signal,
            params: { after: cursorBefore },
          }).then(responseBody),
        ]);
        if (signal.aborted || generation !== runtime.generation) return;

        if (results.some((r) => r.status === 'rejected' && r.reason?.response?.status === 404)) {
          markTaskMissing(generation);
          return;
        }

        const detailsResult = results[0];
        const logsResult = results[1];

        if (detailsResult.status === 'fulfilled') {
          patchState({
            details: detailsResult.value.data,
            finalDetailsReady: terminal,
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

        const failure = results.find((r) => r.status === 'rejected');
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
      if (error?.response?.status === 404) {
        markTaskMissing(generation);
        return;
      }
      shouldStopAfterRound = false;
      const message = error?.response?.data?.msg || error?.message || '获取任务信息失败，将自动重试';
      patchState((state) => ({
        pollError: message,
        isOfflineRetrying: true,
        retryAttempt: state.retryAttempt + 1,
      }));
    } finally {
      if (runtime.pollController === controller) {
        runtime.pollController = null;
      }
      if (generation === runtime.generation) {
        runtime.pollInFlight = false;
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

  function handleVisibilityChange() {
    const gen = runtime.generation;
    const state = get();
    if (runtime.pollInFlight || !needsPolling(state)) return;
    if (runtime.pollTimer === null) return;

    clearPollTimer();
    if (!isDocumentHidden()) {
      // Returning to foreground: catch up immediately instead of waiting out 15s.
      void runPollRound(gen);
    } else {
      scheduleNextPoll(gen);
    }
  }

  function handleOnline() {
    const gen = runtime.generation;
    const state = get();
    if (runtime.pollInFlight || !needsPolling(state)) return;
    if (state.isOfflineRetrying || runtime.pollTimer !== null) {
      clearPollTimer();
      patchState({ retryAttempt: 0 });
      void runPollRound(gen);
    }
  }

  return {
    ...createInitialTaskState(),

    attachTask(taskId, {
      username,
      taskType = null,
      persist = true,
      startPolling = true,
      waitForDetailSubscription = false,
      initialStatus = 'running',
    } = {}) {
      if (!validTaskId(taskId)) {
        throw new Error('服务返回的任务 ID 无效');
      }

      const prev = get();
      const effectiveUsername = username ?? prev.username ?? null;
      const isSameTask = prev.taskId === taskId && prev.username === effectiveUsername && prev.status !== 'missing';

      if (!isSameTask) {
        runtime.generation += 1;
        runtime.detailSeenForGeneration = get().detailSubscribed;
        stopPollingLoop();
        abortController(runtime.recoveryController);
        runtime.recoveryController = null;
        runtime.recoveryPromise = null;
        runtime.recoveryKey = null;
        abortAllActionControllers();

        const resolvedStatus = initialStatus || 'running';
        patchState((state) => ({
          taskId,
          username: effectiveUsername,
          taskType: taskType || null,
          status: resolvedStatus,
          taskData: taskType ? { task_id: taskId, task_type: taskType, status: resolvedStatus } : null,
          details: null,
          finalDetailsReady: false,
          finalLogsReady: false,
          logs: [],
          logCursor: 0,
          logsTruncated: false,
          recovering: false,
          recoveryError: '',
          expiredTaskMessage: '',
          pollError: '',
          isOfflineRetrying: false,
          retryAttempt: 0,
          minimizedFaceVerifyId: null,
          minimizedQuizReviewId: null,
          taskNotice: '',
          starting: false,
          startError: '',
          stopping: false,
          stopError: '',
          cancellingShutdown: false,
          cancelShutdownError: '',
          submittingFaceVerify: false,
          faceVerifyError: '',
          submittingQuizReview: false,
          quizReviewError: '',
          recentTasks: upsertRecentTask(state.recentTasks, {
            taskId,
            username: effectiveUsername,
            taskType: taskType || null,
            status: resolvedStatus,
          }),
        }));
      } else {
        patchState((state) => ({
          username: effectiveUsername,
          taskType: taskType ?? state.taskType,
          expiredTaskMessage: '',
          recoveryError: '',
        }));
      }

      const gen = runtime.generation;

      if (persist && effectiveUsername) {
        sessionStore.rememberTask({ username: effectiveUsername, taskId }).catch(() => {
          if (gen === runtime.generation && get().taskId === taskId) {
            patchState({
              taskNotice: '任务已启动，但恢复信息未能保存，请记下进度页中的任务 ID',
            });
          }
        });
      }

      const shouldStartNow = startPolling
        && (!waitForDetailSubscription || get().detailSubscribed || runtime.detailSeenForGeneration);
      if (shouldStartNow && !runtime.pollInFlight && needsPolling(get())) {
        void runPollRound(gen);
      }
    },

    ensurePolling() {
      const state = get();
      if (!runtime.pollInFlight && runtime.pollTimer === null && needsPolling(state)) {
        void runPollRound(runtime.generation);
      }
    },

    setDetailSubscription(subscribed) {
      const next = Boolean(subscribed);
      if (next) {
        runtime.detailSeenForGeneration = true;
      }
      const prev = get();
      if (prev.detailSubscribed === next) {
        if (next && !runtime.pollInFlight && runtime.pollTimer === null && needsPolling(prev)) {
          void runPollRound(runtime.generation);
        }
        return;
      }

      patchState({ detailSubscribed: next });
      const state = get();
      const gen = runtime.generation;

      if (!state.taskId || state.recovering || state.recoveryError || state.status === 'missing') {
        return;
      }

      if (next) {
        if (runtime.pollInFlight) {
          // Ensure a detail round runs right after the current lightweight status round finishes.
          runtime.resyncDetailsAfterRound = true;
        } else if (needsPolling(state)) {
          clearPollTimer();
          void runPollRound(gen);
        }
      } else if (!runtime.pollInFlight && runtime.pollTimer !== null) {
        // Switching to background cruise cadence (3s / 15s) without dropping buffered logs.
        if (needsPolling(state)) {
          scheduleNextPoll(gen);
        } else {
          clearPollTimer();
          detachEnvironmentListeners();
        }
      }
    },

    async recoverActiveTask(usernameOrUser, {
      signal,
      taskId: explicitTaskId,
      credentials,
      waitForDetailSubscription = false,
    } = {}) {
      const creds = normalizeUserCredentials(usernameOrUser, credentials);
      const username = creds.username;
      if (!username) {
        return { recovered: false, reason: 'no_username' };
      }

      const key = `${username}:${explicitTaskId || 'stored'}`;
      if (runtime.recoveryPromise && runtime.recoveryKey === key) {
        return runtime.recoveryPromise;
      }

      const run = (async () => {
        const startGeneration = runtime.generation;
        let targetTaskId = explicitTaskId || null;
        if (!targetTaskId) {
          let saved;
          try {
            saved = await sessionStore.read();
          } catch {
            return { recovered: false, reason: 'storage_error' };
          }
          if (startGeneration !== runtime.generation || signal?.aborted) {
            return { recovered: false, aborted: true };
          }
          targetTaskId = saved?.activeTask?.username === username ? saved.activeTask.taskId : null;
        }

        if (!validTaskId(targetTaskId)) {
          return { recovered: false, reason: 'none' };
        }

        abortController(runtime.recoveryController);
        stopPollingLoop();
        const controller = new AbortController();
        runtime.recoveryController = controller;

        const onExternalAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) {
            controller.abort();
            return { recovered: false, aborted: true };
          }
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const isSameTask = get().taskId === targetTaskId && get().username === username;
        if (!isSameTask) {
          runtime.generation += 1;
          runtime.detailSeenForGeneration = get().detailSubscribed;
        }
        const generation = runtime.generation;
        const isCurrent = () => generation === runtime.generation
          && !controller.signal.aborted
          && runtime.recoveryController === controller;

        patchState((state) => ({
          taskId: targetTaskId,
          username,
          status: isSameTask && state.status ? state.status : 'checking',
          recovering: true,
          recoveryError: '',
          expiredTaskMessage: '',
          pollError: '',
          isOfflineRetrying: false,
          retryAttempt: 0,
          ...(isSameTask ? {} : {
            taskType: null,
            taskData: null,
            details: null,
            finalDetailsReady: false,
            finalLogsReady: false,
            logs: [],
            logCursor: 0,
            logsTruncated: false,
            minimizedFaceVerifyId: null,
            minimizedQuizReviewId: null,
          }),
        }));

        try {
          const response = await api.post(
            `/task/${encodeURIComponent(targetTaskId)}/resume`,
            creds,
            { signal: controller.signal },
          );
          if (!isCurrent()) return { recovered: false, aborted: true };

          if (!response?.data?.status) {
            throw new Error(response?.data?.msg || '恢复任务失败');
          }
          const payload = response.data.data;
          if (payload?.task_id !== targetTaskId) {
            throw new Error('服务返回的任务 ID 无效');
          }
          if (payload.status !== 'running' && !isTerminalStatus(payload.status)) {
            throw new Error('任务尚未恢复，请重试');
          }

          patchState((state) => ({
            status: payload.status,
            taskType: payload.task_type || state.taskType,
            taskData: state.taskData ? { ...state.taskData, ...payload } : payload,
            recovering: false,
            recoveryError: '',
            finalDetailsReady: isTerminalStatus(payload.status) ? state.finalDetailsReady : false,
            finalLogsReady: isTerminalStatus(payload.status) ? state.finalLogsReady : false,
            recentTasks: upsertRecentTask(state.recentTasks, {
              taskId: targetTaskId,
              username,
              taskType: payload.task_type || state.taskType,
              status: payload.status,
            }),
          }));

          const shouldStartNow = !waitForDetailSubscription
            || get().detailSubscribed
            || runtime.detailSeenForGeneration;
          if (shouldStartNow && needsPolling(get())) {
            void runPollRound(generation);
          }

          return { recovered: true, taskId: targetTaskId, status: payload.status };
        } catch (error) {
          if (!isCurrent()) return { recovered: false, aborted: true };

          if (error?.response?.status === 404) {
            stopPollingLoop();
            let message = expiredTaskMessage;
            try {
              await sessionStore.rememberTask(null);
            } catch {
              message = '上次任务无法恢复，且清除旧记录失败；可重新选择课程开始学习。';
            }
            if (!isCurrent()) return { recovered: false, aborted: true };
            patchState({
              taskId: null,
              taskType: null,
              status: null,
              taskData: null,
              details: null,
              finalDetailsReady: false,
              finalLogsReady: false,
              logs: [],
              logCursor: 0,
              logsTruncated: false,
              recovering: false,
              recoveryError: '',
              expiredTaskMessage: message,
              pollError: '',
              isOfflineRetrying: false,
              retryAttempt: 0,
              minimizedFaceVerifyId: null,
              minimizedQuizReviewId: null,
              taskNotice: '',
              cancelShutdownError: '',
            });
            return { recovered: false, expired: true, message };
          }

          const msg = error?.response?.data?.msg || error?.message || '无法连接学习服务，请稍后重试';
          const fullError = `恢复任务失败：${msg}`;
          patchState({
            recovering: false,
            recoveryError: fullError,
          });
          return { recovered: false, error: fullError };
        } finally {
          signal?.removeEventListener('abort', onExternalAbort);
          if (runtime.recoveryController === controller) {
            runtime.recoveryController = null;
          }
          if (runtime.recoveryPromise === run) {
            runtime.recoveryPromise = null;
            runtime.recoveryKey = null;
          }
        }
      })();

      runtime.recoveryPromise = run;
      runtime.recoveryKey = key;
      return run;
    },

    async adoptExistingTask(existingTaskId, usernameOrUser, {
      resume = true,
      persist = true,
      signal,
      credentials,
      waitForDetailSubscription = false,
    } = {}) {
      if (!validTaskId(existingTaskId)) {
        throw new Error('服务返回的任务 ID 无效');
      }
      const creds = normalizeUserCredentials(usernameOrUser, credentials);
      const username = creds.username;

      get().attachTask(existingTaskId, {
        username,
        persist,
        startPolling: !resume,
        waitForDetailSubscription,
        initialStatus: resume ? 'checking' : 'running',
      });

      if (resume && username) {
        return get().recoverActiveTask(creds, {
          taskId: existingTaskId,
          signal,
          waitForDetailSubscription,
        });
      }
      return { recovered: true, taskId: existingTaskId, status: get().status };
    },

    async stopTask() {
      const { taskId, username, stopping } = get();
      if (!taskId || !username || stopping) return;

      abortController(runtime.actionControllers.stop);
      const controller = new AbortController();
      runtime.actionControllers.stop = controller;
      const generation = runtime.generation;
      const isCurrent = () => generation === runtime.generation
        && !controller.signal.aborted
        && runtime.actionControllers.stop === controller;

      patchState({ stopping: true, stopError: '' });

      try {
        const response = await api.post(
          `/task/${encodeURIComponent(taskId)}/stop`,
          { username },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.data?.status) {
          throw new Error(response?.data?.msg || '停止任务失败，请重试');
        }
        if (response.data.data?.state === 'cancelled') {
          patchState((state) => ({
            status: 'cancelled',
            taskData: state.taskData
              ? { ...state.taskData, status: 'cancelled', cancel_requested: true }
              : { status: 'cancelled', cancel_requested: true },
            recentTasks: upsertRecentTask(state.recentTasks, { taskId, status: 'cancelled' }),
          }));
        } else {
          patchState((state) => ({
            taskData: state.taskData
              ? { ...state.taskData, cancel_requested: true }
              : { cancel_requested: true },
          }));
        }
      } catch (error) {
        if (!isCurrent()) return;
        if (error?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        const message = error?.response?.data?.msg || error?.message || '停止任务失败，请重试';
        patchState({ stopError: message });
        throw error;
      } finally {
        if (runtime.actionControllers.stop === controller) {
          runtime.actionControllers.stop = null;
        }
        if (generation === runtime.generation) {
          patchState({ stopping: false });
        }
      }
    },

    async cancelShutdown() {
      const { taskId, username, cancellingShutdown } = get();
      if (!taskId || !username || cancellingShutdown) return;

      abortController(runtime.actionControllers.cancelShutdown);
      const controller = new AbortController();
      runtime.actionControllers.cancelShutdown = controller;
      const generation = runtime.generation;
      const isCurrent = () => generation === runtime.generation
        && !controller.signal.aborted
        && runtime.actionControllers.cancelShutdown === controller;

      patchState({ cancellingShutdown: true, cancelShutdownError: '' });

      try {
        const response = await api.post(
          `/task/${encodeURIComponent(taskId)}/cancel-shutdown`,
          { username },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.data?.status) {
          throw new Error(response?.data?.msg || '取消关机失败，请重试');
        }
        const nextShutdown = { state: response.data.data?.state || 'cancelled' };
        patchState((state) => ({
          taskData: state.taskData
            ? { ...state.taskData, shutdown_on_complete: false, shutdown: nextShutdown }
            : { shutdown_on_complete: false, shutdown: nextShutdown },
        }));
      } catch (error) {
        if (!isCurrent()) return;
        if (error?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          cancelShutdownError: error?.response?.data?.msg || error?.message || '取消关机失败，可在命令提示符运行 shutdown /a 手动取消',
        });
      } finally {
        if (runtime.actionControllers.cancelShutdown === controller) {
          runtime.actionControllers.cancelShutdown = null;
        }
        if (generation === runtime.generation) {
          patchState({ cancellingShutdown: false });
        }
      }
    },

    async submitFaceVerifyAction(action = 'skip') {
      const { taskId, username, pendingFaceVerify, submittingFaceVerify } = get();
      if (!taskId || !pendingFaceVerify || submittingFaceVerify) return;

      abortController(runtime.actionControllers.faceVerify);
      const controller = new AbortController();
      runtime.actionControllers.faceVerify = controller;
      const generation = runtime.generation;
      const isCurrent = () => generation === runtime.generation
        && !controller.signal.aborted
        && runtime.actionControllers.faceVerify === controller;

      patchState({ submittingFaceVerify: true, faceVerifyError: '' });

      try {
        const response = await api.post(
          `/task/${encodeURIComponent(taskId)}/face-verify`,
          {
            username: username || '',
            action,
            verify_id: pendingFaceVerify.verify_id || undefined,
          },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.data?.status) {
          throw new Error(response?.data?.msg || '人脸验证操作失败，请重试');
        }
        patchState((state) => {
          const nextData = state.taskData ? { ...state.taskData } : null;
          if (nextData) delete nextData.pending_face_verify;
          return {
            minimizedFaceVerifyId: null,
            taskData: nextData,
          };
        });
      } catch (error) {
        if (!isCurrent()) return;
        if (error?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          faceVerifyError: error?.response?.data?.msg || error?.message || '人脸验证操作失败，请重试',
        });
      } finally {
        if (runtime.actionControllers.faceVerify === controller) {
          runtime.actionControllers.faceVerify = null;
        }
        if (generation === runtime.generation) {
          patchState({ submittingFaceVerify: false });
        }
      }
    },

    async submitQuizReviewDecision({ action, editedAnswers = {}, saveCorrections = false } = {}) {
      const { taskId, username, pendingQuizReview, submittingQuizReview } = get();
      if (!taskId || !pendingQuizReview || submittingQuizReview) return;

      abortController(runtime.actionControllers.quizReview);
      const controller = new AbortController();
      runtime.actionControllers.quizReview = controller;
      const generation = runtime.generation;
      const isCurrent = () => generation === runtime.generation
        && !controller.signal.aborted
        && runtime.actionControllers.quizReview === controller;

      patchState({ submittingQuizReview: true, quizReviewError: '' });

      try {
        const response = await api.post(
          `/task/${encodeURIComponent(taskId)}/quiz-review`,
          {
            username: username || '',
            action,
            review_id: pendingQuizReview.review_id || undefined,
            editedAnswers,
            saveCorrections: Boolean(saveCorrections),
          },
          { signal: controller.signal },
        );
        if (!isCurrent()) return;
        if (!response?.data?.status) {
          throw new Error(response?.data?.msg || '提交核验结果失败，请重试');
        }
        patchState((state) => {
          const nextData = state.taskData ? { ...state.taskData } : null;
          if (nextData) delete nextData.pending_quiz_review;
          return {
            minimizedQuizReviewId: null,
            taskData: nextData,
          };
        });
      } catch (error) {
        if (!isCurrent()) return;
        if (error?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          quizReviewError: error?.response?.data?.msg || error?.message || '提交核验结果失败，请重试',
        });
      } finally {
        if (runtime.actionControllers.quizReview === controller) {
          runtime.actionControllers.quizReview = null;
        }
        if (generation === runtime.generation) {
          patchState({ submittingQuizReview: false });
        }
      }
    },

    minimizeFaceVerify() {
      const pending = get().pendingFaceVerify;
      if (!pending) return;
      patchState({ minimizedFaceVerifyId: pending.verify_id || 'pending' });
    },

    restoreFaceVerify() {
      patchState({ minimizedFaceVerifyId: null, faceVerifyError: '' });
    },

    minimizeQuizReview() {
      const pending = get().pendingQuizReview;
      if (!pending) return;
      patchState({ minimizedQuizReviewId: pending.review_id || 'pending' });
    },

    restoreQuizReview() {
      patchState({ minimizedQuizReviewId: null, quizReviewError: '' });
    },

    applyExternalStop(effect = {}) {
      const nextState = effect?.state || effect?.status;
      if (nextState === 'cancelled') {
        const currentId = get().taskId;
        patchState((state) => ({
          status: 'cancelled',
          taskData: state.taskData
            ? { ...state.taskData, status: 'cancelled' }
            : state.taskData,
          recentTasks: currentId
            ? upsertRecentTask(state.recentTasks, { taskId: currentId, status: 'cancelled' })
            : state.recentTasks,
        }));
      }
    },

    setShutdownOnComplete(enabled) {
      patchState({ shutdownOnComplete: enabled === true });
    },

    setCoursesDraft(draft) {
      set({ coursesDraft: draft });
    },

    clearStartError() {
      patchState({ startError: '', expiredTaskMessage: '' });
    },

    setTaskNotice(message) {
      patchState({ taskNotice: typeof message === 'string' ? message : '' });
    },

    async startTask(settings, userInfo, { waitForDetailSubscription = false } = {}) {
      const hasDirectUrls = (settings?.task_type === 'read_time'
        || settings?.task_type === 'homework'
        || settings?.task_type === 'homework_list')
        && settings?.tool_options?.urls?.length > 0;
      const state = get();
      if (
        runtime.starting
        || !userInfo?.username
        || selectIsRunning(state)
        || (!settings?.course_list?.length && !hasDirectUrls)
      ) {
        return { ok: false, skipped: true };
      }

      runtime.starting = true;
      abortController(runtime.actionControllers.start);
      const controller = new AbortController();
      runtime.actionControllers.start = controller;
      const generation = runtime.generation;
      const username = userInfo.username;
      const isCurrent = () => generation === runtime.generation
        && !controller.signal.aborted
        && runtime.actionControllers.start === controller;

      patchState({ starting: true, startError: '', expiredTaskMessage: '' });

      try {
        const attachShutdown = settings.task_type
          && settings.task_type !== 'catalog'
          && settings.task_type !== 'homework_list'
          && settings.shutdown_on_complete === undefined
          && get().shutdownOnComplete === true;
        const creds = normalizeUserCredentials(userInfo);
        const payload = attachShutdown
          ? { ...settings, shutdown_on_complete: true, ...creds }
          : { ...settings, ...creds };
        const endpoint = settings.task_type === 'homework_list'
          ? '/homework/list'
          : settings.task_type === 'homework'
            ? '/homework/run'
            : '/start';

        const response = await api.post(endpoint, payload, { signal: controller.signal });
        if (!isCurrent()) return { ok: false, aborted: true };
        if (!response?.data?.status || !validTaskId(response.data?.data?.task_id)) {
          throw new Error(response?.data?.msg || '启动学习任务失败，请检查配置后重试');
        }
        const nextTaskId = response.data.data.task_id;
        get().attachTask(nextTaskId, {
          username,
          taskType: settings.task_type || 'study',
          persist: true,
          startPolling: true,
          waitForDetailSubscription,
        });
        return { ok: true, taskId: nextTaskId };
      } catch (error) {
        if (!isCurrent()) return { ok: false, aborted: true };
        const existingTaskId = error?.response?.status === 409
          ? error.response.data?.data?.task_id
          : null;
        if (validTaskId(existingTaskId)) {
          runtime.actionControllers.start = null;
          runtime.starting = false;
          patchState({ starting: false });
          await get().adoptExistingTask(existingTaskId, userInfo, {
            resume: true,
            persist: true,
            waitForDetailSubscription,
          });
          return { ok: true, taskId: existingTaskId, adopted: true };
        }
        const message = error?.response?.data?.msg || error?.message || '启动学习任务失败，请检查配置后重试';
        patchState({ startError: message });
        return { ok: false, error: message };
      } finally {
        if (runtime.actionControllers.start === controller) {
          runtime.actionControllers.start = null;
        }
        runtime.starting = false;
        if (generation === runtime.generation || !controller.signal.aborted) {
          patchState({ starting: false });
        }
      }
    },

    abortInFlightForLogout() {
      runtime.generation += 1;
      runtime.detailSeenForGeneration = get().detailSubscribed;
      runtime.starting = false;
      stopPollingLoop();
      abortController(runtime.recoveryController);
      runtime.recoveryController = null;
      runtime.recoveryPromise = null;
      runtime.recoveryKey = null;
      abortAllActionControllers();
      patchState((state) => ({
        starting: false,
        startError: '',
        cancellingShutdown: false,
        cancelShutdownError: '',
        recovering: false,
        recoveryError: state.recovering ? '恢复已中断，请重试恢复任务' : state.recoveryError,
      }));
    },

    resetForLogout() {
      runtime.generation += 1;
      runtime.detailSeenForGeneration = false;
      runtime.starting = false;
      stopPollingLoop();
      abortController(runtime.recoveryController);
      runtime.recoveryController = null;
      runtime.recoveryPromise = null;
      runtime.recoveryKey = null;
      abortAllActionControllers();
      set(createInitialTaskState());
    },
  };
});

export default useTaskStore;
