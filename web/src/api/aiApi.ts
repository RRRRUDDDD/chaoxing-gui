import api from './axios';

export type AiRecord = Record<string, unknown>;
export type AiRpcParams = object;

export interface AiRpcOptions {
  timeout?: number;
  signal?: AbortSignal;
}

export interface AiRpcEnvelope<T = unknown> {
  status?: boolean;
  msg?: string;
  data?: T;
}

export interface AgentCancelledError extends Error {
  cancelled: true;
}

export interface AgentRunStartResponse {
  runId?: string;
  [key: string]: unknown;
}

export interface AgentProgressSnapshot {
  status?: 'running' | 'completed' | 'cancelled' | 'error' | string;
  phase?: string;
  result?: unknown;
  error?: string;
  streamContent?: string;
  streamContentDelta?: string;
  streamContentReset?: boolean;
  streamContentLength?: number;
  streamReasoning?: string;
  streamReasoningDelta?: string;
  streamReasoningReset?: boolean;
  streamReasoningLength?: number;
  [key: string]: unknown;
}

export interface AgentChatOptions extends AiRpcOptions {
  onProgress?: (snapshot: AgentProgressSnapshot) => void;
}

export interface ScanLocalModelsOptions {
  host?: string;
  ports?: number[];
}

interface ErrorWithDetails {
  name?: string;
  message?: string;
  cancelled?: boolean;
  response?: {
    status?: number;
    data?: {
      msg?: string;
    };
  };
}

export async function aiRpc<T = AiRecord>(
  action: string,
  params: AiRpcParams = {},
  { timeout = 30000, signal }: AiRpcOptions = {},
): Promise<T> {
  const response = await api.post<AiRpcEnvelope<T>>(
    '/ai/rpc',
    { action, params },
    { timeout, signal },
  );
  const body = response?.data;
  if (!body || body.status !== true) {
    throw new Error(body?.msg || `AI 请求失败 (${action})`);
  }
  return body.data as T;
}

