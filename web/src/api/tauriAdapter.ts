import {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type AxiosAdapter,
  type AxiosResponse,
  type CancelToken,
  type InternalAxiosRequestConfig,
} from 'axios';
import {
  desktopBridge,
  type TauriApiOperation,
  type TauriApiRequestWire,
  type TauriApiResponseWire,
} from '../lib/desktopBridge';

export type { TauriApiOperation, TauriApiRequestWire, TauriApiResponseWire } from '../lib/desktopBridge';

export interface TauriAdapterOptions {
  request?: (wire: TauriApiRequestWire) => Promise<TauriApiResponseWire>;
  cancel?: (requestId: number) => Promise<void>;
  eventTarget?: EventTarget | null;
}

interface TauriProxyError {
  kind?: 'cancelled' | 'timeout' | 'backendNotReady' | 'invalidRequest' | 'network' | string;
  reason?: string;
  phase?: string;
}

type LegacyCancelToken = CancelToken & {
  subscribe?: (listener: () => void) => void;
  unsubscribe?: (listener: () => void) => void;
};

type TaskActionName =
  | 'resume'
  | 'stop'
  | 'open-downloads'
  | 'cancel-shutdown'
  | 'quiz-review'
  | 'face-verify'
  | 'captcha';

const MAX_LOG_CURSOR = 0xffffffff;
const MAX_DIAGNOSTIC_DESCRIPTION = 2000;
const TASK_ID = '[a-zA-Z0-9_-]{1,128}';
const ROUTES = {
  'post /login': 'login',
  'post /login/qr/create': 'loginQrCreate',
  'post /login/qr/status': 'loginQrStatus',
  'post /login/qr/cancel': 'loginQrCancel',
  'post /courses': 'courses',
  'post /course/statistics': 'courseStatistics',
  'get /config': 'configRead',
  'post /config': 'configWrite',
  'post /start': 'start',
  'post /homework/list': 'homeworkList',
  'post /homework/run': 'homeworkRun',
  'get /security/encryption': 'securityEncryptionRead',
  'post /security/encryption': 'securityEncryptionWrite',
  'get /diagnostics/report': 'diagnosticsReport',
  'get /capabilities': 'capabilities',
  'post /ai/rpc': 'aiRpc',
  'post /ai/local-models/scan': 'aiLocalModelsScan',
};
const TASK_ACTION_RE = new RegExp(`^/task/(${TASK_ID})/(resume|stop|open-downloads|cancel-shutdown|quiz-review|face-verify|captcha)$`);
const TASK_GET_RE = new RegExp(`^/task/(${TASK_ID})(/(details|captcha))?$`);
const TASK_LOGS_RE = new RegExp(`^/logs/(${TASK_ID})$`);
let lastRequestId: number | undefined;

function nextRequestId(): number {
  if (lastRequestId === undefined) {
    // A fresh cryptographic prefix on every page load avoids reusing a previous
    // page's pending request IDs. A shared counter separates concurrent adapters.
    const seed = globalThis.crypto.getRandomValues(new Uint32Array(2));
    lastRequestId = (seed[0] & 0x1fffff) * 0x100000000 + seed[1];
  }
  lastRequestId = lastRequestId >= Number.MAX_SAFE_INTEGER ? 1 : lastRequestId + 1;
  return lastRequestId;
}

const invalidRequest = (config: InternalAxiosRequestConfig): AxiosError => (
  new AxiosError('请求参数格式错误', AxiosError.ERR_BAD_REQUEST, config)
);

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
);

