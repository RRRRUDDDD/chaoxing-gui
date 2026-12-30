import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import api from '../api/axios';
import { AppShell } from './AppShell';
import { useTaskStore } from '../stores/useTaskStore';
import { useUiStore } from '../stores/useUiStore';
import { useSessionStore } from '../stores/useSessionStore';

function mockViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      let matches = false;
      const maxMatch = query.match(/max-width:\s*(\d+)px/);
      const minMatch = query.match(/min-width:\s*(\d+)px/);
      if (minMatch && maxMatch) {
        matches = width >= Number(minMatch[1]) && width <= Number(maxMatch[1]);
      } else if (maxMatch) {
        matches = width <= Number(maxMatch[1]);
      } else if (minMatch) {
        matches = width >= Number(minMatch[1]);
      }
      return {
        matches,
        media: String(query),
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

function renderShellAt(route: string) {
  return render(
    <MemoryRouter initialEntries={[route]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/courses" element={<div data-testid="page-courses">课程页</div>} />
          <Route path="/monitor" element={<div data-testid="page-monitor">进度页</div>} />
          <Route path="/monitor/:taskId" element={<div data-testid="page-monitor">进度详情页</div>} />
          <Route path="/companion/chat" element={<div data-testid="page-tutor">AI 对话页</div>} />
          <Route path="/companion/practice" element={<div data-testid="page-practice">刷题练习页</div>} />
          <Route path="/companion/graph" element={<div data-testid="page-graph">知识图谱页</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('TaskInterruptHost site-wide penetration', () => {
  beforeEach(() => {
    mockViewportWidth(1440);
    useTaskStore.getState().resetForLogout();
    useUiStore.getState().resetForLogout();
    useSessionStore.getState().clearSession();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    useTaskStore.getState().resetForLogout();
    useUiStore.getState().resetForLogout();
    cleanup();
  });

  it('penetrates /companion/chat with Face Verification (z-[55]), white QR quiet zone, minimize/restore and skip', async () => {
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
      data: { status: true, data: { state: 'skipped' } },
    });

    renderShellAt('/companion/chat');
    expect(screen.getByTestId('page-tutor')).toBeTruthy();

    act(() => {
      useTaskStore.setState({
        taskId: 'task-face-1',
        username: '13800000001',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        taskData: {
          status: 'running',
          current_course: '高等数学（上）',
          pending_face_verify: {
            verify_id: 'fv-101',
            course_name: '高等数学（上）',
            chapter_name: '第 3 章',
            job_name: '3.2 洛必达法则',
            qr_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=',
            poll_count: 3,
          },
        },
        pendingFaceVerify: {
          verify_id: 'fv-101',
          course_name: '高等数学（上）',
          chapter_name: '第 3 章',
          job_name: '3.2 洛必达法则',
          qr_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=',
          poll_count: 3,
        },
      });
    });

    // Modal penetrates over /tutor at z-[55]
    const host = await screen.findByTestId('global-face-verify-host');
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('z-[55]');
    expect(host).toBeTruthy();

    // Locked white QR quiet zone + qr-safe-img
    const qrImg = screen.getByAltText('人脸识别验证二维码');
    expect(qrImg.className).toContain('qr-safe-img');
    expect(qrImg.parentElement!.className).toContain('bg-white');
    expect(screen.getByRole('button', { name: '保存二维码图片' })).toBeTruthy();

    // Minimize -> dialog closes, FloatingTaskPill shows error-container face verify entry
    fireEvent.click(screen.getByRole('button', { name: '暂时收起' }));
    await waitFor(() => expect(screen.queryByTestId('global-face-verify-host')).toBeNull());

    const pill = screen.getByTestId('floating-task-pill');
    expect(pill.getAttribute('data-pill-state')).toBe('face-verify');
    expect(pill.textContent).toContain('人脸验证待处理');

    // Click pill -> restores face verify modal
    fireEvent.click(pill);
    await screen.findByTestId('global-face-verify-host');

    // Skip video -> two-step confirm in FaceVerifyModal -> calls backend API and clears challenge
    fireEvent.click(screen.getByRole('button', { name: '跳过此视频' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认跳过' }));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/task/task-face-1/face-verify',
        expect.objectContaining({
          username: '13800000001',
          action: 'skip',
          verify_id: 'fv-101',
        }),
        expect.anything(),
      );
    });
    await waitFor(() => expect(screen.queryByTestId('global-face-verify-host')).toBeNull());
  });

  it('penetrates /companion/practice with Quiz Review (z-[50]), multi-blank inputs, minimize/restore and submit', async () => {
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
      data: { status: true, data: { state: 'submitted' } },
    });

    renderShellAt('/companion/practice');
    expect(screen.getByTestId('page-practice')).toBeTruthy();

    const reviewPayload = {
      review_id: 'qr-202',
      kind: 'quiz',
      course_name: '计算机网络',
      chapter_name: '第 4 章',
      quiz_title: '传输层测验',
      cover_rate: 80,
      found_answers: 1,
      total_questions: 2,
      questions: [
        {
          id: 'q1',
          type: 'single',
          title: 'TCP 建立连接需要几次握手？',
          answer: 'A',
          source: 'local',
          is_random: false,
          options: [
            { label: 'A', text: '三次握手' },
            { label: 'B', text: '四次握手' },
          ],
        },
        {
          id: 'q2',
          type: 'completion',
          title: 'TCP 头部最小长度为 ___ 字节，UDP 头部长度为 ___ 字节。',
          answer: '10###8',
          blank_count: 2,
          source: 'random',
          is_random: true,
        },
      ],
    };

    act(() => {
      useTaskStore.setState({
        taskId: 'task-quiz-2',
        username: '13800000002',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        taskData: {
          status: 'running',
          current_course: '计算机网络',
          pending_quiz_review: reviewPayload,
        },
        pendingQuizReview: reviewPayload,
      });
    });

    await screen.findByTestId('global-quiz-review-host');
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('z-[50]');

    // Multi-blank input splits ### into separate fields
    const blank1 = screen.getByLabelText<HTMLInputElement>('第 2 题第 1 空答案');
    const blank2 = screen.getByLabelText<HTMLInputElement>('第 2 题第 2 空答案');
    expect(blank1.value).toBe('10');
    expect(blank2.value).toBe('8');

    // Minimize -> pill shows quiz-review warning state -> restore
    fireEvent.click(screen.getByRole('button', { name: '暂时收起' }));
    await waitFor(() => expect(screen.queryByTestId('global-quiz-review-host')).toBeNull());

    const pill = screen.getByTestId('floating-task-pill');
    expect(pill.getAttribute('data-pill-state')).toBe('quiz-review');
    expect(pill.textContent).toContain('测验待核验');

    fireEvent.click(pill);
    await screen.findByTestId('global-quiz-review-host');

    // Edit first blank and submit
    fireEvent.change(screen.getByLabelText('第 2 题第 1 空答案'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: '确认提交' }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/task/task-quiz-2/quiz-review',
        expect.objectContaining({
          action: 'submit',
          review_id: 'qr-202',
          editedAnswers: { q2: '20###8' },
          saveCorrections: true,
        }),
        expect.anything(),
      );
    });
    await waitFor(() => expect(screen.queryByTestId('global-quiz-review-host')).toBeNull());
  });

  it('penetrates /companion/graph with 60s Shutdown Banner (z-[60]), supports cancel and displays shutdown /a hint on failure', async () => {
    const postSpy = vi.spyOn(api, 'post')
      .mockRejectedValueOnce(new Error('权限不足'))
      .mockResolvedValueOnce({ data: { status: true, data: { state: 'cancelled' } } });

    renderShellAt('/companion/graph');
    expect(screen.getByTestId('page-graph')).toBeTruthy();

    const shutdownAt = Math.floor(Date.now() / 1000) + 55;
    act(() => {
      useTaskStore.setState({
        taskId: 'task-shut-3',
        username: '13800000003',
        status: 'completed',
        isRunning: false,
        isTerminal: true,
        scheduledShutdown: true,
        taskData: {
          status: 'completed',
          shutdown_on_complete: true,
          shutdown: {
            state: 'scheduled',
            delay_seconds: 60,
            shutdown_at: shutdownAt,
          },
        },
      });
    });

    const banner = await screen.findByTestId('global-shutdown-banner');
    expect(banner.className).toContain('z-[60]');
    expect(banner.textContent).toMatch(/系统将在 \d+ 秒后自动关机/);

    // First click fails -> displays shutdown /a fallback hint
    fireEvent.click(screen.getByRole('button', { name: '立即取消关机' }));
    await waitFor(() => {
      expect(banner.textContent).toContain('shutdown /a');
    });

    // Second click succeeds -> banner disappears
    fireEvent.click(screen.getByRole('button', { name: '立即取消关机' }));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('global-shutdown-banner')).toBeNull();
    });
  });

  it('penetrates /courses with CaptchaModal (z-[56]), refreshes image in place, submits code, and supports skip', async () => {
    const refreshedPrompt = {
      captcha_id: 'cap-303',
      image_data_url: 'data:image/png;base64,cmVmcmVzaGVk',
      mime_type: 'image/png',
      reason: '验证码自动识别连续 3 次失败，请手动输入图片验证码',
      course_title: '操作系统',
      chapter_title: '第 2 章 进程管理',
      attempt: 1,
      max_attempts: 3,
      expires_at: Math.floor(Date.now() / 1000) + 180,
      status: 'waiting',
      refresh_count: 1,
    };

    const postSpy = vi.spyOn(api, 'post')
      .mockResolvedValueOnce({
        data: {
          status: true,
          data: {
            task_id: 'task-cap-4',
            captcha_id: 'cap-303',
            action: 'refresh',
            refreshed: true,
            captcha_prompt: refreshedPrompt,
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          status: true,
          data: {
            task_id: 'task-cap-4',
            captcha_id: 'cap-303',
            action: 'submit',
          },
        },
      });

    renderShellAt('/courses');
    expect(screen.getByTestId('page-courses')).toBeTruthy();

    const initialPrompt = {
      captcha_id: 'cap-303',
      image_data_url: 'data:image/png;base64,aW5pdGlhbA==',
      mime_type: 'image/png',
      reason: '验证码自动识别连续 3 次失败，请手动输入图片验证码',
      course_title: '操作系统',
      chapter_title: '第 2 章 进程管理',
      attempt: 1,
      max_attempts: 3,
      expires_at: Math.floor(Date.now() / 1000) + 180,
      status: 'waiting',
      refresh_count: 0,
    };

    act(() => {
      useTaskStore.setState({
        taskId: 'task-cap-4',
        username: '13800000004',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        taskData: {
          status: 'running',
          current_course: '操作系统',
          captcha_prompt: initialPrompt,
        },
        captchaPrompt: initialPrompt,
      });
    });

    const host = await screen.findByTestId('global-captcha-host');
    expect(host).toBeTruthy();
    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('z-[56]');
    expect(screen.getByAltText('图片验证码').getAttribute('src')).toBe(initialPrompt.image_data_url);

    // Click refresh ("换一张") -> POST /task/task-cap-4/captcha with action=refresh and updates image
    fireEvent.click(screen.getByRole('button', { name: '换一张' }));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/task/task-cap-4/captcha',
        expect.objectContaining({
          username: '13800000004',
          action: 'refresh',
          captcha_id: 'cap-303',
        }),
        expect.anything(),
      );
    });
    await waitFor(() => {
      expect(screen.getByAltText('图片验证码').getAttribute('src')).toBe(refreshedPrompt.image_data_url);
    });

    // Enter code and submit ("提交验证") -> POST action=submit and clears modal
    fireEvent.change(screen.getByLabelText('验证码字符'), { target: { value: 'k7m9' } });
    fireEvent.click(screen.getByRole('button', { name: '提交验证' }));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/task/task-cap-4/captcha',
        expect.objectContaining({
          username: '13800000004',
          action: 'submit',
          code: 'k7m9',
          captcha_id: 'cap-303',
        }),
        expect.anything(),
      );
    });
    await waitFor(() => expect(screen.queryByTestId('global-captcha-host')).toBeNull());
  });

  it('supports skipping an active captcha prompt via POST /task/<id>/captcha', async () => {
    const postSpy = vi.spyOn(api, 'post').mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          task_id: 'task-cap-5',
          captcha_id: 'cap-404',
          action: 'skip',
        },
      },
    });

    renderShellAt('/courses');

    const prompt = {
      captcha_id: 'cap-404',
      image_data_url: 'data:image/png;base64,aW5pdGlhbA==',
      mime_type: 'image/png',
      reason: '验证码 OCR 引擎不可用，请手动输入图片验证码',
      course_title: '高等数学',
      chapter_title: '第 1 章',
      attempt: 1,
      max_attempts: 3,
      expires_at: Math.floor(Date.now() / 1000) + 120,
      status: 'waiting',
    };

    act(() => {
      useTaskStore.setState({
        taskId: 'task-cap-5',
        username: '13800000005',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        taskData: {
          status: 'running',
          captcha_prompt: prompt,
        },
        captchaPrompt: prompt,
      });
    });

    await screen.findByTestId('global-captcha-host');
    fireEvent.click(screen.getByRole('button', { name: '跳过转人工' }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/task/task-cap-5/captcha',
        expect.objectContaining({
          username: '13800000005',
          action: 'skip',
          captcha_id: 'cap-404',
        }),
        expect.anything(),
      );
    });
    await waitFor(() => expect(screen.queryByTestId('global-captcha-host')).toBeNull());
  });
});
