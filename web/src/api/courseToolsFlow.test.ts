import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({ isTauri: vi.fn().mockReturnValue(false), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => core);

interface FixtureCall {
  method: string;
  path: string;
  payload: unknown;
  query: string;
}

interface FixtureState {
  calls: FixtureCall[];
  httpCalls: number;
  response: { status: number; body: Record<string, unknown> };
}

const credentials = { username: 'alice', password: '', use_cookies: true };
const recipes = [
  { name: 'visits', task_type: 'visits', tool_options: { count: 10, interval: 30 } },
  { name: 'video catalog', task_type: 'catalog', tool_options: { purpose: 'video_time' } },
  { name: 'read catalog', task_type: 'catalog', tool_options: { purpose: 'read_time' } },
  { name: 'download catalog', task_type: 'catalog', tool_options: { purpose: 'download' } },
  { name: 'video time', task_type: 'video_time', tool_options: { source_task_id: 'catalog-1', resource_ids: ['video-1'], minutes: 0.5 } },
  { name: 'read time catalog', task_type: 'read_time', tool_options: { source_task_id: 'catalog-3', resource_ids: ['read-1'], minutes: 5 } },
  { name: 'read time url', task_type: 'read_time', tool_options: { urls: ['https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1218107929&courseId=266019740&clazzid=151748129'], minutes: 10 } },
  { name: 'download', task_type: 'download', tool_options: { source_task_id: 'catalog-2', resource_ids: ['file-1', 'video-1'] } },
];
let server: Server;
let origin: string;
let fixture: FixtureState;

function fixtureResponse(method: string, path: string, payload: unknown, query = '') {
  fixture.calls.push({ method, path, payload, query });
  return fixture.response;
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
      const body = Buffer.concat(chunks).toString();
      const url = new URL(request.url || '/', 'http://fixture.invalid');
      fixture.httpCalls += 1;
      const result = fixtureResponse(request.method || 'GET', url.pathname, body ? JSON.parse(body) : null, url.search);
      response.writeHead(result.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(result.body));
    } catch (error) {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ status: false, msg: error instanceof Error ? error.message : String(error) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  core.isTauri.mockReturnValue(false);
  core.invoke.mockReset();
  vi.restoreAllMocks();
});

afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

async function configureTransport(transport: 'browser' | 'tauri') {
  fixture = { calls: [], httpCalls: 0, response: { status: 200, body: { status: true, data: { task_id: 'tool-task' } } } };
  core.isTauri.mockReturnValue(transport === 'tauri');
  core.invoke.mockImplementation(async (command: string, args: { request: { operation: string; payload: unknown; taskId?: string } }) => {
    if (command !== 'api_request') throw new Error(`Unexpected command: ${command}`);
    const { operation, payload, taskId } = args.request;
    const routes: Record<string, [string, string]> = {
      start: ['POST', '/api/start'],
      taskStatus: ['GET', `/api/task/${taskId}`],
      taskDetails: ['GET', `/api/task/${taskId}/details`],
      taskStop: ['POST', `/api/task/${taskId}/stop`],
      taskResume: ['POST', `/api/task/${taskId}/resume`],
      taskOpenDownloads: ['POST', `/api/task/${taskId}/open-downloads`],
    };
    if (!routes[operation]) throw new Error(`Unexpected operation: ${operation}`);
    return fixtureResponse(...routes[operation], payload ?? null);
  });
  // Let the real entry point choose its adapter at startup for each runtime.
  vi.resetModules();
  const { default: api } = await import('./axios');
  if (transport !== 'tauri') api.defaults.baseURL = `${origin}/api`;
  return api;
}

function expectTransport(transport: 'browser' | 'tauri', operation: string, payload: unknown, taskId?: string) {
  if (transport === 'tauri') {
    expect(fixture.httpCalls).toBe(0);
    expect(core.invoke).toHaveBeenCalledExactlyOnceWith('api_request', {
      request: { operation, payload, ...(taskId ? { taskId } : {}), requestId: expect.any(Number) },
    });
  } else {
    expect(fixture.httpCalls).toBe(1);
    expect(core.invoke).not.toHaveBeenCalled();
  }
}

describe.each(['browser', 'tauri'] as const)('course tools over the %s Axios transport', (transport) => {
  it.each(recipes)('passes the $name recipe through the existing start operation', async ({ task_type, tool_options }) => {
    const api = await configureTransport(transport);
    const payload = { ...credentials, course_list: ['course-1'], task_type, tool_options };
    const response = await api.post('/start', payload);
    expect(response.status).toBe(200);
    expect(response.data).toEqual(fixture.response.body);
    expect(fixture.calls).toEqual([{ method: 'POST', path: '/api/start', payload, query: '' }]);
    expectTransport(transport, 'start', payload);
  });

  it('preserves a tool start conflict and its recovery task without retrying', async () => {
    const api = await configureTransport(transport);
    const payload = { ...credentials, course_list: ['course-1'], task_type: 'visits', tool_options: { count: 10, interval: 30 } };
    const body = { status: false, msg: '当前账号已有运行任务', data: { task_id: 'existing-tool' } };
    fixture.response = { status: 409, body };
    await expect(api.post('/start', payload)).rejects.toMatchObject({
      isAxiosError: true, response: { status: 409, data: body },
    });
    expect(fixture.calls).toEqual([{ method: 'POST', path: '/api/start', payload, query: '' }]);
    expectTransport(transport, 'start', payload);
  });

  it('opens the task download folder using its task ID and account', async () => {
    const api = await configureTransport(transport);
    const payload = { username: credentials.username };
    fixture.response = { status: 200, body: { status: true, msg: '下载目录已打开' } };
    const response = await api.post('/task/download-1_A/open-downloads', payload);
    expect(response.data).toEqual(fixture.response.body);
    expect(fixture.calls).toEqual([{ method: 'POST', path: '/api/task/download-1_A/open-downloads', payload, query: '' }]);
    expectTransport(transport, 'taskOpenDownloads', payload, 'download-1_A');
  });

  it.each([403, 404, 409])('preserves an open-downloads HTTP %s error without retrying', async (status) => {
    const api = await configureTransport(transport);
    const payload = { username: credentials.username };
    const body = { status: false, msg: '下载目录暂不可用' };
    fixture.response = { status, body };
    await expect(api.post('/task/download-1_A/open-downloads', payload)).rejects.toMatchObject({
      isAxiosError: true, response: { status, data: body },
    });
    expect(fixture.calls).toEqual([{ method: 'POST', path: '/api/task/download-1_A/open-downloads', payload, query: '' }]);
    expectTransport(transport, 'taskOpenDownloads', payload, 'download-1_A');
  });
});
