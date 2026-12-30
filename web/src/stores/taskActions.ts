import api from '../api/axios';
import { isAndroidShell } from '../lib/androidBridge';
import { sessionStore, validTaskId } from '../lib/sessionStore';
import { isTerminalStatus } from '../lib/taskPolling';
import { expiredTaskMessage } from '../lib/uiText';
import {
  abortAllActionControllers,
  abortController,
  clearPollTimer,
  type PollingEngine,
  type TaskRuntime,
} from './taskPollingEngine';
import {
  createInitialTaskState,
  normalizeUserCredentials,
  selectIsRunning,
  upsertRecentTask,
  type AdoptExistingTaskOptions,
  type ApiResponseEnvelope,
  type AttachTaskOptions,
  type ExternalStopEffect,
  type RecoverActiveTaskOptions,
  type RecoverActiveTaskResult,
  type StartTaskOptions,
  type StartTaskResult,
  type StartTaskSettings,
  type SubmitQuizReviewDecisionInput,
  type TaskBaseActions,
  type TaskData,
  type TaskStatePatch,
  type TaskStoreState,
  type UserCredentialsInput,
} from './taskStoreState';

export interface CreateTaskActionsDeps {
  runtime: TaskRuntime;
  engine: PollingEngine;
  get: () => TaskStoreState;
  set: (partial: Partial<TaskStoreState> | ((state: TaskStoreState) => Partial<TaskStoreState>)) => void;
  patchState: (updater: TaskStatePatch) => void;
}

interface HttpErrorLike {
  message?: string;
  response?: {
    status?: number;
    data?: {
      msg?: string;
      data?: {
        task_id?: string;
      };
    };
  };
}

function asHttpError(error: unknown): HttpErrorLike | null {
  return error && typeof error === 'object' ? (error as HttpErrorLike) : null;
}