function makeCancelledError(): AgentCancelledError {
  const err = new Error('已停止本次生成') as AgentCancelledError;
  err.name = 'AbortError';
  err.cancelled = true;
  return err;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeCancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function asErrorLike(err: unknown): ErrorWithDetails | null {
  return err && typeof err === 'object' ? (err as ErrorWithDetails) : null;
}

async function runAgentWithProgress<T = AiRecord>(
  params: AiRpcParams,
  { onProgress, signal, timeout = 180000 }: AgentChatOptions = {},
): Promise<T> {
  let started: AgentRunStartResponse | undefined;
  try {
    started = await aiRpc<AgentRunStartResponse>('agent.chat.start', params, { timeout: 25000, signal });
  } catch (err) {
    const errLike = asErrorLike(err);
    if (signal?.aborted || errLike?.name === 'CanceledError' || errLike?.name === 'AbortError') {
      throw makeCancelledError();
    }
    if (/未知 AI 操作/.test(String(errLike?.message || ''))) {
      return aiRpc<T>('agent.chat', params, { timeout, signal });
    }
    throw err;
  }

  const runId = started?.runId;
  if (!runId) {
    return aiRpc<T>('agent.chat', params, { timeout, signal });
  }

  const sendCancel = () => {
    aiRpc('agent.chat.cancel', { runId }, { timeout: 5000 }).catch(() => {});
  };
  const onAbort = () => sendCancel();
  signal?.addEventListener('abort', onAbort, { once: true });

  const deadline = Date.now() + Math.max(30000, timeout);
  let contentOffset = 0;
  let reasoningOffset = 0;
  let accumulatedContent = '';
  let accumulatedReasoning = '';
  let consecutivePollErrors = 0;
  const MAX_POLL_RETRIES = 4;

  const isTransientPollError = (err: unknown): boolean => {
    const like = asErrorLike(err);
    const status = like?.response?.status;
    if (typeof status === 'number') {
      return status >= 500 || status === 408 || status === 429;
    }
    const msg = String(like?.message || '');
    return !msg.includes('不存在') && !msg.includes('已过期');
  };

  const applySnapshot = (snap: AgentProgressSnapshot | null): { done: boolean; value?: T } => {
    if (snap) {
      if (snap.streamContentReset) {
        accumulatedContent = String(snap.streamContentDelta || '');
      } else if (typeof snap.streamContentDelta === 'string') {
        accumulatedContent += snap.streamContentDelta;
      } else if (typeof snap.streamContent === 'string') {
        accumulatedContent = snap.streamContent;
      }
      contentOffset = typeof snap.streamContentLength === 'number'
        ? snap.streamContentLength
        : accumulatedContent.length;

      if (snap.streamReasoningReset) {
        accumulatedReasoning = String(snap.streamReasoningDelta || '');
      } else if (typeof snap.streamReasoningDelta === 'string') {
        accumulatedReasoning += snap.streamReasoningDelta;
      } else if (typeof snap.streamReasoning === 'string') {
        accumulatedReasoning = snap.streamReasoning;
      }
      reasoningOffset = typeof snap.streamReasoningLength === 'number'
        ? snap.streamReasoningLength
        : accumulatedReasoning.length;

      onProgress?.({
        ...snap,
        streamContent: accumulatedContent,
        streamReasoning: accumulatedReasoning,
      });
    }
    if (snap?.status === 'completed') {
      return { done: true, value: snap.result as T };
    }
    if (snap?.status === 'cancelled') {
      throw makeCancelledError();
    }
    if (snap?.status === 'error') {
      throw new Error(snap.error || 'AI 助教响应失败');
    }
    return { done: false };
  };

  try {
    while (true) {
      if (signal?.aborted) {
        sendCancel();
        throw makeCancelledError();
      }
      if (Date.now() > deadline) {
        // Before failing on timeout (e.g. after returning from mobile background), perform one final status check.
        try {
          const finalSnap = await aiRpc<AgentProgressSnapshot | null>(
            'agent.chat.poll',
            { runId, contentOffset, reasoningOffset },
            { timeout: 8000, signal },
          );
          const finalRes = applySnapshot(finalSnap);
          if (finalRes.done) return finalRes.value as T;
        } catch {
          // Proceed with timeout error below
        }
        sendCancel();
        throw new Error('Agent 执行超时，已自动停止，请稍后重试');
      }

      let snap: AgentProgressSnapshot | null = null;
      try {
        snap = await aiRpc<AgentProgressSnapshot | null>(
          'agent.chat.poll',
          { runId, contentOffset, reasoningOffset },
          { timeout: 10000, signal },
        );
        consecutivePollErrors = 0;
      } catch (pollErr) {
        const pollErrLike = asErrorLike(pollErr);
        if (
          signal?.aborted
          || pollErrLike?.name === 'CanceledError'
          || pollErrLike?.name === 'AbortError'
          || pollErrLike?.cancelled
        ) {
          throw pollErr;
        }
        consecutivePollErrors += 1;
        if (!isTransientPollError(pollErr) || consecutivePollErrors > MAX_POLL_RETRIES) {
          throw pollErr;
        }
        const backoffMs = Math.min(4000, 500 * (2 ** (consecutivePollErrors - 1)));
        await sleepWithSignal(backoffMs, signal);
        continue;
      }

      const applied = applySnapshot(snap);
      if (applied.done) {
        return applied.value as T;
      }

      const isHidden = typeof document !== 'undefined' && document.hidden;
      const isStreamingActive = snap?.phase === 'streaming'
        || Boolean(snap?.streamContentDelta)
        || Boolean(snap?.streamReasoningDelta);
      const nextDelay = isHidden ? 2500 : (isStreamingActive ? 180 : 320);
      await sleepWithSignal(nextDelay, signal);
    }
  } catch (err) {
    const errLike = asErrorLike(err);
    if (signal?.aborted || errLike?.name === 'CanceledError' || errLike?.name === 'AbortError' || errLike?.cancelled) {
      sendCancel();
      throw makeCancelledError();
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function scanLocalModels<T = AiRecord>(
  options: ScanLocalModelsOptions = {},
  { timeout = 10000, signal }: AiRpcOptions = {},
): Promise<T> {
  const payload: ScanLocalModelsOptions = {};
  if (typeof options?.host === 'string' && options.host.trim()) {
    payload.host = options.host.trim();
  }
  if (Array.isArray(options?.ports) && options.ports.length > 0) {
    payload.ports = options.ports;
  }
  try {
    const response = await api.post<AiRpcEnvelope<T>>('/ai/local-models/scan', payload, { timeout, signal });
    const body = response?.data;
    if (!body || body.status !== true) {
      throw new Error(body?.msg || '扫描本地模型服务失败');
    }
    return body.data as T;
  } catch (err) {
    const serverMsg = asErrorLike(err)?.response?.data?.msg;
    if (serverMsg) {
      throw new Error(serverMsg, { cause: err });
    }
    throw err;
  }
}

export const aiApi = {
  // Config & models
  getConfig: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('config.get', {}, opts),
  saveConfig: <T = AiRecord>(payload: AiRpcParams, opts?: AiRpcOptions) => aiRpc<T>('config.save', payload, opts),
  getSummary: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('config.summary', {}, opts),
  getPresetPlatforms: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('presets.platforms', {}, opts),
  discoverPlatformModels: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('platforms.discoverModels', params, { timeout: 15000, ...opts }),
  scanLocalModels: <T = AiRecord>(options: ScanLocalModelsOptions = {}, opts: AiRpcOptions = {}) =>
    scanLocalModels<T>(options, opts),
  testModel: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('models.test', params, { timeout: 60000, ...opts }),
  testSearch: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('search.test', params, { timeout: 30000, ...opts }),

  // Local OCS HTTP server
  getServerStatus: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('server.status', {}, opts),
  toggleServer: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) => aiRpc<T>('server.toggle', params, opts),

  // Query engine & logs & stats
  runQuery: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('query.run', params, { timeout: 140000, ...opts }),
  listLogs: <T = AiRecord>(limit = 80, opts?: AiRpcOptions) => aiRpc<T>('logs.list', { limit }, opts),
  clearLogs: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('logs.clear', {}, opts),
  getStats: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('stats.get', {}, opts),

  // Folders
  listFolders: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('folders.list', {}, opts),
  createFolder: <T = AiRecord>(name: string, parentId: number | string = 0, opts?: AiRpcOptions) =>
    aiRpc<T>('folders.create', { name, parentId }, opts),
  renameFolder: <T = AiRecord>(id: number | string, name: string, opts?: AiRpcOptions) =>
    aiRpc<T>('folders.rename', { id, name }, opts),
  moveFolder: <T = AiRecord>(id: number | string, targetParentId: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('folders.move', { id, targetParentId }, opts),
  deleteFolder: <T = AiRecord>(id: number | string, deleteQuestions = false, opts?: AiRpcOptions) =>
    aiRpc<T>('folders.delete', { id, deleteQuestions }, opts),
  clearFolder: <T = AiRecord>(id: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('folders.clear', { id }, opts),

  // Questions
  listQuestions: <T = AiRecord>(params: AiRpcParams = {}, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.list', params, opts),
  saveQuestion: <T = AiRecord>(question: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.save', question, opts),
  deleteQuestions: <T = AiRecord>(ids: Array<number | string>, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.delete', { ids }, opts),
  moveQuestions: <T = AiRecord>(ids: Array<number | string>, targetFolderId: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.move', { ids, targetFolderId }, opts),
  setCorrection: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.correction', params, opts),
  importQuestions: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.import', params, { timeout: 60000, ...opts }),
  exportQuestions: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('questions.export', params, { timeout: 60000, ...opts }),

  // Practice
  getPracticeQueue: <T = AiRecord>(params: AiRpcParams = {}, opts?: AiRpcOptions) =>
    aiRpc<T>('practice.next', params, opts),
  submitPractice: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('practice.submit', params, opts),
  explainQuestion: <T = AiRecord>(questionId: number | string, userAnswer = '', opts?: AiRpcOptions) =>
    aiRpc<T>('practice.explain', { questionId, userAnswer }, { timeout: 120000, ...opts }),
  getPracticeHistory: <T = AiRecord>(limit = 50, opts?: AiRpcOptions) =>
    aiRpc<T>('practice.history', { limit }, opts),

  // Study graph
  listSubjects: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('study.subjects.list', {}, opts),
  saveSubject: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('study.subjects.save', params, opts),
  deleteSubject: <T = AiRecord>(id: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('study.subjects.delete', { id }, opts),
  getStudyGraph: <T = AiRecord>(subjectId: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.get', { subjectId }, opts),
  saveGraphNode: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.node.save', params, opts),
  deleteGraphNode: <T = AiRecord>(id: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.node.delete', { id }, opts),
  saveGraphEdge: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.edge.save', params, opts),
  deleteGraphEdge: <T = AiRecord>(id: number | string, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.edge.delete', { id }, opts),
  linkQuestionNode: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.link', params, opts),
  reviewGraphNode: <T = AiRecord>(nodeId: number | string, quality: string | number, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.review', { nodeId, quality }, opts),
  generateStudyGraph: <T = AiRecord>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('study.graph.generate', params, { timeout: 140000, ...opts }),

  // AI Tutor Agent
  listAgentSessions: <T = AiRecord>(opts?: AiRpcOptions) => aiRpc<T>('agent.sessions.list', {}, opts),
  createAgentSession: <T = AiRecord>(title = '新对话', opts?: AiRpcOptions) =>
    aiRpc<T>('agent.sessions.create', { title }, opts),
  renameAgentSession: <T = AiRecord>(id: string, title: string, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.sessions.rename', { id, title }, opts),
  deleteAgentMessage: <T = AiRecord>(id: string, index: number, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.sessions.deleteMessage', { id, index }, opts),
  clearAgentSession: <T = AiRecord>(id: string, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.sessions.clear', { id }, opts),
  deleteAgentSession: <T = AiRecord>(id: string, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.sessions.delete', { id }, opts),
  startAgentRun: <T = AgentRunStartResponse>(params: AiRpcParams, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.chat.start', params, opts),
  pollAgentRun: <T = AgentProgressSnapshot>(runId: string, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.chat.poll', { runId }, opts),
  approveAgentAction: <T = AiRecord>(
    runId: string,
    approvalId: string,
    approved: boolean,
    opts?: AiRpcOptions,
  ) => aiRpc<T>('agent.chat.approve', { runId, approvalId, approved: Boolean(approved) }, opts),
  cancelAgentRun: <T = AiRecord>(runId: string, opts?: AiRpcOptions) =>
    aiRpc<T>('agent.chat.cancel', { runId }, opts),
  chatWithAgent: <T = AiRecord>(params: AiRpcParams, opts: AgentChatOptions = {}) => (
    typeof opts?.onProgress === 'function'
      ? runAgentWithProgress<T>(params, opts)
      : aiRpc<T>('agent.chat', params, { timeout: 140000, ...opts })
  ),
};
