import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import App from '../App';
import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { loginLabels, startStudyLabel } from '../lib/uiText';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const mockedGet = api.get as unknown as Mock;
const mockedPost = api.post as unknown as Mock;

const account = { username: 'alice', password: '', use_cookies: true };
const courses = [{ courseId: 'one', title: '模拟课程一' }, { courseId: 'two', title: '模拟课程二' }];
const resources = [
  { id: 'video-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程视频', kind: 'video', watchable: true, downloadable: true, readable: false, duration: 20 },
  { id: 'document-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程讲义', kind: 'document', watchable: false, downloadable: true, readable: true },
  { id: 'read-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程阅读', kind: 'read', watchable: false, downloadable: false, readable: true },
  { id: 'video-two', course_id: 'two', course_title: '模拟课程二', chapter_id: 'chapter-two', chapter_title: '第二章', name: '补充视频', kind: 'video', watchable: true, downloadable: true, readable: false, duration: 60 },
  { id: 'locked', course_id: 'two', course_title: '模拟课程二', chapter_id: 'chapter-two', chapter_title: '第二章', name: '不可用视频', kind: 'video', watchable: false, downloadable: false, readable: false },
];
const ok = <T,>(data: T) => ({ data: { status: true, data } });
const logPage = () => ({ data: { status: true, data: [], next_cursor: 0, truncated: false } });
const catalogState = (status = 'completed') => ({ status, task_type: 'catalog', task_label: '资源读取', progress: 2, total: 2 });
const catalogTool = (purpose = 'download') => ({ purpose, course_ids: ['one', 'two'], resources, results: [], completed_units: 2, total_units: 2, unit: '章节', current: null });
const deferred = <T = unknown>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function selectionServices(config: Record<string, unknown> = {}) {
  mockedGet.mockImplementation(async (url: string) => {
    if (url === '/config') return ok(config);
    throw new Error(`Unexpected GET ${url}`);
  });
  mockedPost.mockImplementation(async (url: string, body?: { username?: string }) => {
    if (url === '/courses') return ok(courses);
    if (url === '/login') return ok({ username: body?.username });
    if (url === '/config') return ok({});
    throw new Error(`Unexpected POST ${url}`);
  });
}

async function manualLogin(username: string) {
  fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: username } });
  fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'mock-password' } });
  fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
  await screen.findByText(username);
  await screen.findByRole('button', { name: startStudyLabel });
}

async function logoutViaAccountMenu() {
  const trigger = await screen.findByRole('button', { name: '账号菜单' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  const logoutItem = await screen.findByText('退出登录');
  fireEvent.click(logoutItem);
}

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({ matches: true })) as unknown as typeof window.matchMedia;
  mockedGet.mockReset();
  mockedPost.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

interface AppServicesOptions {
  purpose?: string;
  followup?: (body: Record<string, unknown>, options?: unknown) => Promise<unknown>;
}

function appServices({ purpose = 'download', followup }: AppServicesOptions = {}) {
  selectionServices({ selectedCoursesByAccount: { alice: ['one', 'two'], bob: ['one'] } });
  const selectionGet = mockedGet.getMockImplementation()!;
  const selectionPost = mockedPost.getMockImplementation()!;
  mockedGet.mockImplementation(async (url: string, options?: unknown) => {
    if (url === '/config') return selectionGet(url, options);
    if (url === '/task/catalog-task') return ok(catalogState());
    if (url === '/task/catalog-task/details') return ok({ courses: [], tool: catalogTool(purpose) });
    if (url.endsWith('/details')) return ok({ courses: [], tool: { completed_units: 0, total_units: 1, unit: '秒', results: [] } });
    if (url.startsWith('/logs/')) return logPage();
    return ok({ status: 'running', task_type: purpose, progress: 0, total: 1 });
  });
  mockedPost.mockImplementation(async (url: string, body: Record<string, unknown>, options?: unknown) => {
    if (url === '/start') {
      if (body.task_type === 'catalog') return ok({ task_id: 'catalog-task' });
      if (body.username === 'bob') return ok({ task_id: 'bob-task' });
      return followup ? followup(body, options) : ok({ task_id: 'next-task' });
    }
    if (url.endsWith('/resume')) return ok({ task_id: url.split('/')[2], status: 'running' });
    return selectionPost(url, body, options);
  });
}

async function openCatalog(purpose = 'download') {
  await sessionStore.rememberLogin('alice');
  render(<App />);
  await screen.findByRole('button', { name: startStudyLabel });
  fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '视频时长' : '资源下载' }));
  fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '读取视频列表' : '读取资源列表' }));
  await screen.findByRole('checkbox', { name: '选择资源 课程视频' });
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(false));
}

