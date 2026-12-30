import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '../lib/sessionStore';
import {
  useSessionStore,
  PREVIEW_USER,
  DEFAULT_TRANSIENT_NETWORK_HINT,
  readPreviewMode,
  getAccountCredentials,
  isTransientNetworkError,
  getAuthErrorMessage,
} from './useSessionStore';
import { useTaskStore } from './useTaskStore';
import { useUiStore } from './useUiStore';

beforeEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
  useSessionStore.getState().clearSession();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/');
  useSessionStore.getState().clearSession();
});

describe('useSessionStore', () => {
  it('recognizes ?preview=courses and ?preview=progress cleanly alongside HashRouter hashes', () => {
    window.history.replaceState({}, '', '/?preview=courses#/login');
    expect(readPreviewMode()).toBe('courses');
    const modeCourses = useSessionStore.getState().initFromPreview();
    expect(modeCourses).toBe('courses');
    expect(useSessionStore.getState().previewMode).toBe('courses');
    expect(useSessionStore.getState().isAuthenticated).toBe(true);
    expect(useSessionStore.getState().userInfo).toEqual(PREVIEW_USER);

    window.history.replaceState({}, '', '/?preview=progress#/monitor');
    const modeProgress = useSessionStore.getState().initFromPreview();
    expect(modeProgress).toBe('progress');
    expect(useSessionStore.getState().previewMode).toBe('progress');

    // Invalid preview param is ignored
    window.history.replaceState({}, '', '/?preview=admin#/login');
    expect(readPreviewMode()).toBeNull();
    expect(useSessionStore.getState().initFromPreview()).toBeNull();
    expect(useSessionStore.getState().previewMode).toBeNull();
  });

  it('persists only username through sessionStore.rememberLogin and never writes localStorage directly', async () => {
    const rememberSpy = vi.spyOn(sessionStore, 'rememberLogin').mockResolvedValue({
      version: 1,
      login: { username: '13800138000', use_cookies: true },
      activeTask: null,
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    const genBefore = useSessionStore.getState().sessionGeneration;
    const result = await useSessionStore.getState().setAuthenticatedUser(
      { username: '13800138000', display_name: '张三', password: 'secret-in-memory', use_cookies: false },
      { persist: true },
    );

    expect(result?.sessionGeneration).toBe(genBefore + 1);
    expect(useSessionStore.getState().isAuthenticated).toBe(true);
    expect(useSessionStore.getState().userInfo).toEqual({
      username: '13800138000',
      display_name: '张三',
      password: 'secret-in-memory',
      use_cookies: false,
    });
    expect(getAccountCredentials(useSessionStore.getState().userInfo)).toEqual({
      username: '13800138000',
      password: 'secret-in-memory',
      use_cookies: false,
    });
    expect(rememberSpy).toHaveBeenCalledExactlyOnceWith('13800138000');
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('increments sessionGeneration, resets taskStore and uiStore, and clears sessionStore on logout', async () => {
    vi.spyOn(sessionStore, 'rememberLogin').mockResolvedValue({
      version: 1,
      login: { username: 'alice', use_cookies: true },
      activeTask: null,
    });
    const clearSpy = vi.spyOn(sessionStore, 'clear').mockResolvedValue({
      version: 1,
      login: null,
      activeTask: null,
    });
    const resetTaskSpy = vi.spyOn(useTaskStore.getState(), 'resetForLogout');
    const resetUiSpy = vi.spyOn(useUiStore.getState(), 'resetForLogout');
    const onBeforeClear = vi.fn();

    await useSessionStore.getState().setAuthenticatedUser({ username: 'alice', use_cookies: true });
    useUiStore.getState().openCopilot({ prefillPrompt: '帮我总结', sourceChip: { id: 'c1', type: 'course', label: '高数' } });
    useUiStore.getState().setSettingsDirty('ai', 2);

    const genBeforeLogout = useSessionStore.getState().sessionGeneration;
    const ok = await useSessionStore.getState().logout({ onBeforeClear });

    expect(ok).toBe(true);
    expect(onBeforeClear).toHaveBeenCalledOnce();
    expect(resetTaskSpy).toHaveBeenCalledOnce();
    expect(resetUiSpy).toHaveBeenCalledOnce();
    expect(clearSpy).toHaveBeenCalledOnce();
    expect(useSessionStore.getState().sessionGeneration).toBe(genBeforeLogout + 1);
    expect(useSessionStore.getState().isAuthenticated).toBe(false);
    expect(useSessionStore.getState().userInfo).toBeNull();
    expect(useUiStore.getState().copilotOpen).toBe(false);
    expect(useUiStore.getState().settingsDirtyCount).toBe(0);
  });

  it('guards against logout races and reports storage clear failures cleanly', async () => {
    vi.spyOn(sessionStore, 'clear').mockRejectedValue(new Error('disk error'));
    await useSessionStore.getState().setAuthenticatedUser({ username: 'alice', use_cookies: true }, { persist: false });

    const genBefore = useSessionStore.getState().sessionGeneration;
    await expect(useSessionStore.getState().logout()).rejects.toThrow('disk error');
    expect(useSessionStore.getState().sessionGeneration).toBe(genBefore + 1);
    expect(useSessionStore.getState().isLoggingOut).toBe(false);
    expect(useSessionStore.getState().sessionError).toContain('清除保存的账号失败');
  });

  it('classifies HTTP 502 and transient: true errors without clearing active session or local storage', async () => {
    const clearSpy = vi.spyOn(sessionStore, 'clear');
    await useSessionStore.getState().setAuthenticatedUser(
      { username: 'alice', display_name: '爱丽丝', use_cookies: true },
      { persist: false },
    );

    const tlsHint = '无法建立到超星的加密连接（SSL/TLS 错误）。请关闭 Watt Toolkit 或杀软 HTTPS 扫描后重试。';
    const err502 = { response: { status: 502, data: { status: false, msg: tlsHint } } };
    const errTransient = { response: { status: 401, data: { status: false, transient: true, msg: tlsHint } } };
    const err401Expired = { response: { status: 401, data: { status: false, msg: 'cookies 已失效' } } };

    expect(isTransientNetworkError(err502)).toBe(true);
    expect(isTransientNetworkError(errTransient)).toBe(true);
    expect(isTransientNetworkError({ status: 502 })).toBe(true);
    expect(isTransientNetworkError({ data: { status: false, transient: true } })).toBe(true);
    expect(isTransientNetworkError(err401Expired)).toBe(false);

    expect(getAuthErrorMessage(err502)).toBe(tlsHint);
    expect(getAuthErrorMessage({ response: { status: 502, data: {} } })).toBe(DEFAULT_TRANSIENT_NETWORK_HINT);

    const outcome = useSessionStore.getState().recordAuthError(err502);
    expect(outcome).toEqual({
      transient: true,
      preservedSession: true,
      message: tlsHint,
    });
    expect(useSessionStore.getState().isAuthenticated).toBe(true);
    expect(useSessionStore.getState().userInfo?.username).toBe('alice');
    expect(useSessionStore.getState().transientError).toBe(tlsHint);
    expect(clearSpy).not.toHaveBeenCalled();

    useSessionStore.getState().clearTransientError();
    expect(useSessionStore.getState().transientError).toBe('');
  });
});
