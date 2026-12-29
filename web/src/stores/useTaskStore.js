import { create } from 'zustand';
import api from '../api/axios';
import { createTaskActions } from './taskActions';
import {
  abortController,
  createPollingEngine,
  createTaskRuntime,
  isSameCaptchaPrompt,
  isSameLivePreview,
  normalizeLivePreview,
} from './taskPollingEngine';
import {
  computeDerived,
  createInitialTaskState,
  selectFaceVerifyOpen,
  selectIsRunning,
  selectIsTerminal,
  selectPendingFaceVerify,
  selectPendingQuizReview,
  selectQuizReviewOpen,
  selectScheduledShutdown,
  selectShutdownInfo,
  TASK_BACKOFF_STEPS_MS,
  TASK_CRUISE_INTERVAL_MS,
  TASK_HIDDEN_INTERVAL_MS,
  TASK_POLL_INTERVAL_MS,
} from './taskStoreState';

const INITIAL_CAPTCHA_STATE = Object.freeze({
  captchaPrompt: null,
  minimizedCaptchaId: null,
  submittingCaptcha: false,
  refreshingCaptcha: false,
  captchaError: '',
});

const INITIAL_LIVE_PREVIEW_STATE = Object.freeze({
  livePreview: null,
});

export const selectLivePreview = (state) => {
  if (selectIsTerminal(state)) return null;
  if (state.taskData && Object.prototype.hasOwnProperty.call(state.taskData, 'live_preview')) {
    return state.taskData.live_preview || null;
  }
  if (state.details && Object.prototype.hasOwnProperty.call(state.details, 'live_preview')) {
    return state.details.live_preview || null;
  }
  return state.livePreview || null;
};

export const selectCaptchaPrompt = (state) => {
  if (selectIsTerminal(state)) return null;
  if (state.taskData && Object.prototype.hasOwnProperty.call(state.taskData, 'captcha_prompt')) {
    return state.taskData.captcha_prompt || null;
  }
  return state.captchaPrompt || null;
};

export const selectCaptchaModalOpen = (state) => {
  const prompt = selectCaptchaPrompt(state);
  if (!prompt) return false;
  return state.minimizedCaptchaId !== (prompt.captcha_id || 'pending');
};

export {
  selectFaceVerifyOpen,
  selectIsRunning,
  selectIsTerminal,
  selectPendingFaceVerify,
  selectPendingQuizReview,
  selectQuizReviewOpen,
  selectScheduledShutdown,
  selectShutdownInfo,
  TASK_BACKOFF_STEPS_MS,
  TASK_CRUISE_INTERVAL_MS,
  TASK_HIDDEN_INTERVAL_MS,
  TASK_POLL_INTERVAL_MS,
};

function computeCaptchaDerived(merged, prevState) {
  const isTerminal = selectIsTerminal(merged);
  const hasTaskDataCaptcha = Boolean(
    merged.taskData && Object.prototype.hasOwnProperty.call(merged.taskData, 'captcha_prompt'),
  );
  const rawCaptcha = isTerminal
    ? null
    : (hasTaskDataCaptcha ? (merged.taskData.captcha_prompt || null) : (merged.captchaPrompt || null));
  const captchaPrompt = isSameCaptchaPrompt(prevState?.captchaPrompt, rawCaptcha)
    ? (prevState?.captchaPrompt ?? rawCaptcha)
    : rawCaptcha;
  return { captchaPrompt };
}

function computeLivePreviewDerived(merged, prevState) {
  const isTerminal = selectIsTerminal(merged);
  if (isTerminal) {
    return { livePreview: null };
  }
  const hasTaskPreview = Boolean(
    merged.taskData && Object.prototype.hasOwnProperty.call(merged.taskData, 'live_preview'),
  );
  const hasDetailPreview = Boolean(
    merged.details && Object.prototype.hasOwnProperty.call(merged.details, 'live_preview'),
  );
  const rawPreview = hasTaskPreview
    ? normalizeLivePreview(merged.taskData.live_preview)
    : (hasDetailPreview ? normalizeLivePreview(merged.details.live_preview) : (merged.livePreview || null));
  const livePreview = isSameLivePreview(prevState?.livePreview, rawPreview)
    ? (prevState?.livePreview ?? rawPreview)
    : rawPreview;
  return { livePreview };
}

// Module-level singleton runtime engine state (outside Zustand reactive state).
const runtime = createTaskRuntime();

/**
 * Global singleton TaskEngine store (Zustand v5).
 * Consolidates polling into one single-flight engine with dynamic detail
 * subscription (2s/3s/15s), buffered incremental logs, exponential backoff +
 * online recovery, and global interrupt signals.
 */
