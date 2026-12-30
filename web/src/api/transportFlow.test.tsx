import React from 'react';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import App from '../App';
import DesktopStartup from '../components/DesktopStartup';
import api from './axios';
import { createTauriAdapter } from './tauriAdapter';
import { sessionStore, type SavedActiveTask, type SavedSession } from '../lib/sessionStore';
import { configSavedMessage, logRole, startStudyLabel } from '../lib/uiText';

const core = vi.hoisted(() => ({ isTauri: vi.fn().mockReturnValue(false), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => core);

interface FixtureCall {
  method: string;
  path: string;
  payload: Record<string, unknown> | null;
  after: number;
}

interface FixtureState {
  calls: FixtureCall[];
  config: Record<string, unknown>;
  session: SavedSession;
  status: string;
  finalDetails: number;
  gone: boolean;
  startSucceeds?: boolean;
  stopFailsOnce?: boolean;
  cancelRequested?: boolean;
}

const empty = (): SavedSession => ({ version: 1, login: null, activeTask: null });
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const ok = (data: unknown) => ({ status: 200, body: { status: true, data } });
const originalAdapter = api.defaults.adapter;
let server: Server;
let origin: string;
let fixture: FixtureState;

function fixtureApi(method: string, path: string, payload: Record<string, unknown> | null, after = 0) {
  fixture.calls.push({ method, path, payload, after });
  if (path === '/api/login') return ok({ username: payload?.username });
  if (path === '/api/courses') return ok([{ courseId: 'one', title: '模拟课程' }]);
  if (path === '/api/config') {
    if (method === 'POST' && payload) fixture.config = clone(payload);
    return ok(fixture.config);
  }
  if (path === '/api/start') {
    if (fixture.startSucceeds) {
      fixture.status = 'running';
      fixture.cancelRequested = false;
      return ok({ task_id: 'shared-task' });
    }
    return { status: 409, body: { status: false, data: { task_id: 'shared-task' } } };
  }
  if (fixture.gone) return { status: 404, body: { status: false, msg: '任务不存在或已过期' } };
  if (path === '/api/task/shared-task/resume') {
    if (fixture.status === 'interrupted') fixture.status = 'running';
    return ok({ task_id: 'shared-task', status: fixture.status });
  }
  if (path === '/api/task/shared-task/stop') {
    if (fixture.stopFailsOnce) {
      fixture.stopFailsOnce = false;
      return { status: 503, body: { status: false, msg: '停止暂时失败，请重试' } };
    }
    fixture.cancelRequested = true;
    return ok({ task_id: 'shared-task', state: 'stopping' });
  }
  if (path === '/api/task/shared-task') {
    return ok({ status: fixture.status, cancel_requested: fixture.cancelRequested, progress: 0, total: 1, stats: { completed_chapters: 0, total_chapters: 0 } });
  }
  const terminal = ['completed', 'cancelled'].includes(fixture.status);
  if (path === '/api/task/shared-task/details') {
    if (terminal && ++fixture.finalDetails === 1) return { status: 503, body: { status: false, msg: '模拟详情暂不可用' } };
    return ok({ courses: [] });
  }
  if (path === '/api/logs/shared-task') {
    const initial = { seq: 1, timestamp: 1, level: 'info', message: '初始日志' };
    const final = { seq: 2, timestamp: 2, level: 'info', message: '最终日志' };
    const logs = terminal ? [initial, final, final] : [initial, initial];
    return { status: 200, body: { status: true, data: logs, next_cursor: terminal ? 2 : 1, truncated: false } };
  }
  throw new Error(`Unexpected fixture request: ${method} ${path}`);
}

function sessionCommand(command: string, args: { username?: string; task?: SavedActiveTask | null } | undefined) {
  if (command === 'session_remember_login' && args?.username) {
    fixture.session = { version: 1, login: { username: args.username, use_cookies: true }, activeTask: fixture.session.login?.username === args.username ? fixture.session.activeTask : null };
  } else if (command === 'session_remember_task') {
    fixture.session.activeTask = args?.task ?? null;
  } else if (command === 'session_clear') fixture.session = empty();
  return clone(fixture.session);
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      const url = new URL(request.url || '/', 'http://fixture.invalid');
      const result = fixtureApi(request.method || 'GET', url.pathname, text ? JSON.parse(text) : null, Number(url.searchParams.get('after') || 0));
      response.writeHead(result.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result.body));
    } catch (error) {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: false, msg: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  cleanup();
  await sessionStore.clear();
  core.isTauri.mockReturnValue(false);
  core.invoke.mockReset();
  localStorage.clear();
  api.defaults.adapter = originalAdapter;
  api.defaults.baseURL = '/api';
  vi.restoreAllMocks();
});

afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

function configureTransport(transport: 'browser' | 'tauri', options: Partial<FixtureState> = {}) {
  fixture = { calls: [], config: { settings: {}, selectedCoursesByAccount: { alice: ['one'] } }, session: empty(), status: 'running', finalDetails: 0, gone: false, ...options };
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({ matches: true }) as unknown as MediaQueryList);
  core.isTauri.mockReturnValue(transport === 'tauri');
  if (transport === 'tauri') {
    core.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'backend_status') return { phase: 'ready' };
      if (command.startsWith('session_')) return sessionCommand(command, args as { username?: string; task?: SavedActiveTask | null } | undefined);
      if (command === 'api_cancel') return undefined;
      if (command !== 'api_request') throw new Error(`Unexpected command: ${command}`);
      const req = args?.request as { operation: string; payload: Record<string, unknown> | null; taskId?: string; after?: number };
      const { operation, payload, taskId, after } = req;
      const routes: Record<string, [string, string]> = {
        login: ['POST', '/api/login'], courses: ['POST', '/api/courses'],
        configRead: ['GET', '/api/config'], configWrite: ['POST', '/api/config'], start: ['POST', '/api/start'],
        taskStatus: ['GET', `/api/task/${taskId}`], taskDetails: ['GET', `/api/task/${taskId}/details`], taskLogs: ['GET', `/api/logs/${taskId}`],
        taskResume: ['POST', `/api/task/${taskId}/resume`],
        taskStop: ['POST', `/api/task/${taskId}/stop`],
      };
      const [method, path] = routes[operation];
      return fixtureApi(method, path, payload, after);
    });
    api.defaults.adapter = createTauriAdapter();
    api.defaults.baseURL = '/api';
  } else {
    api.defaults.adapter = originalAdapter;
    api.defaults.baseURL = `${origin}/api`;
  }
}

