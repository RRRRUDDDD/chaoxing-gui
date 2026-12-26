import { create } from 'zustand';
import { sessionStore } from '../lib/sessionStore';
import { useTaskStore } from './useTaskStore';
import { useUiStore } from './useUiStore';

export const PREVIEW_USER = Object.freeze({
  username: '138****0000',
  display_name: '演示用户',
  password: '',
  use_cookies: true,
});

/**
 * Parses ?preview=courses|progress from window.location.search (100% compatible with HashRouter).
 */
export function readPreviewMode(search) {
  const raw = typeof search === 'string'
    ? search
    : (typeof window !== 'undefined' ? window.location.search : '');
  const mode = new URLSearchParams(raw).get('preview');
  return mode === 'courses' || mode === 'progress' ? mode : null;
}

/**
 * In-memory account credentials helper for backend requests (never persisted to storage).
 */
export function getAccountCredentials(userInfo) {
  if (!userInfo?.username) return null;
  return {
    username: userInfo.username,
    password: userInfo.password || '',
    use_cookies: userInfo.use_cookies === true,
  };
}

function normalizeUserInfo(user) {
  if (!user || typeof user !== 'object' || typeof user.username !== 'string' || !user.username.trim()) {
    throw new Error('用户信息无效');
  }
  const username = user.username.trim();
  return {
    username,
    display_name: typeof user.display_name === 'string' && user.display_name.trim()
      ? user.display_name.trim()
      : username,
    password: typeof user.password === 'string' ? user.password : '',
    use_cookies: user.use_cookies === true,
  };
}

/**
 * Global Session Store (Zustand v5).
 * Strictly delegates all persistence to web/src/lib/sessionStore.js and never
 * reads or writes localStorage directly.
 */
export const useSessionStore = create((set, get) => ({
  userInfo: null,
  isAuthenticated: false,
  previewMode: null,
  sessionGeneration: 0,
  isRestoring: false,
  isLoggingOut: false,
  sessionError: '',

  initFromPreview(search) {
    const mode = readPreviewMode(search);
    if (!mode) {
      set({ previewMode: null });
      return null;
    }
    const nextGeneration = get().sessionGeneration + 1;
    set({
      userInfo: { ...PREVIEW_USER },
      isAuthenticated: true,
      previewMode: mode,
      sessionGeneration: nextGeneration,
      isRestoring: false,
      isLoggingOut: false,
      sessionError: '',
    });
    return mode;
  },

  setRestoring(isRestoring) {
    set({ isRestoring: Boolean(isRestoring) });
  },

  async setAuthenticatedUser(user, { persist = true } = {}) {
    if (get().isLoggingOut) return null;
    const normalized = normalizeUserInfo(user);
    const generation = get().sessionGeneration + 1;

    set({
      userInfo: normalized,
      isAuthenticated: true,
      previewMode: null,
      sessionGeneration: generation,
      isRestoring: false,
      sessionError: '',
    });

    if (persist) {
      await sessionStore.rememberLogin(normalized.username);
      if (get().sessionGeneration !== generation) {
        return null;
      }
    }

    return { userInfo: normalized, sessionGeneration: generation };
  },

  async logout({ onBeforeClear } = {}) {
    if (get().isLoggingOut) return false;
    const generation = get().sessionGeneration + 1;

    set({
      sessionGeneration: generation,
      isLoggingOut: true,
      sessionError: '',
    });

    if (typeof onBeforeClear === 'function') {
      await onBeforeClear();
    }

    // Abort in-flight task controllers and pause polling immediately so no
    // stale request can land while asynchronous storage cleanup is pending.
    // Keep coursesDraft/userInfo until sessionStore.clear() succeeds so a
    // failed logout leaves the user cleanly logged in and able to retry.
    useTaskStore.getState().abortInFlightForLogout();

    try {
      await sessionStore.clear();
      if (get().sessionGeneration !== generation) return false;
      useTaskStore.getState().resetForLogout();
      useUiStore.getState().resetForLogout();
      set({
        userInfo: null,
        isAuthenticated: false,
        previewMode: null,
        isRestoring: false,
        isLoggingOut: false,
        sessionError: '',
      });
      return true;
    } catch (error) {
      if (get().sessionGeneration === generation) {
        set({
          isLoggingOut: false,
          sessionError: '清除保存的账号失败，请重试退出登录',
        });
      }
      throw error;
    }
  },

  clearSession() {
    const generation = get().sessionGeneration + 1;
    useTaskStore.getState().resetForLogout();
    useUiStore.getState().resetForLogout();
    set({
      userInfo: null,
      isAuthenticated: false,
      previewMode: null,
      sessionGeneration: generation,
      isRestoring: false,
      isLoggingOut: false,
      sessionError: '',
    });
  },
}));

export default useSessionStore;
