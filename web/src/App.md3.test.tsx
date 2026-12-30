import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { sessionStore } from './lib/sessionStore';
import { configSavedMessage, expiredTaskMessage, logRole, loginLabels, startStudyLabel } from './lib/uiText';
import { useSessionStore } from './stores/useSessionStore';
import { useTaskStore } from './stores/useTaskStore';
import { useUiStore } from './stores/useUiStore';

const { mockApi, mockAiApi } = vi.hoisted(() => ({
  mockApi: {
    get: vi.fn(),
    post: vi.fn(),
  },
  mockAiApi: {
    getConfig: vi.fn(),
    getStats: vi.fn(),
    listLogs: vi.fn(),
    listFolders: vi.fn(),
    listSubjects: vi.fn(),
    listSearchProviders: vi.fn(),
    getServerStatus: vi.fn(),
    listAgentSessions: vi.fn(),
    createAgentSession: vi.fn(),
    getAgentSession: vi.fn(),
    runQuery: vi.fn(),
  },
}));

vi.mock('./api/axios', () => ({ default: mockApi }));
vi.mock('./api/aiApi', () => ({ aiApi: mockAiApi }));

const ok = <T,>(data: T) => ({ data: { status: true, data } });
const logPage = <T,>(data: T[] = [], next_cursor = 0) => ({
  data: { status: true, data, next_cursor, truncated: false },
});

interface MockFaceChallenge {
  verify_id: string;
  course_name: string;
  chapter_name: string;
  job_name: string;
  qr_base64: string;
  poll_count: number;
}

interface MockTaskPayload {
  status: string;
  progress: number;
  total: number;
  current_course: string;
  stats: { completed_chapters: number; total_chapters: number };
  pending_face_verify?: MockFaceChallenge;
  shutdown_on_complete?: boolean;
  shutdown?: { state: string; delay_seconds?: number; shutdown_at?: number };
}

function mockDesktopViewport(width = 1440) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => {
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

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  mockDesktopViewport(1440);
  mockApi.get.mockReset();
  mockApi.post.mockReset();
  mockAiApi.getConfig.mockReset().mockResolvedValue({
    config: {
      platforms: [{ id: 'openai', name: 'OpenAI', enabled: true, apiKey: 'sk-test', models: [{ id: 'gpt-4o-mini', name: 'GPT-4o mini' }] }],
      roles: { answer: { platformId: 'openai', model: 'gpt-4o-mini' } },
      engine: { enabled: true, priority: 'local_ocs_ai', searchProvider: 'none' },
      server: { enabled: false, port: 8989, token: '' },
    },
  });
  mockAiApi.getStats.mockReset().mockResolvedValue({ totalQuestions: 12, pendingCount: 0 });
  mockAiApi.listLogs.mockReset().mockResolvedValue({ items: [] });
  mockAiApi.listFolders.mockReset().mockResolvedValue({ items: [] });
  mockAiApi.listSubjects.mockReset().mockResolvedValue({ items: [] });
  mockAiApi.listSearchProviders.mockReset().mockResolvedValue({ items: [] });
  mockAiApi.getServerStatus.mockReset().mockResolvedValue({ running: false, port: 8989 });
  mockAiApi.listAgentSessions.mockReset().mockResolvedValue({ items: [] });
  mockAiApi.createAgentSession.mockReset().mockResolvedValue({
    session: { id: 'sess-1', title: '新对话', messages: [] },
  });
  mockAiApi.getAgentSession.mockReset().mockResolvedValue({
    session: { id: 'sess-1', title: '新对话', messages: [] },
  });
});

afterEach(() => {
  cleanup();
  useSessionStore.getState().clearSession();
  vi.restoreAllMocks();
});