describe('shared App start lifecycle', () => {
  it.each(['video_time', 'download'])('runs catalog then %s through the same start and persistence machinery', async (purpose) => {
    appServices({ purpose });
    await openCatalog(purpose);
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'catalog-task' });
    expect(screen.getAllByRole<HTMLInputElement>('checkbox', { name: /^选择资源/ }).every((checkbox) => !checkbox.checked)).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    if (purpose === 'video_time') fireEvent.change(screen.getByLabelText('每个视频增加时长（分钟）'), { target: { value: '0.1' } });
    fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '开始累计时长' : '下载所选资源' }));
    await screen.findByText('next-task');
    const starts = mockedPost.mock.calls.filter(([url]) => url === '/start');
    expect(starts).toHaveLength(2);
    expect(starts[1][1]).toEqual({ ...account, task_type: purpose, course_list: ['one'], tool_options: { source_task_id: 'catalog-task', resource_ids: ['video-one'], ...(purpose === 'video_time' ? { minutes: 0.1 } : { download_dir: 'D:\\Download' }) } });
    await waitFor(async () => expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'next-task' }));
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    // 会话草稿保留所选功能：返回后不再是默认的“开始学习”，但仍禁止并发启动。
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: purpose === 'video_time' ? '读取视频列表' : '读取资源列表' })).disabled).toBe(true);
  });

  it.each([404, 500])('shows a %s follow-up failure on the catalog progress page and allows retry', async (status) => {
    appServices({ followup: () => Promise.reject({ response: { status, data: { msg: status === 404 ? '来源任务已过期，请重新读取资源列表' : '启动任务失败，请重试' } } }) });
    await openCatalog();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    expect((await screen.findByRole('alert')).textContent).toContain(status === 404 ? '来源任务已过期' : '启动任务失败');
    expect(within(screen.getByRole('region', { name: '资源选择' })).getByRole('alert')).toBeTruthy();
    expect(screen.getByText('catalog-task')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '选择资源 课程视频' }).checked).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '下载所选资源' }).disabled).toBe(false);
    expect((await sessionStore.read()).activeTask?.taskId).toBe('catalog-task');
  });

  it('adopts a conflicting task and reports follow-up persistence errors in its progress page', async () => {
    appServices({ followup: () => Promise.reject({ response: { status: 409, data: { data: { task_id: 'existing-tool' } } } }) });
    await openCatalog();
    vi.spyOn(sessionStore, 'rememberTask').mockRejectedValueOnce(new Error('storage failed'));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    await screen.findByText('existing-tool');
    expect((await screen.findByRole('alert')).textContent).toContain('恢复信息未能保存');
    expect(mockedPost.mock.calls.some(([url]) => url === '/task/existing-tool/resume')).toBe(true);
  });

  it.each(['success', 'error', 'conflict'])('ignores a late %s resource start after logging out and switching accounts', async (outcome) => {
    const pending = deferred();
    appServices({ followup: () => pending.promise });
    await openCatalog();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    const oldSignal = (mockedPost.mock.calls.filter(([url]) => url === '/start').at(-1)?.[2] as { signal: AbortSignal }).signal;
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await logoutViaAccountMenu();
    await manualLogin('bob');
    expect(oldSignal.aborted).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('bob-task');
    await act(async () => {
      if (outcome === 'success') pending.resolve(ok({ task_id: 'old-resource-task' }));
      else pending.reject({ response: { status: outcome === 'conflict' ? 409 : 500, data: { msg: 'old failure', data: { task_id: 'old-resource-task' } } } });
    });
    expect(screen.getByText('bob-task')).toBeTruthy();
    expect(screen.queryByText('old-resource-task')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'bob', taskId: 'bob-task' });
  });
});

describe('standalone homework integrated into auto study', () => {
  it('starts /start with include_homework and renders per-course homework results in TaskMonitorPage', async () => {
    mockedGet.mockImplementation(async (url: string) => {
      if (url === '/config') {
        return ok({
          selectedCoursesByAccount: { alice: ['one'] },
          settings: { include_homework: true, tiku_config: { ai_enabled: true } },
        });
      }
      if (url === '/task/study-hw-task/details') {
        return ok({
          courses: [{
            id: 'one',
            title: '模拟课程一',
            status: 'partial',
            chapters: [{ id: 'ch-1', title: '第一章', status: 'completed', has_finished: true }],
            homeworks: [{
              id: 'hw-1',
              name: '第一次独立作业',
              status: 'partial',
              deadline: '剩余 2 天',
              saved: true,
              submitted: false,
              total_questions: 5,
              solved_count: 4,
              unsupported_numbers: ['5'],
              unanswered_numbers: [],
              undecodable_numbers: [],
              message: '已暂存 4 / 5 题（未自动提交，请前往学习通核对后交卷）',
            }],
          }],
          active_jobs: {},
        });
      }
      if (url === '/task/study-hw-task') {
        return ok({
          status: 'partial',
          include_homework: true,
          homework_submit_mode: 'save',
          progress: 1,
          total: 1,
          stats: {
            total_courses: 1, completed_courses: 0, partial_courses: 1, failed_courses: 0, skipped_courses: 0,
            total_chapters: 1, completed_chapters: 1, empty_chapters: 0, failed_chapters: 0, skipped_chapters: 0,
            total_tasks: 1, completed_tasks: 1, failed_tasks: 0, skipped_tasks: 0,
            total_homeworks: 1, saved_homeworks: 0, submitted_homeworks: 0, partial_homeworks: 1, failed_homeworks: 0, skipped_homeworks: 0,
          },
        });
      }
      if (url.startsWith('/logs/')) return logPage();
      throw new Error(`Unexpected GET ${url}`);
    });
    mockedPost.mockImplementation(async (url: string, body?: { username?: string }) => {
      if (url === '/login') return ok({ username: body?.username });
      if (url === '/courses') return ok(courses);
      if (url === '/start') return ok({ task_id: 'study-hw-task' });
      throw new Error(`Unexpected POST ${url}`);
    });

    await sessionStore.rememberLogin('alice');
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: '同步处理独立作业' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '开始学习' }));

    await screen.findByText('study-hw-task');
    await screen.findByText(/本次已处理 1 项独立作业/);
    expect(screen.getByText(/独立作业 1 \/ 1/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    expect(await screen.findByText(/暂不支持题型：第 5 题/)).toBeTruthy();
    expect(screen.getByText(/答题统计：4 \/ 5 题（已暂存，未交卷）/)).toBeTruthy();

    const startCall = mockedPost.mock.calls.find(([url]) => url === '/start');
    expect(startCall).toBeTruthy();
    expect(startCall![1]).toMatchObject({
      course_list: ['one'],
      include_homework: true,
    });
  });
});
