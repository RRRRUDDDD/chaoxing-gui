import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import CourseSelection from './CourseSelection';
import StudyProgress from './StudyProgress';
import Login from './Login';
import api from '../api/axios';
import { SAVED_LOGIN_KEY, SESSION_KEY, sessionStore } from '../lib/sessionStore';
import { configSavedMessage, loginLabels, logRole, startStudyLabel } from '../lib/uiText';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const ok = (data) => ({ data: { status: true, data } });
const page = (data = [], next_cursor = 0) => ({ data: { status: true, data, next_cursor, truncated: false } });
const account = { username: 'alice', password: '', use_cookies: true };
const courses = [{ courseId: '1', title: 'Course one' }, { courseId: '2', title: 'Course two' }];
const taskState = (status = 'running') => ({ status, progress: 0, total: 2, stats: { completed_chapters: 0, total_chapters: 0 } });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function services({ config = { selectedCoursesByAccount: { alice: ['1', '2'], bob: ['1', '2'] } }, status = 'running', conflict = false } = {}) {
  api.get.mockImplementation(async (url) => {
    if (url === '/config') return ok(config);
    if (url.endsWith('/details')) return ok({ courses: [] });
    if (url.startsWith('/logs/')) return page();
    if (url.startsWith('/task/')) return ok(taskState(status));
    throw new Error(`Unexpected GET ${url}`);
  });
  api.post.mockImplementation(async (url, body) => {
    if (url === '/login') return ok({ username: body.username });
    if (url === '/courses') return ok(courses);
    if (url === '/config') return ok({});
    if (url.endsWith('/resume')) return ok({ task_id: url.split('/')[2], status });
    if (url === '/start') {
      if (conflict) throw { response: { status: 409, data: { status: false, data: { task_id: 'existing-task' } } } };
      return ok({ task_id: 'task-one' });
    }
    throw new Error(`Unexpected POST ${url}`);
  });
}

async function loginManually(username) {
  await screen.findByRole('button', { name: loginLabels.submit });
  fireEvent.change(screen.getByLabelText(loginLabels.phone), { target: { value: username } });
  fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'test-password' } });
  fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
  await screen.findByText(username);
  await screen.findByRole('button', { name: startStudyLabel });
}

