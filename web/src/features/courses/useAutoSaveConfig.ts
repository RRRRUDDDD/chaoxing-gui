import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import api from '../../api/axios';
import { configSnapshot } from '../../lib/courseSelection';
import { configSavedMessage } from '../../lib/uiText';
import type { StudySettings } from './courseToolHelpers';

export const AUTO_SAVE_DELAY_MS = 500;

export interface SaveStatus {
  type: 'success' | 'error';
  message: string;
  snapshot: string;
}

export interface UseAutoSaveConfigOptions {
  username: string;
  settings: StudySettings;
  selectedCourses: string[];
  initialSavedSnapshot?: string | null;
  initialSaveStatus?: SaveStatus | null;
  enabled?: boolean;
  canPersist?: boolean;
  preview?: boolean;
  delayMs?: number;
}

export interface UseAutoSaveConfigReturn {
  currentSnapshot: string;
  savedSnapshot: string | null;
  setSavedSnapshot: Dispatch<SetStateAction<string | null>>;
  dirty: boolean;
  saving: boolean;
  saveStatus: SaveStatus | null;
  retry: () => Promise<boolean>;
  flush: () => Promise<boolean>;
  abortInFlight: () => void;
}

interface ConfigSaveResponse {
  status?: boolean;
  msg?: string;
}

interface LatestSaveState {
  username: string;
  settings: StudySettings;
  selectedCourses: string[];
  savedSnapshot: string | null;
  currentSnapshot: string;
  canPersist: boolean;
  preview: boolean;
}

/**
 * 500ms debounced configuration auto-save engine extracted from CourseSelection:
 * - Canonical `configSnapshot` comparison: reverting edits back to saved baseline skips redundant POST
 * - Single-flight serial queuing: edits during an in-flight save queue cleanly and run after completion
 * - Account switch & unmount AbortController cancellation
 * - Failure exposes `role="alert"` status and manual `retry()` without infinite retry loops
 * - Exposes `flush()` for immediate persistence before navigation or task start
 */
export function useAutoSaveConfig({
  username,
  settings,
  selectedCourses,
  initialSavedSnapshot = null,
  initialSaveStatus = null,
  enabled = true,
  canPersist = true,
  preview = false,
  delayMs = AUTO_SAVE_DELAY_MS,
}: UseAutoSaveConfigOptions): UseAutoSaveConfigReturn {
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(initialSavedSnapshot);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus | null>(initialSaveStatus);

  const currentSnapshot = useMemo(
    () => configSnapshot(settings, username, selectedCourses),
    [settings, username, selectedCourses],
  );

  const saveControllerRef = useRef<AbortController | null>(null);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const latestRef = useRef<LatestSaveState>({
    username,
    settings,
    selectedCourses,
    savedSnapshot,
    currentSnapshot,
    canPersist,
    preview,
  });

  useEffect(() => {
    latestRef.current = {
      username,
      settings,
      selectedCourses,
      savedSnapshot,
      currentSnapshot,
      canPersist,
      preview,
    };
  }, [username, settings, selectedCourses, savedSnapshot, currentSnapshot, canPersist, preview]);

  const clearTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const abortInFlight = useCallback(() => {
    clearTimer();
    saveControllerRef.current?.abort();
    saveControllerRef.current = null;
    savePromiseRef.current = null;
  }, [clearTimer]);

  // Abort in-flight request and pending timer whenever account changes or hook unmounts.
  useEffect(() => () => {
    abortInFlight();
  }, [username, abortInFlight]);

  const persistConfig = useCallback(async (
    snapshot: string,
    nextSettings: StudySettings,
    nextSelectedCourses: string[],
  ): Promise<boolean> => {
    const state = latestRef.current;
    if (!state.canPersist) return false;
    if (state.preview) {
      setSavedSnapshot(snapshot);
      setSaveStatus({ type: 'success', message: '演示配置已保存', snapshot });
      return true;
    }
    if (saveControllerRef.current && !saveControllerRef.current.signal.aborted && savePromiseRef.current) {
      return savePromiseRef.current;
    }
    const controller = new AbortController();
    saveControllerRef.current = controller;

    const promiseBox: { current: Promise<boolean> | null } = { current: null };
    const run = (async (): Promise<boolean> => {
      try {
        setSaving(true);
        setSaveStatus(null);
        const payload = {
          settings: nextSettings,
          selectedCoursesByAccount: { [state.username]: nextSelectedCourses },
        };
        const response = await api.post<ConfigSaveResponse>('/config', payload, { signal: controller.signal });
        if (controller.signal.aborted) return false;
        if (!response.data?.status) {
          setSaveStatus({
            type: 'error',
            message: response.data?.msg || '保存失败，请重试',
            snapshot,
          });
          return false;
        }
        setSavedSnapshot(snapshot);
        setSaveStatus({ type: 'success', message: configSavedMessage, snapshot });
        return true;
      } catch {
        if (!controller.signal.aborted) {
          setSaveStatus({ type: 'error', message: '保存请求失败，请重试', snapshot });
        }
        return false;
      } finally {
        if (!controller.signal.aborted) setSaving(false);
        if (saveControllerRef.current === controller) saveControllerRef.current = null;
        if (savePromiseRef.current === promiseBox.current) savePromiseRef.current = null;
      }
    })();

    promiseBox.current = run;
    savePromiseRef.current = run;
    return run;
  }, []);

  const dirty = savedSnapshot !== null && currentSnapshot !== savedSnapshot;
  const visibleSaveStatus = saveStatus && saveStatus.snapshot === currentSnapshot ? saveStatus : null;
  const saveFailedForCurrent = saveStatus?.type === 'error' && saveStatus.snapshot === currentSnapshot;

  // Debounced auto-save loop (halted when current snapshot already failed to avoid infinite loops).
  useEffect(() => {
    if (!enabled || !canPersist || !dirty || saving || saveFailedForCurrent) {
      clearTimer();
      return undefined;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void persistConfig(currentSnapshot, settings, selectedCourses);
    }, delayMs);
    return clearTimer;
  }, [
    enabled,
    canPersist,
    dirty,
    saving,
    saveFailedForCurrent,
    currentSnapshot,
    settings,
    selectedCourses,
    delayMs,
    persistConfig,
    clearTimer,
  ]);

  const retry = useCallback(() => {
    clearTimer();
    const state = latestRef.current;
    return persistConfig(state.currentSnapshot, state.settings, state.selectedCourses);
  }, [clearTimer, persistConfig]);

  const flush = useCallback(async () => {
    clearTimer();
    const inflight = savePromiseRef.current;
    if (inflight) {
      await inflight.catch(() => {});
    }
    const state = latestRef.current;
    const isStillDirty = state.savedSnapshot !== null && state.currentSnapshot !== state.savedSnapshot;
    if (!isStillDirty || !state.canPersist) {
      return true;
    }
    return persistConfig(state.currentSnapshot, state.settings, state.selectedCourses);
  }, [clearTimer, persistConfig]);

  return {
    currentSnapshot,
    savedSnapshot,
    setSavedSnapshot,
    dirty,
    saving,
    saveStatus: visibleSaveStatus,
    retry,
    flush,
    abortInFlight,
  };
}

export default useAutoSaveConfig;
