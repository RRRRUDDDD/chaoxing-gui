import { QueryClient } from '@tanstack/react-query';
import { validTaskId } from '../lib/sessionStore';
import { useTaskStore } from '../stores/useTaskStore';

export const DEFAULT_STALE_TIME_MS = 30_000;

export function createAppQueryClient(overrides = {}) {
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

export const queryClient = createAppQueryClient();

/**
 * Unified canonical TanStack Query keys across Chaoxing & AI modules.
 * Every entry is a frozen prefix tuple so invalidateQueries({ queryKey }) cleanly
 * targets both exact and parameterized queries.
 */
export const queryKeys = Object.freeze({
  chaoxingConfig: Object.freeze(['chaoxing', 'config']),
  chaoxingCourses: Object.freeze(['chaoxing', 'courses']),
  aiConfig: Object.freeze(['ai', 'config']),
  aiStats: Object.freeze(['ai', 'stats']),
  aiLogs: Object.freeze(['ai', 'logs']),
  aiFolders: Object.freeze(['ai', 'folders']),
  aiQuestions: Object.freeze(['ai', 'questions']),
  aiSubjects: Object.freeze(['ai', 'subjects']),
  aiStudyGraph: Object.freeze(['ai', 'study-graph']),
  aiPracticeQueue: Object.freeze(['ai', 'practice-queue']),
  aiPracticeHistory: Object.freeze(['ai', 'practice-history']),
  aiAgentSessions: Object.freeze(['ai', 'agent-sessions']),
  aiServerStatus: Object.freeze(['ai', 'server-status']),
});

/**
 * Convenience builders for parameterized queries sharing the canonical prefixes above.
 */
export const scopedQueryKeys = Object.freeze({
  chaoxingConfig: (username) => (username ? [...queryKeys.chaoxingConfig, username] : queryKeys.chaoxingConfig),
  chaoxingCourses: (username) => (username ? [...queryKeys.chaoxingCourses, username] : queryKeys.chaoxingCourses),
  aiLogs: (limit) => (limit != null ? [...queryKeys.aiLogs, limit] : queryKeys.aiLogs),
  aiQuestions: (params) => (params ? [...queryKeys.aiQuestions, params] : queryKeys.aiQuestions),
  aiStudyGraph: (subjectId) => (subjectId != null ? [...queryKeys.aiStudyGraph, subjectId] : queryKeys.aiStudyGraph),
  aiPracticeQueue: (params) => (params ? [...queryKeys.aiPracticeQueue, params] : queryKeys.aiPracticeQueue),
  aiPracticeHistory: (limit) => (limit != null ? [...queryKeys.aiPracticeHistory, limit] : queryKeys.aiPracticeHistory),
});

function resolveTaskStore(taskStore) {
  if (!taskStore) return useTaskStore.getState();
  if (typeof taskStore.getState === 'function') return taskStore.getState();
  return taskStore;
}

/**
 * Precisely dispatches AI Agent side-effects to TaskStore and TanStack Query
 * invalidation, replacing legacy dataVersion and configSyncVersion counters.
 */
export function applyAgentEffects(
  effects,
  {
    queryClient: qc = queryClient,
    taskStore,
    username,
    onNotify,
    onNavigate,
  } = {},
) {
  if (!Array.isArray(effects) || effects.length === 0) {
    return { handled: [], invalidatedKeys: [] };
  }

  const store = resolveTaskStore(taskStore);
  const handled = [];
  const keyMap = new Map();
  const queueInvalidate = (key) => {
    keyMap.set(JSON.stringify(key), key);
  };

  for (const effect of effects) {
    if (!effect || typeof effect !== 'object') continue;
    switch (effect.type) {
      case 'task_started': {
        const taskId = effect.taskId ?? effect.task_id;
        if (!validTaskId(taskId)) break;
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

export default queryClient;