async function logoutViaAccountMenu() {
  const trigger = await screen.findByRole('button', { name: '账号菜单' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  const logoutItem = await screen.findByText('退出登录');
  fireEvent.click(logoutItem);
  return trigger;
}

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({ matches: true }));
  api.get.mockReset();
  api.post.mockReset();
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('course selection', () => {
  it('shows API failures and disables starting instead of submitting an empty list', async () => {
    services();
    api.post.mockResolvedValue({ data: { status: false, msg: '课程服务暂不可用' } });
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    expect((await screen.findByRole('alert')).textContent).toContain('课程服务暂不可用');
    const button = screen.getByRole('button', { name: startStudyLabel });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(start).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy();
  });

  it('blocks starting if saved configuration could not be loaded', async () => {
    services();
    api.get.mockRejectedValue(new Error('offline'));
    render(<CourseSelection userInfo={account} onStartStudy={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /Course one/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a stale saved selection empty and auto-saves only this account after explicit selection', async () => {
    services({ config: { selectedCourses: ['1'], selectedCoursesByAccount: { alice: ['gone'], bob: ['2'] } } });
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    const first = await screen.findByRole('button', { name: /Course one/ });
    expect(first.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    fireEvent.click(first);
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    expect(start.mock.calls[0][0].course_list).toEqual(['1']);
    await screen.findByText(configSavedMessage);
    const payload = api.post.mock.calls.find(([url]) => url === '/config')[1];
    expect(payload.selectedCoursesByAccount).toEqual({ alice: ['1'] });
    expect(payload.selectedCourses).toBeUndefined();
    fireEvent.click(first);
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
  });

  it('cancels a previous account load and never lets its late courses replace the new account', async () => {
    services({ config: { selectedCoursesByAccount: { bob: ['b'] } } });
    const old = deferred();
    api.post.mockImplementation((_url, body) => body.username === 'alice' ? old.promise : Promise.resolve(ok([{ courseId: 'b', title: 'Bob course' }])));
    const start = vi.fn();
    const view = render(<CourseSelection userInfo={account} onStartStudy={start} />);
    const previousSignal = api.post.mock.calls[0][2].signal;
    view.rerender(<CourseSelection userInfo={{ ...account, username: 'bob' }} onStartStudy={start} />);
    await screen.findByRole('button', { name: /Bob course/ });
    expect(previousSignal.aborted).toBe(true);
    await act(async () => old.resolve(ok(courses)));
    expect(screen.queryByText('Course one')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    expect(start.mock.calls[0][0].course_list).toEqual(['b']);
  });

  it('does not enable starting when the course list is empty', async () => {
    services();
    api.post.mockResolvedValue(ok([]));
    render(<CourseSelection userInfo={account} onStartStudy={vi.fn()} />);
    await screen.findByText('暂无课程');
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
  });

  it('keeps and auto-saves course-selection changes across a progress round trip', async () => {
    services();
    await sessionStore.rememberLogin('alice');
    render(<App />);
    await screen.findByRole('button', { name: /Course one/ });
    // 恢复的选择是 ['1', '2']：点掉 Course one，只留 Course two，再调一个参数。
    fireEvent.click(screen.getByRole('button', { name: /Course one/ }));
    fireEvent.change(screen.getByLabelText('播放倍速'), { target: { value: '1.6' } });
    const configCalls = () => api.post.mock.calls.filter(([url]) => url === '/config');
    expect(configCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    await screen.findByText('task-one');
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '返回运行任务' });
    expect(screen.getByRole('button', { name: '自动学习' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('播放倍速').value).toBe('1.6');
    expect(screen.getByRole('button', { name: /Course one/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /Course two/ }).getAttribute('aria-pressed')).toBe('true');
    expect(configCalls()).toHaveLength(1);
    expect(configCalls()[0][1].settings.speed).toBe(1.6);
    expect(screen.getByText(configSavedMessage)).toBeTruthy();
  });
});

describe('task navigation', () => {
  it('resumes the saved task before polling and keeps its ID without starting a second task', async () => {
    services();
    await sessionStore.rememberLogin('alice');
    await sessionStore.rememberTask({ username: 'alice', taskId: 'interrupted-task' });
    const resuming = deferred();
    const normalPost = api.post.getMockImplementation();
    api.post.mockImplementation((url, body, options) => url.endsWith('/resume') ? resuming.promise : normalPost(url, body, options));
    render(<React.StrictMode><App /></React.StrictMode>);
    await screen.findByText('正在恢复上次学习任务，并核对已完成的进度…');
    expect(api.post.mock.calls.filter(([url]) => url.endsWith('/resume'))).toHaveLength(1);
    expect(api.get.mock.calls.some(([url]) => url.startsWith('/task/'))).toBe(false);
    await act(async () => resuming.resolve(ok({ task_id: 'interrupted-task', status: 'running' })));
    await waitFor(() => expect(api.get.mock.calls.some(([url]) => url === '/task/interrupted-task')).toBe(true));
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(0);
    expect((await sessionStore.read()).activeTask.taskId).toBe('interrupted-task');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a failed recovery available for explicit retry without clearing its saved ID', async () => {
    services();
    await sessionStore.rememberLogin('alice');
    await sessionStore.rememberTask({ username: 'alice', taskId: 'interrupted-task' });
    const normalPost = api.post.getMockImplementation();
    let resumes = 0;
    api.post.mockImplementation((url, body, options) => url.endsWith('/resume') && resumes++ === 0
      ? Promise.reject({ response: { status: 503, data: { msg: '暂时离线' } } }) : normalPost(url, body, options));
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain('暂时离线');
    expect((await sessionStore.read()).activeTask.taskId).toBe('interrupted-task');
    expect(api.get.mock.calls.some(([url]) => url.startsWith('/task/'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '重试恢复任务' }));
    await waitFor(() => expect(api.get.mock.calls.some(([url]) => url === '/task/interrupted-task')).toBe(true));
    expect(api.post.mock.calls.filter(([url]) => url.endsWith('/resume'))).toHaveLength(2);
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(0);
  });

  it.each(['success', 'missing', 'error'])('ignores a late %s recovery after logging out and starting under another account', async (outcome) => {
    services();
    await sessionStore.rememberLogin('alice');
    await sessionStore.rememberTask({ username: 'alice', taskId: 'alice-interrupted' });
    const resuming = deferred();
    const normalPost = api.post.getMockImplementation();
    api.post.mockImplementation((url, body, options) => url.endsWith('/resume') ? resuming.promise : normalPost(url, body, options));
    render(<App />);
    await screen.findByText('正在恢复上次学习任务，并核对已完成的进度…');
    const oldSignal = api.post.mock.calls.find(([url]) => url.endsWith('/resume'))[2].signal;
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await logoutViaAccountMenu();
    await loginManually('bob');
    expect(oldSignal.aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    await screen.findByText('task-one');
    await act(async () => {
      if (outcome === 'success') resuming.resolve(ok({ task_id: 'alice-interrupted', status: 'running' }));
      else resuming.reject({ response: { status: outcome === 'missing' ? 404 : 500, data: { msg: 'old failure' } } });
    });
    expect(screen.getByText('task-one')).toBeTruthy();
    expect(screen.queryByText('alice-interrupted')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'bob', taskId: 'task-one' });
  }, 10000);

  it('keeps an active task while navigating, blocks duplicate starts, restores after refresh and clears on logout', async () => {
    services();
    await sessionStore.rememberLogin('alice');
    const view = render(<React.StrictMode><App /></React.StrictMode>);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('task-one');
    await waitFor(() => expect(JSON.parse(localStorage.getItem(SESSION_KEY)).activeTask?.taskId).toBe('task-one'));
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    const returnButton = await screen.findByRole('button', { name: '返回运行任务' });
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    fireEvent.click(returnButton);
    await screen.findByText('task-one');
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(1);
    expect(api.post.mock.calls.filter(([url]) => url === '/login')).toHaveLength(1);
    view.unmount();
    render(<App />);
    await screen.findByText('task-one');
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await logoutViaAccountMenu();
    await screen.findByLabelText(loginLabels.password);
    expect(localStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('adopts the running task returned by a 409 response', async () => {
    services({ conflict: true });
    await sessionStore.rememberLogin('alice');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('existing-task');
    await waitFor(() => expect(JSON.parse(localStorage.getItem(SESSION_KEY)).activeTask.taskId).toBe('existing-task'));
  });

  it.each(['idle', 'pending success', 'pending conflict'])('locks starting during logout from an %s session and ignores late responses after account changes', async (scenario) => {
    services();
    await sessionStore.rememberLogin('alice');
    const clearing = deferred();
    const clearSession = sessionStore.clear;
    vi.spyOn(sessionStore, 'clear').mockImplementationOnce(async () => {
      await clearing.promise;
      await clearSession();
    });
    const aliceStart = deferred();
    const bobStart = deferred();
    const normalPost = api.post.getMockImplementation();
    api.post.mockImplementation((url, body, options) => url === '/start'
      ? body.username === 'alice' ? aliceStart.promise : bobStart.promise
      : normalPost(url, body, options));
    render(<App />);
    const startButton = await screen.findByRole('button', { name: startStudyLabel });
    const pending = scenario !== 'idle';
    if (pending) fireEvent.click(startButton);
    const oldSignal = api.post.mock.calls.find(([url]) => url === '/start')?.[2].signal;
    const accountMenuButton = await logoutViaAccountMenu();
    expect(startButton.disabled).toBe(true);
    expect(accountMenuButton.disabled).toBe(true);
    if (pending) expect(oldSignal.aborted).toBe(true);
    fireEvent.click(startButton);
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(pending ? 1 : 0);
    expect(screen.queryByLabelText(loginLabels.password)).toBeNull();

    await act(async () => clearing.resolve());
    await loginManually('bob');
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    await act(async () => {
      if (scenario === 'pending conflict') {
        aliceStart.reject({ response: { status: 409, data: { data: { task_id: 'alice-task' } } } });
      } else aliceStart.resolve(ok({ task_id: 'alice-task' }));
    });
    const bobStarting = screen.getByRole('button', { name: '任务启动中' });
    expect(bobStarting.disabled).toBe(true);
    fireEvent.click(bobStarting);
    expect(api.post.mock.calls.filter(([url]) => url === '/start')).toHaveLength(pending ? 2 : 1);
    expect(screen.queryByText('alice-task')).toBeNull();
    await act(async () => bobStart.resolve(ok({ task_id: 'bob-task' })));
    await screen.findByText('bob-task');
    await waitFor(() => expect(JSON.parse(localStorage.getItem(SESSION_KEY)).activeTask).toEqual({ username: 'bob', taskId: 'bob-task' }));
    expect(JSON.parse(localStorage.getItem(SESSION_KEY)).login.username).toBe('bob');
  });

  it('preserves the logged-in account and allows retrying when clearing the session fails', async () => {
    services();
    await sessionStore.rememberLogin('alice');
    const clearing = deferred();
    vi.spyOn(sessionStore, 'clear').mockReturnValueOnce(clearing.promise);
    const oldStart = deferred();
    const normalPost = api.post.getMockImplementation();
    let starts = 0;
    api.post.mockImplementation((url, body, options) => url === '/start' && starts++ === 0
      ? oldStart.promise : normalPost(url, body, options));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    const accountMenuButton = await logoutViaAccountMenu();
    await act(async () => clearing.reject(new Error('clear failed')));
    expect((await screen.findByRole('alert')).textContent).toContain('清除保存的账号失败');
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.queryByLabelText(loginLabels.password)).toBeNull();
    expect(accountMenuButton.disabled).toBe(false);
    const retryButton = screen.getByRole('button', { name: startStudyLabel });
    expect(retryButton.disabled).toBe(false);
    fireEvent.click(retryButton);
    await screen.findByText('task-one');
    await act(async () => oldStart.resolve(ok({ task_id: 'old-task' })));
    expect(screen.queryByText('old-task')).toBeNull();
    expect(screen.getByText('task-one')).toBeTruthy();
    expect(api.post.mock.calls.filter(([url]) => url === '/login')).toHaveLength(1);
  });

  it.each([false, true])('shows the recovery storage failure on the actual progress page (conflict: %s)', async (conflict) => {
    services({ conflict });
    await sessionStore.rememberLogin('alice');
    vi.spyOn(sessionStore, 'rememberTask').mockRejectedValueOnce(new Error('storage unavailable'));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText(conflict ? 'existing-task' : 'task-one');
    expect(screen.getByText('实时任务监控')).toBeTruthy();
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain('恢复信息未能保存');
    expect(notice.textContent).toMatch(/请记下.*任务 ID/);
  });

  it.each(['alice', 'bob'])('does not attach a late recovery failure to a new task after logging in as %s', async (username) => {
    services();
    await sessionStore.rememberLogin('alice');
    const oldSave = deferred();
    vi.spyOn(sessionStore, 'rememberTask').mockReturnValueOnce(oldSave.promise);
    const normalPost = api.post.getMockImplementation();
    let starts = 0;
    api.post.mockImplementation((url, body, options) => url === '/start'
      ? Promise.resolve(ok({ task_id: starts++ === 0 ? 'old-task' : 'new-task' }))
      : normalPost(url, body, options));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('old-task');
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await logoutViaAccountMenu();
    await loginManually(username);
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    await screen.findByText('new-task');
    await act(async () => oldSave.reject(new Error('old storage failure')));
    expect(screen.getByText('new-task')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '返回运行任务' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SESSION_KEY)).activeTask).toEqual({ username, taskId: 'new-task' });
  });

  it('clears unrecoverable old task persistence and returns to course selection', async () => {
    services();
    const normalPost = api.post.getMockImplementation();
    api.post.mockImplementation((url, body, options) => url.endsWith('/resume') ? Promise.reject({ response: { status: 404 } }) : normalPost(url, body, options));
    await sessionStore.rememberLogin('alice');
    await sessionStore.rememberTask({ username: 'alice', taskId: 'expired-task' });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toContain('没有可恢复的记录');
    await waitFor(() => expect(JSON.parse(localStorage.getItem(SESSION_KEY)).activeTask).toBeNull());
    expect((await screen.findByRole('button', { name: startStudyLabel })).disabled).toBe(false);
  });

  it.each(['success', 'missing', 'error'])('ignores a late %s stop response after a new task starts for the same account', async (outcome) => {
    services();
    await sessionStore.rememberLogin('alice');
    const stopping = deferred();
    const normalPost = api.post.getMockImplementation();
    const normalGet = api.get.getMockImplementation();
    let starts = 0;
    let oldStatus = 'running';
    api.post.mockImplementation((url, body, options) => {
      if (url.endsWith('/stop')) return stopping.promise;
      if (url === '/start') return Promise.resolve(ok({ task_id: starts++ === 0 ? 'old-task' : 'new-task' }));
      return normalPost(url, body, options);
    });
    api.get.mockImplementation((url, options) => url === '/task/old-task'
      ? Promise.resolve(ok(taskState(oldStatus))) : normalGet(url, options));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    fireEvent.click(await screen.findByRole('button', { name: '停止任务' }));
    fireEvent.click(screen.getByRole('button', { name: '确认停止任务' }));
    const oldSignal = api.post.mock.calls.find(([url]) => url.endsWith('/stop'))[2].signal;
    oldStatus = 'completed';
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '查看上次任务' }, { timeout: 4500 });
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
    await screen.findByText('new-task');
    expect(oldSignal.aborted).toBe(true);
    await act(async () => {
      if (outcome === 'success') stopping.resolve(ok({ task_id: 'old-task', state: 'cancelled' }));
      else stopping.reject({ response: { status: outcome === 'missing' ? 404 : 500, data: { msg: 'old stop failure' } } });
    });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '返回运行任务' });
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'new-task' });
  }, 10000);

  it.each(['completed', 'partial', 'error', 'cancelled'])('allows a new task only after the tracked task becomes %s', async (status) => {
    services({ status });
    await sessionStore.rememberLogin('alice');
    await sessionStore.rememberTask({ username: 'alice', taskId: 'task-one' });
    render(<App />);
    await screen.findByText('task-one');
    await waitFor(() => expect(screen.queryByText('加载中')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '查看上次任务' });
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(false);
  });
});