export const useTaskStore = create((set, get) => {
  const patchState = (updater) => {
    set((state) => {
      const partial = typeof updater === 'function' ? updater(state) : updater;
      if (!partial || typeof partial !== 'object') return state;
      const merged = { ...state, ...partial };
      return {
        ...partial,
        ...computeDerived(merged, state),
        ...computeCaptchaDerived(merged, state),
        ...computeLivePreviewDerived(merged, state),
      };
    });
  };

  const engine = createPollingEngine({ runtime, get, patchState });
  const baseActions = createTaskActions({ runtime, engine, get, set, patchState });

  const attachTask = (...args) => {
    const prevId = get().taskId;
    const result = baseActions.attachTask(...args);
    if (get().taskId !== prevId) {
      patchState({
        ...INITIAL_CAPTCHA_STATE,
        ...INITIAL_LIVE_PREVIEW_STATE,
      });
    }
    return result;
  };

  const resetForLogout = () => {
    baseActions.resetForLogout();
    set({
      ...createInitialTaskState(),
      ...INITIAL_CAPTCHA_STATE,
      ...INITIAL_LIVE_PREVIEW_STATE,
    });
  };

  const submitCaptchaAction = async ({ action, code = '' } = {}) => {
    const state = get();
    const activePrompt = selectCaptchaPrompt(state);
    const { taskId, username, submittingCaptcha, refreshingCaptcha } = state;
    if (!taskId || !activePrompt || submittingCaptcha || refreshingCaptcha) return;

    const normalizedAction = String(action || '').trim().toLowerCase();
    if (!['submit', 'refresh', 'skip'].includes(normalizedAction)) return;

    abortController(runtime.actionControllers.captcha);
    const controller = new AbortController();
    runtime.actionControllers.captcha = controller;
    const generation = runtime.generation;
    const isCurrent = () => generation === runtime.generation
      && !controller.signal.aborted
      && runtime.actionControllers.captcha === controller;

    if (normalizedAction === 'refresh') {
      patchState({ refreshingCaptcha: true, captchaError: '' });
    } else {
      patchState({ submittingCaptcha: true, captchaError: '' });
    }

    try {
      const payload = {
        username: username || '',
        action: normalizedAction,
        ...(normalizedAction === 'submit' ? { code: String(code || '').trim() } : {}),
        ...(activePrompt.captcha_id ? { captcha_id: activePrompt.captcha_id } : {}),
      };
      const response = await api.post(
        `/task/${encodeURIComponent(taskId)}/captcha`,
        payload,
        { signal: controller.signal },
      );
      if (!isCurrent()) return;
      if (!response?.data?.status) {
        throw new Error(response?.data?.msg || '验证码操作失败，请重试');
      }
      const data = response.data.data || {};
      if (normalizedAction === 'refresh') {
        const refreshedPrompt = data.captcha_prompt || null;
        if (refreshedPrompt) {
          patchState((cur) => ({
            captchaPrompt: refreshedPrompt,
            taskData: cur.taskData
              ? { ...cur.taskData, captcha_prompt: refreshedPrompt }
              : { captcha_prompt: refreshedPrompt },
          }));
        }
      } else {
        patchState((cur) => {
          const nextData = cur.taskData ? { ...cur.taskData } : null;
          if (nextData) nextData.captcha_prompt = null;
          return {
            minimizedCaptchaId: null,
            captchaPrompt: null,
            taskData: nextData,
          };
        });
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (error?.response?.status === 404) {
        engine.markTaskMissing(generation);
        return;
      }
      patchState({
        captchaError: error?.response?.data?.msg || error?.message || '验证码操作失败，请重试',
      });
    } finally {
      if (runtime.actionControllers.captcha === controller) {
        runtime.actionControllers.captcha = null;
      }
      if (generation === runtime.generation) {
        patchState({
          submittingCaptcha: false,
          refreshingCaptcha: false,
        });
      }
    }
  };

  const minimizeCaptcha = () => {
    const prompt = selectCaptchaPrompt(get());
    if (!prompt) return;
    patchState({ minimizedCaptchaId: prompt.captcha_id || 'pending' });
  };

  const restoreCaptcha = () => {
    patchState({ minimizedCaptchaId: null, captchaError: '' });
  };

  return {
    ...createInitialTaskState(),
    ...INITIAL_CAPTCHA_STATE,
    ...INITIAL_LIVE_PREVIEW_STATE,
    ...baseActions,
    attachTask,
    resetForLogout,
    submitCaptchaAction,
    minimizeCaptcha,
    restoreCaptcha,
  };
});

export default useTaskStore;
