import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import LoginPage from './LoginPage';
import api from '../../api/axios';
import { SAVED_LOGIN_KEY, SESSION_KEY, sessionStore } from '../../lib/sessionStore';
import { loginLabels } from '../../lib/uiText';

vi.mock('../../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};
const ok = <T,>(data: T) => ({ data: { status: true, data } });

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  mockedApi.get.mockReset();
  mockedApi.post.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

describe('LoginPage QR code & session migration flows', () => {
  it('switches to QR tab, polls waiting -> scanned -> confirmed, remembers UID login, and invokes onLoginSuccess', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let pollCount = 0;
    mockedApi.post.mockImplementation(async (url: string) => {
      if (url === '/login/qr/create') {
        return ok({ qr_token: 'qr-tok-1', qr_image: 'data:image/jpeg;base64,AAAA', expires_in: 180 });
      }
      if (url === '/login/qr/status') {
        pollCount += 1;
        if (pollCount === 1) return ok({ state: 'waiting', msg: '请扫码' });
        if (pollCount === 2) return ok({ state: 'scanned', msg: '已扫描', nickname: '张同学', uid: '20481234' });
        return ok({ state: 'confirmed', msg: '登录成功', username: 'UID:20481234', nickname: '张同学', uid: '20481234' });
      }
      if (url === '/login/qr/cancel') return ok({});
      throw new Error(`Unexpected POST ${url}`);
    });

    const onLoginSuccess = vi.fn();
    render(<LoginPage onLoginSuccess={onLoginSuccess} />);

    // Default tab remains password login.
    await screen.findByLabelText(loginLabels.phone);
    fireEvent.click(screen.getByRole('radio', { name: loginLabels.qrTab }));

    const img = await screen.findByAltText('学习通扫码登录二维码');
    expect(img.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA');

    // Poll 1: waiting
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(pollCount).toBe(1);

    // Poll 2: scanned
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await screen.findByText('已扫描');
    expect(screen.getByText('张同学')).toBeTruthy();

    // Poll 3: confirmed (1500ms interval after scan)
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledOnce());
    expect(onLoginSuccess).toHaveBeenCalledWith(
      { username: 'UID:20481234', display_name: '张同学', password: '', use_cookies: true },
      '',
    );
    expect((await sessionStore.read()).login).toEqual({ username: 'UID:20481234', use_cookies: true });
  });

  it('handles expired QR code and refreshes with a new token', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let createCount = 0;
    mockedApi.post.mockImplementation(async (url: string) => {
      if (url === '/login/qr/create') {
        createCount += 1;
        return ok({ qr_token: `tok-${createCount}`, qr_image: `data:image/jpeg;base64,IMG${createCount}`, expires_in: 180 });
      }
      if (url === '/login/qr/status') {
        return ok({ state: 'expired', msg: '二维码已失效，请点击刷新' });
      }
      if (url === '/login/qr/cancel') return ok({});
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<LoginPage onLoginSuccess={vi.fn()} />);
    await screen.findByLabelText(loginLabels.phone);
    fireEvent.click(screen.getByRole('radio', { name: loginLabels.qrTab }));
    await screen.findByAltText('学习通扫码登录二维码');

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await screen.findByText('二维码已失效');

    fireEvent.click(screen.getByRole('button', { name: loginLabels.qrRefresh }));
    await waitFor(() => expect(createCount).toBe(2));
    expect((await screen.findByAltText('学习通扫码登录二维码')).getAttribute('src')).toBe('data:image/jpeg;base64,IMG2');
  });

  it('cancels active QR session when switching back to password tab', async () => {
    mockedApi.post.mockImplementation(async (url: string) => {
      if (url === '/login/qr/create') {
        return ok({ qr_token: 'tok-cancel-me', qr_image: 'data:image/jpeg;base64,AAAA', expires_in: 180 });
      }
      if (url === '/login/qr/cancel') return ok({});
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<LoginPage onLoginSuccess={vi.fn()} />);
    await screen.findByLabelText(loginLabels.phone);
    fireEvent.click(screen.getByRole('radio', { name: loginLabels.qrTab }));
    await screen.findByAltText('学习通扫码登录二维码');

    fireEvent.click(screen.getByRole('radio', { name: loginLabels.passwordTab }));
    await screen.findByLabelText(loginLabels.phone);
    await waitFor(() => {
      expect(mockedApi.post).toHaveBeenCalledWith('/login/qr/cancel', { qr_token: 'tok-cancel-me' });
    });
  });

  it('auto-switches to QR tab without filling phone input when a remembered QR session expires', async () => {
    await sessionStore.rememberLogin('UID:20481234');
    mockedApi.post.mockImplementation(async (url: string) => {
      if (url === '/login') throw { response: { status: 401 } };
      if (url === '/login/qr/create') {
        return ok({ qr_token: 'tok-relogin', qr_image: 'data:image/jpeg;base64,RELOGIN', expires_in: 180 });
      }
      if (url === '/login/qr/cancel') return ok({});
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<LoginPage onLoginSuccess={vi.fn()} />);
    await screen.findByText('保存的扫码登录会话已失效，请重新扫码或切换密码登录');
    const img = await screen.findByAltText('学习通扫码登录二维码');
    expect(img.getAttribute('src')).toBe('data:image/jpeg;base64,RELOGIN');

    fireEvent.click(screen.getByRole('radio', { name: loginLabels.passwordTab }));
    expect((await screen.findByLabelText<HTMLInputElement>(loginLabels.phone)).value).toBe('');
  });

  it('migrates legacy login to cookie-only authentication and falls back to manual login when expired', async () => {
    localStorage.setItem(SAVED_LOGIN_KEY, JSON.stringify({ username: 'alice', password: 'legacy-test-password' }));
    mockedApi.post.mockImplementation(async (_url: string, body?: unknown) => {
      const payload = body as { use_cookies?: boolean } | undefined;
      if (payload?.use_cookies) throw { response: { status: 401 } };
      return ok({ username: 'alice' });
    });
    const success = vi.fn();
    render(<React.StrictMode><LoginPage onLoginSuccess={success} /></React.StrictMode>);
    await screen.findByText('保存的登录会话不可用，请输入密码重新登录');
    expect(mockedApi.post).toHaveBeenCalledTimes(1);
    expect(mockedApi.post.mock.calls[0][1]).toEqual({ username: 'alice', password: '', use_cookies: true });
    expect(localStorage.getItem(SAVED_LOGIN_KEY)).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>(loginLabels.password).value).toBe('');
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'new-test-password' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
    await waitFor(() => expect(success).toHaveBeenCalledOnce());
    expect(success.mock.calls[0][0]).toEqual({ username: 'alice', password: '', use_cookies: true });
    expect(localStorage.getItem(SESSION_KEY)).not.toContain('password');
  });

  it('displays display_name instead of phone number or UID in top-right header for both password and QR login', async () => {
    mockedApi.get.mockImplementation(async (url: string) => {
      if (url === '/config') return ok({});
      throw new Error(`Unexpected GET ${url}`);
    });
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') {
        return ok({ username: payload?.username, display_name: '王小明' });
      }
      if (url === '/courses') {
        return ok([{ courseId: 'c1', title: '测试课程' }]);
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const view = render(<App />);
    fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: '13800138000' } });
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));

    expect(await screen.findByText('王小明')).toBeTruthy();
    expect(screen.queryByText('13800138000')).toBeNull();
    view.unmount();

    await sessionStore.rememberLogin('UID:20481234');
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') {
        return ok({ username: payload?.username, display_name: '张同学' });
      }
      if (url === '/courses') {
        return ok([{ courseId: 'c1', title: '测试课程' }]);
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<App />);
    expect(await screen.findByText('张同学')).toBeTruthy();
    expect(screen.queryByText('UID:20481234')).toBeNull();
  });

  it('surfaces backend TLS/network hint on 502 during saved cookie restore without clearing session and recovers on retry', async () => {
    const tlsHint = '无法建立到超星的加密连接（SSL/TLS 错误）。请排查 Watt Toolkit、系统代理或杀软 HTTPS 扫描后重试。';
    await sessionStore.rememberLogin('13800138000');
    const clearSpy = vi.spyOn(sessionStore, 'clear');

    let attempts = 0;
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') {
        attempts += 1;
        if (attempts === 1) {
          throw { response: { status: 502, data: { status: false, transient: true, msg: tlsHint } } };
        }
        return ok({ username: payload?.username, display_name: '王小明' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const onLoginSuccess = vi.fn();
    render(<LoginPage onLoginSuccess={onLoginSuccess} />);

    expect(await screen.findByText(tlsHint)).toBeTruthy();
    expect(screen.queryByText(/保存的登录会话不可用/)).toBeNull();
    expect(screen.queryByText(/Cookies 已失效/i)).toBeNull();
    expect(clearSpy).not.toHaveBeenCalled();
    expect((await sessionStore.read()).login).toEqual({ username: '13800138000', use_cookies: true });

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledOnce());
    expect(attempts).toBe(2);
    expect(mockedApi.post.mock.calls[1][1]).toEqual({ username: '13800138000', password: '', use_cookies: true });
    expect(onLoginSuccess).toHaveBeenCalledWith(
      { username: '13800138000', display_name: '王小明', password: '', use_cookies: true },
      '',
    );
  });

  it('keeps remembered QR session intact on transient: true error without switching to expired QR notice and recovers on retry', async () => {
    const networkHint = '网络连接异常，无法校验登录状态，请检查网络或代理后重试';
    await sessionStore.rememberLogin('UID:20481234');

    let attempts = 0;
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') {
        attempts += 1;
        if (attempts === 1) {
          return { data: { status: false, transient: true, msg: networkHint } };
        }
        return ok({ username: payload?.username, display_name: '张同学' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const onLoginSuccess = vi.fn();
    render(<LoginPage onLoginSuccess={onLoginSuccess} />);

    expect(await screen.findByText(networkHint)).toBeTruthy();
    expect(screen.queryByText(/保存的扫码登录会话已失效/)).toBeNull();
    expect(screen.queryByText(/Cookies 已失效/i)).toBeNull();
    expect(mockedApi.post.mock.calls.filter((call) => call[0] === '/login/qr/create')).toHaveLength(0);
    expect((await sessionStore.read()).login).toEqual({ username: 'UID:20481234', use_cookies: true });

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledOnce());
    expect(attempts).toBe(2);
  });

  it('surfaces backend hint and provides working retry button on manual login 502 error', async () => {
    const tlsHint = '无法建立到超星的加密连接（SSL/TLS 错误）。常见原因是系统代理或杀软 HTTPS 扫描。';
    let attempts = 0;
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') {
        attempts += 1;
        if (attempts === 1) {
          throw { response: { status: 502, data: { status: false, msg: tlsHint } } };
        }
        return ok({ username: payload?.username, display_name: '李同学' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const onLoginSuccess = vi.fn();
    render(<LoginPage onLoginSuccess={onLoginSuccess} />);

    fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: '13900139000' } });
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'pass123' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));

    expect(await screen.findByText(tlsHint)).toBeTruthy();
    expect(screen.queryByText(/Cookies 已失效/i)).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>(loginLabels.phone).value).toBe('13900139000');
    expect(screen.getByLabelText<HTMLInputElement>(loginLabels.password).value).toBe('pass123');

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledOnce());
    expect(attempts).toBe(2);
  });

  it('keeps user authenticated on /courses 502 TLS error without clearing session and recovers on reload', async () => {
    const tlsHint = '无法建立到超星的加密连接（SSL/TLS 错误）。请关闭 Watt Toolkit 或杀毒软件 HTTPS 扫描后重试。';
    await sessionStore.rememberLogin('13800138000');
    const clearSpy = vi.spyOn(sessionStore, 'clear');

    let courseAttempts = 0;
    mockedApi.get.mockImplementation(async (url: string) => {
      if (url === '/config') return ok({});
      throw new Error(`Unexpected GET ${url}`);
    });
    mockedApi.post.mockImplementation(async (url: string, body?: unknown) => {
      const payload = body as { username?: string } | undefined;
      if (url === '/login') return ok({ username: payload?.username, display_name: '王小明' });
      if (url === '/courses') {
        courseAttempts += 1;
        if (courseAttempts === 1) {
          throw { response: { status: 502, data: { status: false, transient: true, msg: tlsHint } } };
        }
        return ok([{ courseId: 'c1', title: '高等数学' }]);
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<App />);

    expect(await screen.findByText(tlsHint)).toBeTruthy();
    expect(screen.getByText('王小明')).toBeTruthy();
    expect(screen.queryByText(/Cookies 已失效/i)).toBeNull();
    expect(screen.queryByLabelText(loginLabels.password)).toBeNull();
    expect(clearSpy).not.toHaveBeenCalled();
    expect((await sessionStore.read()).login).toEqual({ username: '13800138000', use_cookies: true });

    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByRole('button', { name: /高等数学/ })).toBeTruthy();
    expect(courseAttempts).toBe(2);
  });
});