describe('progress details', () => {
  it('shows failed, skipped and empty chapters distinctly and renders at most 500 log entries', async () => {
    const chapters = [
      { id: 'failed', title: 'Failed chapter', status: 'error', has_finished: true },
      { id: 'skipped', title: 'Skipped chapter', status: 'skipped', has_finished: false },
      { id: 'empty', title: 'Empty chapter', status: 'empty', has_finished: true },
    ];
    const logs = Array.from({ length: 510 }, (_, index) => ({ seq: index + 1, timestamp: 1, level: 'info', message: `line-${index}` }));
    api.get.mockImplementation(async (url) => url.endsWith('/details') ? ok({ courses: [{ id: 'c', title: 'Result course', status: 'partial', chapters }] }) : url.startsWith('/logs/') ? page(logs, 510) : ok(taskState('partial')));
    render(<StudyProgress taskId="one" />);
    await screen.findByText('line-509');
    const log = screen.getByRole(logRole);
    expect(within(log).getAllByText(/^line-/)).toHaveLength(500);
    expect(within(log).queryByText('line-0')).toBeNull();
    expect(screen.queryByText('所有任务已完成')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Result course/ }));
    const row = (title) => screen.getByText(title).closest('li');
    expect(within(row('Failed chapter')).getByText('失败')).toBeTruthy();
    expect(within(row('Skipped chapter')).getByText('已跳过')).toBeTruthy();
    expect(within(row('Empty chapter')).getByText('无任务')).toBeTruthy();
    expect(screen.getByText('1 / 3 章节')).toBeTruthy();
  });

  it('cancels old task requests on task change, resets the cursor and ignores late old logs', async () => {
    const oldDetails = deferred();
    const oldLogs = deferred();
    api.get.mockImplementation(async (url) => {
      if (url === '/task/old/details') return oldDetails.promise;
      if (url === '/logs/old') return oldLogs.promise;
      if (url.endsWith('/details')) return ok({ courses: [] });
      if (url.startsWith('/logs/')) return page([{ seq: 1, message: 'new-log', timestamp: 1 }], 1);
      return ok(taskState(url === '/task/old' ? 'running' : 'completed'));
    });
    const view = render(<StudyProgress taskId="old" />);
    await waitFor(() => expect(api.get.mock.calls.some(([url]) => url === '/logs/old')).toBe(true));
    const oldSignal = api.get.mock.calls.find(([url]) => url === '/logs/old')[1].signal;
    view.rerender(<StudyProgress taskId="new" />);
    await screen.findByText('new-log');
    expect(oldSignal.aborted).toBe(true);
    expect(api.get.mock.calls.find(([url]) => url === '/logs/new')[1].params.after).toBe(0);
    await act(async () => { oldDetails.resolve(ok({ courses: [] })); oldLogs.resolve(page([{ seq: 99, message: 'old-log' }], 99)); });
    expect(screen.queryByText('old-log')).toBeNull();
    view.unmount();
    expect(api.get.mock.calls.find(([url]) => url === '/logs/new')[1].signal.aborted).toBe(true);
  });
});