describe('App MD3 × NotebookLM end-to-end flow', () => {
  it('completes login -> start task -> penetrate /companion/chat with face verify & 60s shutdown -> Ctrl+K to /settings/engine -> logout reset', async () => {
    const shutdownAt = Math.floor(Date.now() / 1000) + 58;
    let taskPayload: MockTaskPayload = {
      status: 'running',
      progress: 0,
      total: 1,
      current_course: '高等数学（上）',
      stats: { completed_chapters: 0, total_chapters: 4 },
    };

    mockApi.get.mockImplementation(async (url: string) => {
      if (url === '/config') {
        return ok({
          selectedCoursesByAccount: { '13800138000': ['course-math'] },
          settings: { speed: 1.5, jobs: 2, notopen_action: 'retry', tiku_config: { ai_enabled: true } },
        });
      }
      if (url === '/task/md3-task-1') return ok(taskPayload);
      if (url === '/task/md3-task-1/details') {
        return ok({
          courses: [{ id: 'course-math', title: '高等数学（上）', status: 'running', chapters: [] }],
          active_jobs: {},
        });
      }
      if (url.startsWith('/logs/md3-task-1')) {
        return logPage([{ seq: 1, timestamp: 1, level: 'info', message: '任务已启动' }], 1);
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    mockApi.post.mockImplementation(async (url: string, body?: { username?: string }) => {
      if (url === '/login') {
        return ok({ username: body?.username, display_name: '林同学' });
      }
      if (url === '/courses') {
        return ok([
          { courseId: 'course-math', title: '高等数学（上）' },
          { courseId: 'course-eng', title: '大学英语 IV' },
        ]);
      }
      if (url === '/config') return ok({});
      if (url === '/start') return ok({ task_id: 'md3-task-1' });
      if (url === '/task/md3-task-1/face-verify') {
        const next: MockTaskPayload = { ...taskPayload };
        delete next.pending_face_verify;
        taskPayload = next;
        return ok({ state: 'skipped' });
      }
      if (url === '/task/md3-task-1/cancel-shutdown') {
        taskPayload = { ...taskPayload, shutdown_on_complete: false, shutdown: { state: 'cancelled' } };
        return ok({ state: 'cancelled' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<App />);

    // 1. Login on lazy-loaded MD3 LoginPage
    fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: '13800138000' } });
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'secret-pw' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));

    // 2. Arrives on /courses inside MD3 AppShell and starts task
    await screen.findByRole('button', { name: /高等数学（上）/ });
    expect(screen.getByText('林同学')).toBeTruthy();

    const startBtn = await screen.findByRole<HTMLButtonElement>('button', { name: startStudyLabel });
    expect(startBtn.disabled).toBe(false);
    fireEvent.click(startBtn);

    // 3. Navigates to /monitor/md3-task-1
    await screen.findByText('md3-task-1');
    await screen.findByText('任务已启动');

    // 4. Switch to unified Companion Workspace via primary navigation drawer, then switch to chat tab
    fireEvent.click(screen.getByRole('button', { name: '伴学工具' }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/companion/query');
    });
    const chatTab = await screen.findByRole('tab', { name: '对话' });
    fireEvent.click(chatTab);
    await waitFor(() => {
      expect(window.location.hash).toBe('#/companion/chat');
    });

    // 5. Inject global Face Verification (z-[55]) & 60s Shutdown Banner (z-[60]) while on /companion/chat
    const faceChallenge: MockFaceChallenge = {
      verify_id: 'fv-e2e-1',
      course_name: '高等数学（上）',
      chapter_name: '第一章',
      job_name: '1.1 极限定义',
      qr_base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=',
      poll_count: 1,
    };
    taskPayload = {
      ...taskPayload,
      pending_face_verify: faceChallenge,
      shutdown_on_complete: true,
      shutdown: { state: 'scheduled', delay_seconds: 60, shutdown_at: shutdownAt },
    };

    act(() => {
      useTaskStore.setState({
        taskData: taskPayload,
        pendingFaceVerify: faceChallenge,
        scheduledShutdown: true,
      });
    });

    // Real MD3 FaceVerifyModal penetrates /tutor with z-[55] and pure #FFFFFF quiet zone
    const faceHost = await screen.findByTestId('global-face-verify-host');
    expect(faceHost).toBeTruthy();
    const faceDialog = screen.getByRole('dialog');
    expect(faceDialog.className).toContain('z-[55]');
    const qrImg = screen.getByAltText('人脸识别验证二维码');
    expect(qrImg.parentElement?.className).toContain('bg-white');
    expect(qrImg.className).toContain('qr-safe-img');

    // Global 60s shutdown banner penetrates /tutor at z-[60]
    const shutdownBanner = screen.getByTestId('global-shutdown-banner');
    expect(shutdownBanner.className).toContain('z-[60]');
    expect(shutdownBanner.textContent).toMatch(/系统将在 \d+ 秒后自动关机/);

    // Skip face verify (two-step confirmation) and cancel shutdown
    fireEvent.click(screen.getByRole('button', { name: '跳过此视频' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认跳过' }));
    await waitFor(() => expect(screen.queryByTestId('global-face-verify-host')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '立即取消关机' }));
    await waitFor(() => expect(screen.queryByTestId('global-shutdown-banner')).toBeNull());

    // 6. Ctrl+K opens CommandPalette (z-[65]) and navigates to /settings/engine
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(palette.className).toContain('z-[65]');
    fireEvent.change(screen.getByPlaceholderText('搜索页面、设置或快捷操作…'), {
      target: { value: '引擎与题库' },
    });
    fireEvent.click(await screen.findByText(/设置 · 引擎与题库/));

    await waitFor(() => {
      expect(window.location.hash).toBe('#/settings/engine');
    });
    await screen.findByText('设置中心 · 引擎与题库', {}, { timeout: 3000 });

    // 7. Open docked Copilot panel (QuickTutorPanel singleton) and then logout -> full state reset back to /login
    act(() => {
      useUiStore.getState().openCopilot({
        docked: true,
        sourceChip: { id: 'e2e-chip', type: 'course', label: '高等数学（上）' },
      });
    });
    await screen.findByTestId('quick-tutor-panel');

    const accountTrigger = screen.getByRole('button', { name: '账号菜单' });
    fireEvent.keyDown(accountTrigger, { key: 'Enter' });
    fireEvent.click(await screen.findByText('退出登录'));

    await screen.findByLabelText(loginLabels.phone);
    expect(window.location.hash).toBe('#/login');
    expect(useSessionStore.getState().isAuthenticated).toBe(false);
    expect(useTaskStore.getState().taskId).toBeNull();
    expect(useUiStore.getState().copilotOpen).toBe(false);
    expect((await sessionStore.read()).login).toBeNull();
  }, 25000);

  it('satisfies every selector and lifecycle contract required by desktop/scripts/p3-smoke.mjs at 1200x800', async () => {
    mockDesktopViewport(1200);
    let missingTask = false;
    const counts = { start: 0, status: 0, logs: 0, after: [] as number[], configWrites: 0 };

    mockApi.get.mockImplementation(async (url: string, options?: { params?: { after?: number | string } }) => {
      if (url === '/config') {
        return ok({
          selectedCoursesByAccount: { 'p2-fixture': ['p2-c1'] },
          settings: { speed: 1, jobs: 1, notopen_action: 'retry' },
        });
      }
      if (missingTask && (url.startsWith('/task/') || url.startsWith('/logs/'))) {
        throw { response: { status: 404, data: { status: false, msg: '任务不存在' } } };
      }
      if (url === '/task/p2-existing-task') {
        counts.status += 1;
        const terminal = counts.status > 1;
        return ok({
          status: terminal ? 'completed' : 'running',
          progress: terminal ? 1 : 0,
          total: 1,
          stats: { completed_chapters: terminal ? 1 : 0, total_chapters: 1 },
          start_time: 1700000000,
        });
      }
      if (url === '/task/p2-existing-task/details') {
        return ok({
          courses: [{
            id: 'p2-c1',
            title: 'P2 测试课程一',
            status: 'completed',
            chapters: [{ id: 'chapter-1', title: '测试章节', status: 'completed' }],
          }],
        });
      }
      if (url === '/logs/p2-existing-task') {
        counts.logs += 1;
        counts.after.push(Number(options?.params?.after ?? 0));
        if (counts.logs === 2) {
          throw { response: { status: 500, data: { status: false, msg: 'P2 final logs retry' } } };
        }
        const logs = [{ seq: 1, timestamp: 1700000000, level: 'info', message: 'P2 唯一日志一' }];
        if (counts.logs >= 3) {
          logs.push({ seq: 2, timestamp: 1700000001, level: 'success', message: 'P2 终态日志二' });
        }
        return logPage(logs, logs[logs.length - 1].seq);
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    mockApi.post.mockImplementation(async (url: string, body?: { username?: string }) => {
      if (url === '/login') return ok({ username: body?.username });
      if (url === '/courses') {
        return ok([
          { courseId: 'p2-c1', title: 'P2 测试课程一' },
          { courseId: 'p2-c2', title: 'P2 测试课程二' },
        ]);
      }
      if (url === '/config') {
        counts.configWrites += 1;
        return ok({});
      }
      if (url === '/start') {
        counts.start += 1;
        throw { response: { status: 409, data: { status: false, data: { task_id: 'p2-existing-task' } } } };
      }
      if (url === '/task/p2-existing-task/resume') {
        if (missingTask) throw { response: { status: 404, data: { status: false, msg: '任务不存在' } } };
        return ok({ task_id: 'p2-existing-task', status: counts.status > 1 ? 'completed' : 'running' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const view = render(<App />);

    // 1. Login form selectors
    fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: 'p2-fixture' } });
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'p3-synthetic-password' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));

    // 2. Courses aria-pressed + 未开放章节处理 selectOption('continue') + 配置已保存 + 开始学习
    const course1 = await screen.findByRole('button', { name: /P2 测试课程一/ });
    expect(course1.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /P2 测试课程二/ }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.change(screen.getByLabelText('未开放章节处理'), { target: { value: 'continue' } });
    await screen.findByText(configSavedMessage);
    expect(counts.configWrites).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));

    // 3. 409 adoption -> visible taskId + role="log" retries terminal 500 and receives exact log lines
    await screen.findByText('p2-existing-task');
    const logContainer = await screen.findByRole(logRole);
    await within(logContainer).findByText('P2 终态日志二', {}, { timeout: 8000 });
    expect(within(logContainer).getAllByText('P2 唯一日志一')).toHaveLength(1);
    expect(counts.start).toBe(1);
    expect(counts.configWrites).toBe(1);
    expect(counts.after.slice(0, 3)).toEqual([0, 1, 1]);
    expect((await sessionStore.read()).activeTask?.taskId).toBe('p2-existing-task');

    // 4. Reload restores activeTask
    view.unmount();
    const restoredView = render(<App />);
    await screen.findByText('p2-existing-task');
    await within(await screen.findByRole(logRole)).findByText('P2 终态日志二', {}, { timeout: 5000 });
    expect(counts.start).toBe(1);

    // 5. Reload with 404 clears activeTask and surfaces expiredTaskMessage
    restoredView.unmount();
    missingTask = true;
    render(<App />);
    await screen.findByText(expiredTaskMessage);
    await waitFor(async () => {
      expect((await sessionStore.read()).activeTask).toBeNull();
    });
    expect((await sessionStore.read()).login?.username).toBe('p2-fixture');
  }, 25000);
});