export function createTaskActions({ runtime, engine, get, set, patchState }: CreateTaskActionsDeps): TaskBaseActions {
  const {
    detachEnvironmentListeners,
    stopPollingLoop,
    needsPolling,
    scheduleNextPoll,
    markTaskMissing,
    runPollRound,
  } = engine;

  return {
    attachTask(
      taskId: string,
      {
        username,
        taskType = null,
        persist = true,
        startPolling = true,
        waitForDetailSubscription = false,
        initialStatus = 'running',
      }: AttachTaskOptions = {},
    ) {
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
        abortAllActionControllers(runtime);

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

    setDetailSubscription(subscribed: boolean) {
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
          clearPollTimer(runtime);
          void runPollRound(gen);
        }
      } else if (!runtime.pollInFlight && runtime.pollTimer !== null) {
        // Switching to background cruise cadence (3s / 15s) without dropping buffered logs.
        if (needsPolling(state)) {
          scheduleNextPoll(gen);
        } else {
          clearPollTimer(runtime);
          detachEnvironmentListeners();
        }
      }
    },

    async recoverActiveTask(
      usernameOrUser: string | UserCredentialsInput | null | undefined,
      {
        signal,
        taskId: explicitTaskId,
        credentials,
        waitForDetailSubscription = false,
      }: RecoverActiveTaskOptions = {},
    ): Promise<RecoverActiveTaskResult> {
      const creds = normalizeUserCredentials(usernameOrUser, credentials);
      const username = creds.username;
      if (!username) {
        return { recovered: false, reason: 'no_username' };
      }

      const key = `${username}:${explicitTaskId || 'stored'}`;
      if (runtime.recoveryPromise && runtime.recoveryKey === key) {
        return runtime.recoveryPromise;
      }

      const execute = async (): Promise<RecoverActiveTaskResult> => {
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
          const response = await api.post<ApiResponseEnvelope<TaskData>>(
            `/task/${encodeURIComponent(targetTaskId)}/resume`,
            creds,
            { signal: controller.signal },
          );
          if (!isCurrent()) return { recovered: false, aborted: true };

          if (!response?.data?.status) {
            throw new Error(response?.data?.msg || '恢复任务失败');
          }
          const payload = response.data.data;
          if (!payload || payload.task_id !== targetTaskId) {
            throw new Error('服务返回的任务 ID 无效');
          }
          if (payload.status !== 'running' && !isTerminalStatus(payload.status)) {
            throw new Error('任务尚未恢复，请重试');
          }

          patchState((state) => ({
            status: payload.status ?? null,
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
              status: payload.status ?? null,
            }),
          }));

          const shouldStartNow = !waitForDetailSubscription
            || get().detailSubscribed
            || runtime.detailSeenForGeneration;
          if (shouldStartNow && needsPolling(get())) {
            void runPollRound(generation);
          }

          return { recovered: true, taskId: targetTaskId, status: payload.status ?? null };
        } catch (error) {
          if (!isCurrent()) return { recovered: false, aborted: true };
          const err = asHttpError(error);

          if (err?.response?.status === 404) {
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

          const msg = err?.response?.data?.msg || err?.message || '无法连接学习服务，请稍后重试';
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
      };
      const run = execute();

      runtime.recoveryPromise = run;
      runtime.recoveryKey = key;
      return run;
    },

    async adoptExistingTask(
      existingTaskId: string,
      usernameOrUser: string | UserCredentialsInput | null | undefined,
      {
        resume = true,
        persist = true,
        signal,
        credentials,
        waitForDetailSubscription = false,
      }: AdoptExistingTaskOptions = {},
    ): Promise<RecoverActiveTaskResult> {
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

    async stopTask(): Promise<void> {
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
        const response = await api.post<ApiResponseEnvelope<{ state?: string }>>(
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
        const err = asHttpError(error);
        if (err?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        const message = err?.response?.data?.msg || err?.message || '停止任务失败，请重试';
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

    async cancelShutdown(): Promise<void> {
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
        const response = await api.post<ApiResponseEnvelope<{ state?: string }>>(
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
        const err = asHttpError(error);
        if (err?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          cancelShutdownError: err?.response?.data?.msg || err?.message || '取消关机失败，可在命令提示符运行 shutdown /a 手动取消',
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

    async submitFaceVerifyAction(action = 'skip'): Promise<void> {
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
        const response = await api.post<ApiResponseEnvelope>(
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
        const err = asHttpError(error);
        if (err?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          faceVerifyError: err?.response?.data?.msg || err?.message || '人脸验证操作失败，请重试',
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

    async submitQuizReviewDecision(
      { action, editedAnswers = {}, saveCorrections = false }: SubmitQuizReviewDecisionInput = {},
    ): Promise<void> {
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
        const response = await api.post<ApiResponseEnvelope>(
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
        const err = asHttpError(error);
        if (err?.response?.status === 404) {
          markTaskMissing(generation);
          return;
        }
        patchState({
          quizReviewError: err?.response?.data?.msg || err?.message || '提交核验结果失败，请重试',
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

    applyExternalStop(effect: ExternalStopEffect = {}) {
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

    setShutdownOnComplete(enabled: boolean) {
      patchState({ shutdownOnComplete: enabled === true });
    },

    setCoursesDraft(draft: object | null) {
      set({ coursesDraft: draft });
    },

    clearStartError() {
      patchState({ startError: '', expiredTaskMessage: '' });
    },

    setTaskNotice(message: string) {
      patchState({ taskNotice: typeof message === 'string' ? message : '' });
    },

    async startTask(
      settings: StartTaskSettings,
      userInfo: UserCredentialsInput | null | undefined,
      { waitForDetailSubscription = false }: StartTaskOptions = {},
    ): Promise<StartTaskResult> {
      const hasDirectUrls = (settings?.task_type === 'read_time'
        || settings?.task_type === 'homework'
        || settings?.task_type === 'homework_list')
        && (settings?.tool_options?.urls?.length ?? 0) > 0;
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
        const attachShutdown = !isAndroidShell()
          && settings.task_type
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

        const response = await api.post<ApiResponseEnvelope<{ task_id?: string }>>(
          endpoint,
          payload,
          { signal: controller.signal },
        );
        if (!isCurrent()) return { ok: false, aborted: true };
        const rawTaskId = response?.data?.data?.task_id;
        if (!response?.data?.status || !validTaskId(rawTaskId)) {
          throw new Error(response?.data?.msg || '启动学习任务失败，请检查配置后重试');
        }
        const nextTaskId = rawTaskId;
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
        const err = asHttpError(error);
        const existingTaskId = err?.response?.status === 409
          ? err.response.data?.data?.task_id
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
        const message = err?.response?.data?.msg || err?.message || '启动学习任务失败，请检查配置后重试';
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
      abortAllActionControllers(runtime);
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
      abortAllActionControllers(runtime);
      set(createInitialTaskState());
    },
  };
}
