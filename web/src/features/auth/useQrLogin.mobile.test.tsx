import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api/axios';
import { FloatingTaskPill } from '../../shell/FloatingTaskPill';
import { useTaskStore } from '../../stores/useTaskStore';
import { useQrLogin } from './useQrLogin';

vi.mock('../../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

describe('Phase 4: single-device QR background preservation & minimized Captcha restore', () => {
  const origVisibilityState = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    if (origVisibilityState) {
      Object.defineProperty(document, 'visibilityState', origVisibilityState);
    }
    useTaskStore.setState({
      taskId: null,
      status: null,
      taskData: null,
      details: null,
      captchaPrompt: null,
      minimizedCaptchaId: null,
    });
  });

  it('pauses QR polling when backgrounded without cancelling token and resumes on foreground', async () => {
    vi.useFakeTimers();
    let visState: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visState,
    });

    const mockedPost = vi.mocked(api.post);
    mockedPost.mockImplementation(async (url: string) => {
      if (url === '/login/qr/create') {
        return {
          data: {
            status: true,
            data: { qr_token: 'qr-tok-1', qr_image: 'data:image/png;base64,iVBORw0KGgo=' },
          },
        };
      }
      if (url === '/login/qr/status') {
        return {
          data: {
            status: true,
            data: { state: 'waiting' },
          },
        };
      }
      return { data: { status: true } };
    });

    const { result, unmount } = renderHook(() => useQrLogin());

    await act(async () => {
      await result.current.startQrLogin();
    });
    expect(result.current.qrState).toBe('waiting');

    // User switches out to Chaoxing APP to scan saved QR image
    act(() => {
      visState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Advance 20 seconds in background: zero status polls and zero cancel calls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(mockedPost).not.toHaveBeenCalledWith('/login/qr/cancel', expect.anything());
    expect(result.current.qrState).toBe('waiting');

    // User returns to foreground -> immediate poll resumes
    await act(async () => {
      visState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(mockedPost).toHaveBeenCalledWith(
      '/login/qr/status',
      { qr_token: 'qr-tok-1' },
      expect.objectContaining({ timeout: 10000 }),
    );
    unmount();
  });

  it('surfaces minimized CaptchaModal on FloatingTaskPill and restores it on click', () => {
    const restoreSpy = vi.fn();
    useTaskStore.setState({
      taskId: 'task-cap-1',
      status: 'running',
      isRunning: true,
      taskData: {
        status: 'running',
        captcha_prompt: {
          captcha_id: 'cap-1',
          image_data_url: 'data:image/png;base64,AAAA',
        },
      },
      captchaPrompt: {
        captcha_id: 'cap-1',
        image_data_url: 'data:image/png;base64,AAAA',
      },
      minimizedCaptchaId: 'cap-1',
      restoreCaptcha: restoreSpy,
    });

    render(
      <MemoryRouter initialEntries={['/companion/bank']}>
        <FloatingTaskPill placement="mobile-floating" isCompact />
      </MemoryRouter>,
    );

    const pill = screen.getByTestId('floating-task-pill');
    expect(pill.getAttribute('data-pill-state')).toBe('captcha');
    expect(pill.textContent).toContain('验证码待输入');
    fireEvent.click(pill);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });
});
