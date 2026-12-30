import { QueryClient, type QueryClientConfig, type QueryKey } from '@tanstack/react-query';
import { validTaskId } from '../lib/sessionStore';
import { useTaskStore } from '../stores/useTaskStore';

export const DEFAULT_STALE_TIME_MS = 30_000;

export function createAppQueryClient(overrides: QueryClientConfig = {}): QueryClient {
  return new QueryClient({
    ...overrides,
    defaultOptions: {
      ...overrides.defaultOptions,
      queries: {
        staleTime: DEFAULT_STALE_TIME_MS,
        retry: 1,
        refetchOnWindowFocus: false,
        ...overrides.defaultOptions?.queries,
      },
      mutations: {
        retry: 0,
        ...overrides.defaultOptions?.mutations,
      },
    },
  });
}

/**
 * Unified canonical TanStack Query keys across Chaoxing & AI modules.
 * Every entry is a frozen prefix tuple so invalidateQueries({ queryKey }) cleanly
 * targets both exact and parameterized queries.
 */
export const queryKeys = Object.freeze({
  chaoxingConfig: Object.freeze(['chaoxing', 'config'] as const),
  chaoxingCourses: Object.freeze(['chaoxing', 'courses'] as const),
  aiConfig: Object.freeze(['ai', 'config'] as const),
  aiStats: Object.freeze(['ai', 'stats'] as const),
  aiLogs: Object.freeze(['ai', 'logs'] as const),
  aiFolders: Object.freeze(['ai', 'folders'] as const),
  aiQuestions: Object.freeze(['ai', 'questions'] as const),
  aiSubjects: Object.freeze(['ai', 'subjects'] as const),
  aiStudyGraph: Object.freeze(['ai', 'study-graph'] as const),
  aiPracticeQueue: Object.freeze(['ai', 'practice-queue'] as const),
  aiPracticeHistory: Object.freeze(['ai', 'practice-history'] as const),
  aiAgentSessions: Object.freeze(['ai', 'agent-sessions'] as const),
  aiServerStatus: Object.freeze(['ai', 'server-status'] as const),
});

/**
 * Convenience builders for parameterized queries sharing the canonical prefixes above.
 */
export const scopedQueryKeys = Object.freeze({
  chaoxingConfig: (username?: string | null) =>
    (username ? ([...queryKeys.chaoxingConfig, username] as const) : queryKeys.chaoxingConfig),
  chaoxingCourses: (username?: string | null) =>
    (username ? ([...queryKeys.chaoxingCourses, username] as const) : queryKeys.chaoxingCourses),
  aiLogs: (limit?: number | null) =>
    (limit != null ? ([...queryKeys.aiLogs, limit] as const) : queryKeys.aiLogs),
  aiQuestions: (params?: unknown) =>
    (params ? ([...queryKeys.aiQuestions, params] as const) : queryKeys.aiQuestions),
  aiStudyGraph: (subjectId?: string | number | null) =>
    (subjectId != null ? ([...queryKeys.aiStudyGraph, subjectId] as const) : queryKeys.aiStudyGraph),
  aiPracticeQueue: (params?: unknown) =>
    (params ? ([...queryKeys.aiPracticeQueue, params] as const) : queryKeys.aiPracticeQueue),
  aiPracticeHistory: (limit?: number | null) =>
    (limit != null ? ([...queryKeys.aiPracticeHistory, limit] as const) : queryKeys.aiPracticeHistory),
});

export interface AgentEffect {
  type?: string;
  taskId?: string;
  task_id?: string;
  username?: string | null;
  taskType?: string | null;
  task_type?: string | null;
  message?: string;
  state?: string;
  [key: string]: unknown;
}

export interface AgentEffectNotificationAction {
  label: string;
  onClick: () => void;
}

export interface AgentEffectNotification {
  type: 'success' | 'info';
  message: string;
  taskId?: string;
  action?: AgentEffectNotificationAction;
  effect: AgentEffect;
}

export interface AgentTaskStoreActions {
  attachTask?: (
    taskId: string,
    options?: {
      username?: string | null;
      taskType?: string | null;
      persist?: boolean;
    },
  ) => void;
  applyExternalStop?: (effect: AgentEffect) => void;
}