describe('shared task flow over real Axios transports', () => {
  it.each(['browser', 'tauri'] as const)('recovers 409, refreshes, retries final snapshots and clears 404 over %s', async (transport) => {
    configureTransport(transport);
    await sessionStore.rememberLogin('alice');
    const mount = () => render(<React.StrictMode><DesktopStartup intervalMs={100}><App /></DesktopStartup></React.StrictMode>);
    let view = mount();
    const start = await screen.findByRole('button', { name: startStudyLabel }) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('播放倍速'), { target: { value: '1.5' } });
    await screen.findByText(configSavedMessage);
    expect(fixture.calls.find((call) => call.method === 'POST' && call.path === '/api/config')?.payload?.selectedCoursesByAccount).toEqual({ alice: ['one'] });
    fireEvent.click(start);
    await screen.findByText('shared-task');
    await screen.findByText('初始日志');
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'shared-task' });
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await screen.findByRole('button', { name: '返回运行任务' });
    expect((screen.getByRole('button', { name: startStudyLabel }) as HTMLButtonElement).disabled).toBe(true);

    view.unmount();
    fixture.status = 'interrupted';
    view = mount();
    await screen.findByText('shared-task');
    await screen.findByText('初始日志');
    expect(fixture.status).toBe('running');
    expect(fixture.calls.filter((call) => call.path === '/api/task/shared-task/resume')).toHaveLength(2);
    fixture.status = 'completed';
    await screen.findByText('最终日志', {}, { timeout: 4500 });
    await waitFor(() => expect(fixture.finalDetails).toBe(2), { timeout: 4500 });
    const logs = within(screen.getByRole(logRole));
    expect(logs.getAllByText('初始日志')).toHaveLength(1);
    expect(logs.getAllByText('最终日志')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.path.startsWith('/api/logs/')).map((call) => call.after)).toEqual(expect.arrayContaining([0, 1, 2]));

    view.unmount();
    fixture.gone = true;
    view = mount();
    expect((await screen.findByRole('alert')).textContent).toContain('没有可恢复的记录');
    await waitFor(async () => expect(await sessionStore.read()).toEqual({ version: 1, login: { username: 'alice', use_cookies: true }, activeTask: null }));
    expect(((await screen.findByRole('button', { name: startStudyLabel })) as HTMLButtonElement).disabled).toBe(false);
    expect(fixture.calls.filter((call) => call.path === '/api/start')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.path === '/api/login').every((call) => call.payload?.use_cookies === true && call.payload?.password === '')).toBe(true);
    view.unmount();
  }, 25000);

  it.each(['browser', 'tauri'] as const)('stops a running task, retries failures and reopens its result over %s', async (transport) => {
    configureTransport(transport, { startSucceeds: true, stopFailsOnce: true });
    await sessionStore.rememberLogin('alice');
    const mount = () => render(<React.StrictMode><DesktopStartup intervalMs={100}><App /></DesktopStartup></React.StrictMode>);
    let view = mount();
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('初始日志');
    const stopRequests = () => fixture.calls.filter((call) => call.path.endsWith('/stop'));
    fireEvent.click(screen.getByRole('button', { name: '停止任务' }));
    expect(stopRequests()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认停止任务' }));
    await screen.findByText('停止暂时失败，请重试');
    expect((screen.getByRole('button', { name: '停止任务' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '停止任务' }));
    fireEvent.click(screen.getByRole('button', { name: '确认停止任务' }));
    await waitFor(() => expect(fixture.cancelRequested).toBe(true));
    expect(stopRequests()).toHaveLength(2);
    expect(stopRequests().every((call) => call.method === 'POST' && call.payload?.username === 'alice')).toBe(true);
    expect((screen.getByRole('button', { name: '停止任务' }) as HTMLButtonElement).disabled).toBe(true);

    // The request acknowledgement does not mean the workers have finished.
    expect(screen.queryByText('任务已手动停止')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    expect(((await screen.findByRole('button', { name: startStudyLabel })) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '返回运行任务' }));
    expect(((await screen.findByRole('button', { name: '停止任务' })) as HTMLButtonElement).disabled).toBe(true);
    fixture.status = 'cancelled';
    await screen.findByText('任务已手动停止', {}, { timeout: 4500 });
    await screen.findByText('最终日志');
    await waitFor(() => expect(fixture.finalDetails).toBe(2), { timeout: 4500 });
    expect(screen.queryByText('所有任务已完成')).toBeNull();
    expect(screen.queryByRole('button', { name: '停止任务' })).toBeNull();

    view.unmount();
    view = mount();
    await screen.findByText('任务已手动停止');
    expect(screen.queryByText(/恢复任务失败/)).toBeNull();
    expect(fixture.status).toBe('cancelled');
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    expect(((await screen.findByRole('button', { name: startStudyLabel })) as HTMLButtonElement).disabled).toBe(false);
    expect(fixture.calls.filter((call) => call.path === '/api/start')).toHaveLength(1);
    view.unmount();
  }, 25000);
});
