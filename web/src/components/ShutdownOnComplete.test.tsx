import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import App from '../App';
import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { loginLabels, startStudyLabel } from '../lib/uiText';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const mockedGet = api.get as unknown as Mock;
const mockedPost = api.post as unknown as Mock;

const courses = [{ courseId: 'one', title: '模拟课程一' }];
const ok = <T,>(data: T) => ({ data: { status: true, data } });
const logPage = () => ({ data: { status: true, data: [], next_cursor: 0, truncated: false } });

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({ matches: true })) as unknown as typeof window.matchMedia;
  mockedGet.mockReset();
  mockedPost.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('shutdown on complete', () => {
  it('forwards shutdown_on_complete from App settings into the second-stage video_time task', async () => {
    const startPayloads: Array<Record<string, unknown>> = [];
    mockedGet.mockImplementation(async (url: string) => {
      if (url === '/config') return ok({ selectedCoursesByAccount: { alice: ['one'] } });
      if (url === '/task/catalog-1') return ok({ status: 'completed', task_type: 'catalog', task_label: '读取视频列表', progress: 1, total: 1 });
      if (url === '/task/catalog-1/details') {
        return ok({
          courses: [],
          active_jobs: {},
          tool: {
            purpose: 'video_time',
            course_ids: ['one'],
            resources: [{
              id: 'video-1', course_id: 'one', course_title: '模拟课程一',
              chapter_id: 'ch-1', chapter_title: '第一章', name: '课程视频',
              kind: 'video', watchable: true, downloadable: false, readable: false, duration: 60,
            }],
            results: [],
            completed_units: 1,
            total_units: 1,
            unit: '章节',
            current: null,
          },
        });
      }
      if (url === '/task/video-1') return ok({ status: 'running', task_type: 'video_time', task_label: '视频观看时长', progress: 0, total: 1, shutdown_on_complete: true });
      if (url === '/task/video-1/details') return ok({ courses: [], active_jobs: {}, tool: { purpose: 'video_time', course_ids: ['one'], resources: [], results: [], completed_units: 0, total_units: 1800, unit: '秒', current: null } });
      if (url.startsWith('/logs/')) return logPage();
      throw new Error(`Unexpected GET ${url}`);
    });
    mockedPost.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url === '/login') return ok({ username: body.username });
      if (url === '/courses') return ok(courses);
      if (url === '/config') return ok({});
      if (url === '/start') {
        startPayloads.push(body);
        return ok({ task_id: body.task_type === 'catalog' ? 'catalog-1' : 'video-1' });
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    render(<App />);
    fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
    await screen.findByRole('button', { name: /模拟课程一/ });

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('switch', { name: '完成后自动关机' }));
    act(() => { vi.advanceTimersByTime(3000); });
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: '视频时长' }));
    fireEvent.click(screen.getByRole('button', { name: '读取视频列表' }));

    const videoBox = await screen.findByRole<HTMLInputElement>('checkbox', { name: '选择资源 课程视频' });
    await waitFor(() => expect(videoBox.disabled).toBe(false));
    fireEvent.click(videoBox);
    fireEvent.click(screen.getByRole('button', { name: '开始累计时长' }));

    await waitFor(() => expect(startPayloads).toHaveLength(2));
    expect(startPayloads[0].task_type).toBe('catalog');
    expect(startPayloads[0].shutdown_on_complete).toBeUndefined();
    expect(startPayloads[1].task_type).toBe('video_time');
    expect(startPayloads[1].shutdown_on_complete).toBe(true);
  }, 20000);

  it('surfaces scheduled shutdown countdown on the course page and allows cancelling it there', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let taskPayload: Record<string, unknown> = { status: 'running', progress: 0, total: 1, shutdown_on_complete: true };
    mockedGet.mockImplementation(async (url: string) => {
      if (url === '/config') return ok({ selectedCoursesByAccount: { alice: ['one'] } });
      if (url === '/task/bg-task/details') return ok({ courses: [], active_jobs: {} });
      if (url.startsWith('/logs/')) return logPage();
      if (url === '/task/bg-task') return ok(taskPayload);
      throw new Error(`Unexpected GET ${url}`);
    });
    mockedPost.mockImplementation(async (url: string, body?: { username?: string }) => {
      if (url === '/login') return ok({ username: body?.username });
      if (url === '/courses') return ok(courses);
      if (url === '/start') return ok({ task_id: 'bg-task' });
      if (url === '/task/bg-task/cancel-shutdown') return ok({ task_id: 'bg-task', state: 'cancelled' });
      throw new Error(`Unexpected POST ${url}`);
    });

    await sessionStore.rememberLogin('alice');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('bg-task');

    // Return to course selection while running; background poll observes completion + scheduled shutdown.
    taskPayload = {
      status: 'completed',
      progress: 1,
      total: 1,
      shutdown_on_complete: true,
      shutdown: { state: 'scheduled', delay_seconds: 60, scheduled_at: nowSec, shutdown_at: nowSec + 60 },
    };
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));

    expect(await screen.findByText(/系统将在 \d+ 秒后自动关机/, {}, { timeout: 4500 })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立即取消关机' }));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(
      '/task/bg-task/cancel-shutdown',
      { username: 'alice' },
      { signal: expect.any(AbortSignal) },
    ));
    await waitFor(() => expect(screen.queryByText(/系统将在 \d+ 秒后自动关机/)).toBeNull());
  }, 20000);
});