it('migrates legacy login to cookie-only authentication and falls back to manual login when expired', async () => {
  localStorage.setItem(SAVED_LOGIN_KEY, JSON.stringify({ username: 'alice', password: 'legacy-test-password' }));
  api.post.mockImplementation(async (_url, body) => {
    if (body.use_cookies) throw { response: { status: 401 } };
    return ok({ username: 'alice' });
  });
  const success = vi.fn();
  render(<React.StrictMode><Login onLoginSuccess={success} /></React.StrictMode>);
  await screen.findByText('保存的登录会话不可用，请输入密码重新登录');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post.mock.calls[0][1]).toEqual({ username: 'alice', password: '', use_cookies: true });
  expect(localStorage.getItem(SAVED_LOGIN_KEY)).toBeNull();
  expect(screen.getByLabelText(loginLabels.password).value).toBe('');
  fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'new-test-password' } });
  fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
  await waitFor(() => expect(success).toHaveBeenCalledOnce());
  expect(success.mock.calls[0][0]).toEqual(account);
  expect(localStorage.getItem(SESSION_KEY)).not.toContain('password');
});

it.each(['courses', 'progress'])('keeps the %s preview usable without backend requests', async (preview) => {
  window.history.replaceState({}, '', `/?preview=${preview}`);
  render(<App />);
  if (preview === 'courses') {
    fireEvent.click(await screen.findByRole('button', { name: /大学英语/ }));
    fireEvent.click(screen.getByRole('button', { name: startStudyLabel }));
  }
  await screen.findByText('preview-task');
  fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
  await screen.findByRole('button', { name: startStudyLabel });
  fireEvent.change(screen.getByLabelText('播放倍速'), { target: { value: '1.5' } });
  await screen.findByText('演示配置已保存');
  expect(api.get).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();
  expect(localStorage.getItem(SESSION_KEY)).toBeNull();
});
