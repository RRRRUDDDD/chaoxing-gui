import { create } from 'zustand';
import { createTaskActions } from './taskActions';
import { createPollingEngine, createTaskRuntime } from './taskPollingEngine';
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
      return { ...partial, ...computeDerived(merged, state) };
    });
  };

  const engine = createPollingEngine({ runtime, get, patchState });
  const actions = createTaskActions({ runtime, engine, get, set, patchState });

  return {
    ...createInitialTaskState(),
    ...actions,
  };
});

export default useTaskStore;
