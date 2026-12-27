import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import LoginPage from './LoginPage';
import api from '../../api/axios';
import { SAVED_LOGIN_KEY, SESSION_KEY, sessionStore } from '../../lib/sessionStore';
import { loginLabels } from '../../lib/uiText';

vi.mock('../../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const ok = (data) => ({ data: { status: true, data } });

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
  api.get.mockReset();
  api.post.mockReset();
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
    api.post.mockImplementation(async (url) => {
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
    api.post.mockImplementation(async (url) => {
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
    api.post.mockImplementation(async (url) => {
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
      expect(api.post).toHaveBeenCalledWith('/login/qr/cancel', { qr_token: 'tok-cancel-me' });
    });
  });

  it('auto-switches to QR tab without filling phone input when a remembered QR session expires', async () => {
    await sessionStore.rememberLogin('UID:20481234');
    api.post.mockImplementation(async (url) => {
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
    expect((await screen.findByLabelText(loginLabels.phone)).value).toBe('');
  });

  it('migrates legacy login to cookie-only authentication and falls back to manual login when expired', async () => {
    localStorage.setItem(SAVED_LOGIN_KEY, JSON.stringify({ username: 'alice', password: 'legacy-test-password' }));
    api.post.mockImplementation(async (_url, body) => {
      if (body.use_cookies) throw { response: { status: 401 } };
      return ok({ username: 'alice' });
    });
    const success = vi.fn();
    render(<React.StrictMode><LoginPage onLoginSuccess={success} /></React.StrictMode>);
    await screen.findByText('保存的登录会话不可用，请输入密码重新登录');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][1]).toEqual({ username: 'alice', password: '', use_cookies: true });
    expect(localStorage.getItem(SAVED_LOGIN_KEY)).toBeNull();
    expect(screen.getByLabelText(loginLabels.password).value).toBe('');
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'new-test-password' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
    await waitFor(() => expect(success).toHaveBeenCalledOnce());
    expect(success.mock.calls[0][0]).toEqual({ username: 'alice', password: '', use_cookies: true });
    expect(localStorage.getItem(SESSION_KEY)).not.toContain('password');
  });

  it('displays display_name instead of phone number or UID in top-right header for both password and QR login', async () => {
    api.get.mockImplementation(async (url) => {
      if (url === '/config') return ok({});
      throw new Error(`Unexpected GET ${url}`);
    });
    api.post.mockImplementation(async (url, body) => {
      if (url === '/login') {
        return ok({ username: body.username, display_name: '王小明' });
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
    api.post.mockImplementation(async (url, body) => {
      if (url === '/login') {
        return ok({ username: body.username, display_name: '张同学' });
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
});
