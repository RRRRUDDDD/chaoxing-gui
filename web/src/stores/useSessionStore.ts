import { create } from 'zustand';
import { sessionStore } from '../lib/sessionStore';
import { useTaskStore } from './useTaskStore';
import { useUiStore } from './useUiStore';

export type PreviewMode = 'courses' | 'progress';

export interface UserInfo {
  username: string;
  display_name: string;
  password: string;
  use_cookies: boolean;
}

export interface UserInfoInput {
  username: string;
  display_name?: string;
  password?: string;
  use_cookies?: boolean;
}

export interface AccountCredentials {
  username: string;
  password: string;
  use_cookies: boolean;
}

export interface AuthErrorOutcome {
  transient: boolean;
  preservedSession: boolean;
  message: string;
}

export interface SetAuthenticatedUserOptions {
  persist?: boolean;
}

export interface SetAuthenticatedUserResult {
  userInfo: UserInfo;
  sessionGeneration: number;
}

export interface LogoutOptions {
  onBeforeClear?: () => void | Promise<void>;
}

export interface SessionStoreState {
  userInfo: UserInfo | null;
  isAuthenticated: boolean;
  previewMode: PreviewMode | null;
  sessionGeneration: number;
  isRestoring: boolean;
  isLoggingOut: boolean;
  sessionError: string;
  transientError: string;

  initFromPreview: (search?: string) => PreviewMode | null;
  setRestoring: (isRestoring: boolean) => void;
  clearTransientError: () => void;
  recordAuthError: (errorOrResponse: unknown, fallback?: string) => AuthErrorOutcome;
  setAuthenticatedUser: (
    user: UserInfoInput,
    options?: SetAuthenticatedUserOptions,
  ) => Promise<SetAuthenticatedUserResult | null>;
  logout: (options?: LogoutOptions) => Promise<boolean>;
  clearSession: () => void;
}

interface ErrorPayloadLike {
  msg?: unknown;
  transient?: unknown;
  error_kind?: unknown;
}

interface ErrorOrResponseLike {
  status?: unknown;
  data?: unknown;
  response?: {
    status?: unknown;
    data?: unknown;
  };
}

export const DEFAULT_TRANSIENT_NETWORK_HINT = (
  '网络连接或 TLS 握手异常，请排查系统代理、Watt Toolkit 或杀毒软件的 HTTPS 扫描设置后重试'
);

const TRANSIENT_ERROR_KINDS = new Set(['tls_error', 'network_error', 'http_error']);

function extractErrorPayload(errorOrResponse: unknown): ErrorPayloadLike | null {
  if (!errorOrResponse || typeof errorOrResponse !== 'object') return null;
  const candidate = errorOrResponse as ErrorOrResponseLike;
  if (candidate.response && candidate.response.data && typeof candidate.response.data === 'object') {
    return candidate.response.data as ErrorPayloadLike;
  }
  if (candidate.data && typeof candidate.data === 'object') {
    return candidate.data as ErrorPayloadLike;
  }
  return errorOrResponse as ErrorPayloadLike;
}

function extractHttpStatus(errorOrResponse: unknown): number | null {
  if (!errorOrResponse || typeof errorOrResponse !== 'object') return null;
  const candidate = errorOrResponse as ErrorOrResponseLike;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  if (typeof candidate.status === 'number') return candidate.status;
  return null;
}

/**
 * Returns true when a /api/login or /api/courses failure is a transient TLS/network/upstream
 * failure (HTTP 502 or JSON `transient: true` / transient `error_kind`) rather than expired cookies.
 */
export function isTransientNetworkError(errorOrResponse: unknown): boolean {
  if (!errorOrResponse || typeof errorOrResponse !== 'object') return false;
  if (extractHttpStatus(errorOrResponse) === 502) return true;
  const payload = extractErrorPayload(errorOrResponse);
  if (!payload || typeof payload !== 'object') return false;
  if (payload.transient === true) return true;
  return typeof payload.error_kind === 'string' && TRANSIENT_ERROR_KINDS.has(payload.error_kind);
}

/**
 * Extracts backend `msg` from an axios error or response object, falling back to a clear
 * TLS/network hint for transient failures.
 */
export function getAuthErrorMessage(errorOrResponse: unknown, fallback = ''): string {
  const payload = extractErrorPayload(errorOrResponse);
  if (typeof payload?.msg === 'string' && payload.msg.trim()) {
    return payload.msg.trim();
  }
  if (isTransientNetworkError(errorOrResponse)) {
    return fallback || DEFAULT_TRANSIENT_NETWORK_HINT;
  }
  return fallback;
}

export const PREVIEW_USER: Readonly<UserInfo> = Object.freeze({
  username: '138****0000',
  display_name: '演示用户',
  password: '',
  use_cookies: true,
});

/**
 * Parses ?preview=courses|progress from window.location.search (100% compatible with HashRouter).
 */
export function readPreviewMode(search?: string): PreviewMode | null {
  const raw = typeof search === 'string'
    ? search
    : (typeof window !== 'undefined' ? window.location.search : '');
  const mode = new URLSearchParams(raw).get('preview');
  return mode === 'courses' || mode === 'progress' ? mode : null;
}

/**
 * In-memory account credentials helper for backend requests (never persisted to storage).
 */
export function getAccountCredentials(userInfo: UserInfoInput | null | undefined): AccountCredentials | null {
  if (!userInfo?.username) return null;
  return {
    username: userInfo.username,
    password: userInfo.password || '',
    use_cookies: userInfo.use_cookies === true,
  };
}

function normalizeUserInfo(user: UserInfoInput | null | undefined): UserInfo {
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
 * Strictly delegates all persistence to web/src/lib/sessionStore.ts and never
 * reads or writes localStorage directly.
 */
export const useSessionStore = create<SessionStoreState>((set, get) => ({
  userInfo: null,
  isAuthenticated: false,
  previewMode: null,
  sessionGeneration: 0,
  isRestoring: false,
  isLoggingOut: false,
  sessionError: '',
  transientError: '',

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
      transientError: '',
    });
    return mode;
  },

  setRestoring(isRestoring) {
    set({ isRestoring: Boolean(isRestoring) });
  },

  clearTransientError() {
    set({ transientError: '' });
  },

  recordAuthError(errorOrResponse, fallback = '') {
    const transient = isTransientNetworkError(errorOrResponse);
    const message = getAuthErrorMessage(
      errorOrResponse,
      fallback || (transient ? DEFAULT_TRANSIENT_NETWORK_HINT : ''),
    );
    if (transient) {
      // Transient 502 / network / TLS errors MUST preserve local login state and session.
      set({ transientError: message });
      return { transient: true, preservedSession: true, message };
    }
    set({ transientError: '' });
    return { transient: false, preservedSession: false, message };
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
      transientError: '',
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
        transientError: '',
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
      transientError: '',
    });
  },
}));

export default useSessionStore;