export type AgentTaskStoreInput =
  | AgentTaskStoreActions
  | { getState: () => AgentTaskStoreActions };

export interface ApplyAgentEffectsOptions {
  queryClient?: Pick<QueryClient, 'invalidateQueries'> | null;
  taskStore?: AgentTaskStoreInput | null;
  username?: string | null;
  onNotify?: (notice: AgentEffectNotification) => void;
  onNavigate?: (path: string) => void;
}

export interface ApplyAgentEffectsResult {
  handled: string[];
  invalidatedKeys: QueryKey[];
}

function resolveTaskStore(taskStore?: AgentTaskStoreInput | null): AgentTaskStoreActions {
  if (!taskStore) return useTaskStore.getState();
  if ('getState' in taskStore && typeof taskStore.getState === 'function') {
    return taskStore.getState();
  }
  return taskStore as AgentTaskStoreActions;
}

/**
 * Precisely dispatches AI Agent side-effects to TaskStore and TanStack Query
 * invalidation, replacing legacy dataVersion and configSyncVersion counters.
 */
export function applyAgentEffects(
  effects: readonly AgentEffect[] | null | undefined,
  {
    queryClient: qc,
    taskStore,
    username,
    onNotify,
    onNavigate,
  }: ApplyAgentEffectsOptions = {},
): ApplyAgentEffectsResult {
  if (!Array.isArray(effects) || effects.length === 0) {
    return { handled: [], invalidatedKeys: [] };
  }

  const store = resolveTaskStore(taskStore);
  const handled: string[] = [];
  const keyMap = new Map<string, QueryKey>();
  const queueInvalidate = (key: QueryKey) => {
    keyMap.set(JSON.stringify(key), key);
  };

  for (const effect of effects) {
    if (!effect || typeof effect !== 'object') continue;
    switch (effect.type) {
      case 'task_started': {
        const taskId = effect.taskId ?? effect.task_id;
        if (typeof taskId !== 'string' || !validTaskId(taskId)) break;
        const owner = effect.username || username || null;
        store?.attachTask?.(taskId, {
          username: owner,
          taskType: effect.taskType ?? effect.task_type ?? null,
          persist: Boolean(owner),
        });
        const monitorPath = `/monitor/${encodeURIComponent(taskId)}`;
        onNotify?.({
          type: 'success',
          message: effect.message || 'Agent 已启动学习通任务',
          taskId,
          action: typeof onNavigate === 'function'
            ? { label: '查看进度', onClick: () => onNavigate(monitorPath) }
            : undefined,
          effect,
        });
        handled.push('task_started');
        break;
      }

      case 'task_stopped': {
        store?.applyExternalStop?.(effect);
        onNotify?.({
          type: 'info',
          message: effect.message || 'Agent 已提交停止学习通任务请求',
          effect,
        });
        handled.push('task_stopped');
        break;
      }

      case 'config_changed': {
        queueInvalidate(queryKeys.chaoxingConfig);
        queueInvalidate(queryKeys.aiConfig);
        queueInvalidate(queryKeys.aiServerStatus);
        handled.push('config_changed');
        break;
      }

      case 'bank_changed': {
        queueInvalidate(queryKeys.aiQuestions);
        queueInvalidate(queryKeys.aiFolders);
        queueInvalidate(queryKeys.aiStats);
        queueInvalidate(queryKeys.aiPracticeQueue);
        handled.push('bank_changed');
        break;
      }

      case 'graph_changed': {
        queueInvalidate(queryKeys.aiStudyGraph);
        queueInvalidate(queryKeys.aiSubjects);
        queueInvalidate(queryKeys.aiStats);
        handled.push('graph_changed');
        break;
      }

      default:
        break;
    }
  }

  const invalidatedKeys = [...keyMap.values()];
  if (qc && typeof qc.invalidateQueries === 'function') {
    for (const queryKey of invalidatedKeys) {
      Promise.resolve(qc.invalidateQueries({ queryKey })).catch(() => {});
    }
  }

  return { handled, invalidatedKeys };
}