function requestOperation(config: InternalAxiosRequestConfig): Omit<TauriApiRequestWire, 'requestId'> {
  if (config.baseURL != null && !['/api', '/api/'].includes(config.baseURL)) throw invalidRequest(config);
  if (typeof config.url !== 'string' || config.url.includes('#') || config.paramsSerializer) throw invalidRequest(config);
  if (config.responseType && !['json', 'text'].includes(config.responseType)) throw invalidRequest(config);
  const [rawPath, ...queryParts] = config.url.split('?');
  const path = rawPath.startsWith('/api/') ? rawPath.slice(4) : rawPath;
  const method = (config.method || 'get').toLowerCase();
  let operation: string | undefined = (ROUTES as Record<string, string>)[`${method} ${path}`];
  let taskId: string | undefined;
  if (!operation && method === 'post') {
    const task = path.match(TASK_ACTION_RE) as [string, string, TaskActionName] | null;
    if (task) {
      operation = {
        resume: 'taskResume',
        stop: 'taskStop',
        'open-downloads': 'taskOpenDownloads',
        'cancel-shutdown': 'taskCancelShutdown',
        'quiz-review': 'taskQuizReview',
        'face-verify': 'taskFaceVerify',
        captcha: 'taskCaptchaResolve',
      }[task[2]];
      taskId = task[1];
    }
  }
  if (!operation && method === 'get') {
    const task = path.match(TASK_GET_RE);
    const logs = path.match(TASK_LOGS_RE);
    if (task) {
      operation = task[3] === 'details'
        ? 'taskDetails'
        : task[3] === 'captcha'
          ? 'taskCaptcha'
          : 'taskStatus';
      taskId = task[1];
    } else if (logs) { operation = 'taskLogs'; taskId = logs[1]; }
  }
  if (!operation || queryParts.length > 1) throw invalidRequest(config);

  const parameters: Array<[string, unknown]> = [...new URLSearchParams(queryParts[0] || '')];
  if (config.params != null) {
    if (config.params instanceof URLSearchParams) parameters.push(...config.params);
    else if (isRecord(config.params)) parameters.push(...Object.entries(config.params));
    else throw invalidRequest(config);
  }
  let after: number | undefined;
  let includeLogs: boolean | undefined;
  let description: string | undefined;
  if (operation === 'taskLogs') {
    if (parameters.length > 1 || parameters.some(([key]) => key !== 'after')) throw invalidRequest(config);
    const cursor = parameters.length ? parameters[0][1] : 0;
    if ((typeof cursor !== 'number' && typeof cursor !== 'string') || !/^\d+$/.test(String(cursor))) throw invalidRequest(config);
    after = Number(cursor);
    if (!Number.isSafeInteger(after) || after < 0 || after > MAX_LOG_CURSOR) throw invalidRequest(config);
  } else if (operation === 'diagnosticsReport') {
    const seenKeys = new Set<string>();
    for (const [key, rawValue] of parameters) {
      if (seenKeys.has(key)) throw invalidRequest(config);
      seenKeys.add(key);
      if (key === 'include_logs') {
        if (typeof rawValue === 'boolean') {
          includeLogs = rawValue;
        } else if (typeof rawValue === 'string' && /^(?:true|false|1|0)$/i.test(rawValue.trim())) {
          const normalized = rawValue.trim().toLowerCase();
          includeLogs = normalized === 'true' || normalized === '1';
        } else {
          throw invalidRequest(config);
        }
      } else if (key === 'description') {
        if (typeof rawValue !== 'string' || [...rawValue].length > MAX_DIAGNOSTIC_DESCRIPTION) {
          throw invalidRequest(config);
        }
        description = rawValue;
      } else {
        throw invalidRequest(config);
      }
    }
  } else if (parameters.length || queryParts.length) throw invalidRequest(config);

  let payload: Record<string, unknown> | null = null;
  if (method === 'post') {
    let parsed: unknown;
    try { parsed = typeof config.data === 'string' ? JSON.parse(config.data) : config.data; }
    catch { throw invalidRequest(config); }
    if (!isRecord(parsed)) throw invalidRequest(config);
    payload = parsed;
  } else if (config.data != null) throw invalidRequest(config);
  return {
    operation: operation as TauriApiOperation,
    payload,
    ...(taskId ? { taskId } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(includeLogs !== undefined ? { includeLogs } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

function timeoutError(config: InternalAxiosRequestConfig): AxiosError {
  return new AxiosError(
    config.timeoutErrorMessage || '请求超时，请稍后重试',
    config.transitional?.clarifyTimeoutError ? AxiosError.ETIMEDOUT : AxiosError.ECONNABORTED,
    config,
  );
}

type CanceledErrorCtor = new (message?: string, config?: InternalAxiosRequestConfig) => CanceledError<unknown>;

function createCanceledError(config: InternalAxiosRequestConfig): CanceledError<unknown> {
  return new (CanceledError as unknown as CanceledErrorCtor)('请求已取消', config);
}

function proxyError(error: unknown, config: InternalAxiosRequestConfig): AxiosError {
  const err = error && typeof error === 'object' ? (error as TauriProxyError) : null;
  if (err?.kind === 'cancelled') return createCanceledError(config);
  if (err?.kind === 'timeout') return timeoutError(config);
  const message = err?.kind === 'backendNotReady' ? '服务尚未就绪，请稍后重新检查'
    : err?.kind === 'invalidRequest' ? '请求参数格式错误' : '无法连接学习服务，请稍后重试';
  const result = new AxiosError(message, err?.kind === 'invalidRequest' ? AxiosError.ERR_BAD_REQUEST : AxiosError.ERR_NETWORK, config);
  result.cause = error;
  return result;
}

export function createTauriAdapter({
  request = desktopBridge.apiRequest,
  cancel = desktopBridge.apiCancel,
  eventTarget = globalThis.window,
}: TauriAdapterOptions = {}): AxiosAdapter {
  const pending = new Set<() => void>();
  let closing = false;
  const onPageHide = () => {
    closing = true;
    for (const abort of [...pending]) abort();
  };

  return (config: InternalAxiosRequestConfig) => new Promise<AxiosResponse>((resolve, reject) => {
    const cancelToken = config.cancelToken as LegacyCancelToken | undefined;
    const signal = config.signal as AbortSignal | undefined;
    if (closing || signal?.aborted || cancelToken?.reason) {
      reject(createCanceledError(config));
      return;
    }
    let wire: TauriApiRequestWire;
    let timeout: number;
    try {
      wire = { ...requestOperation(config), requestId: nextRequestId() };
      timeout = config.timeout ?? 30000;
      if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
        throw new AxiosError('请求超时设置无效', AxiosError.ERR_BAD_OPTION_VALUE, config);
      }
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let sent = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: unknown, response?: AxiosResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cancelToken?.unsubscribe?.(onAbort);
      pending.delete(onAbort);
      if (!pending.size) eventTarget?.removeEventListener('pagehide', onPageHide);
      if (error) reject(error);
      else resolve(response as AxiosResponse);
    };
    const stop = (error: unknown) => {
      if (settled) return;
      if (sent) {
        // Closing the page may also close IPC. Consume cancellation failures;
        // the caller must still stop waiting and ignore the late request result.
        try { Promise.resolve(cancel(wire.requestId)).catch(() => {}); } catch { /* Already closed. */ }
      }
      finish(error);
    };
    const onAbort = () => stop(createCanceledError(config));
    if (!pending.size) eventTarget?.addEventListener('pagehide', onPageHide);
    pending.add(onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    cancelToken?.subscribe?.(onAbort);
    if (signal?.aborted || cancelToken?.reason) onAbort();
    if (settled) return;
    if (timeout > 0) timer = setTimeout(() => stop(timeoutError(config)), timeout);

    const onResponse = (value: TauriApiResponseWire) => {
      if (settled) return;
      try {
        if (!value || !Number.isInteger(value.status) || value.status < 100 || value.status > 599 || !Object.hasOwn(value, 'body')) {
          throw new AxiosError('学习服务返回了无效响应', AxiosError.ERR_BAD_RESPONSE, config);
        }
        // Axios has already transformed the request. Give its response pipeline
        // the same raw JSON text as HTTP, including for custom/error transforms.
        const data = JSON.stringify(value.body);
        if (data === undefined) throw new AxiosError('学习服务返回了无效响应', AxiosError.ERR_BAD_RESPONSE, config);
        const response: AxiosResponse = {
          data,
          status: value.status,
          statusText: '',
          headers: new AxiosHeaders({ 'Content-Type': 'application/json' }),
          config,
          request: { requestId: wire.requestId },
        };
        if (!config.validateStatus || config.validateStatus(response.status)) finish(null, response);
        else {
          finish(new AxiosError(
            `Request failed with status code ${response.status}`,
            response.status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
            config,
            response.request,
            response,
          ));
        }
      } catch (error) { finish(error); }
    };
    sent = true;
    try {
      Promise.resolve(request(wire)).then(onResponse, (error) => finish(proxyError(error, config)));
    } catch (error) { finish(proxyError(error, config)); }
  });
}
