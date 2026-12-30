import { afterEach, describe, expect, it, vi } from 'vitest';
import * as queryClientModule from './queryClient';
import {
  applyAgentEffects,
  createAppQueryClient,
  DEFAULT_STALE_TIME_MS,
  queryKeys,
  scopedQueryKeys,
  type AgentEffectNotification,
} from './queryClient';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('queryClient and applyAgentEffects', () => {
  it('configures default options suitable for local backend (30s staleTime, retry 1, no focus refetch) without exporting an unmounted singleton', () => {
    const client = createAppQueryClient();
    const defaults = client.getDefaultOptions();
    expect(defaults.queries?.staleTime).toBe(DEFAULT_STALE_TIME_MS);
    expect(defaults.queries?.staleTime).toBe(30_000);
    expect(defaults.queries?.retry).toBe(1);
    expect(defaults.queries?.refetchOnWindowFocus).toBe(false);
    expect('queryClient' in queryClientModule).toBe(false);
    expect('default' in queryClientModule).toBe(false);
  });

  it('exposes all canonical queryKeys and scopedQueryKeys builders', () => {
    expect(Object.keys(queryKeys)).toEqual(expect.arrayContaining([
      'chaoxingConfig',
      'chaoxingCourses',
      'aiConfig',
      'aiStats',
      'aiLogs',
      'aiFolders',
      'aiQuestions',
      'aiSubjects',
      'aiStudyGraph',
      'aiPracticeQueue',
      'aiPracticeHistory',
      'aiAgentSessions',
    ]));
    expect(scopedQueryKeys.chaoxingCourses('alice')).toEqual(['chaoxing', 'courses', 'alice']);
    expect(scopedQueryKeys.aiStudyGraph(42)).toEqual(['ai', 'study-graph', 42]);
    expect(scopedQueryKeys.aiQuestions({ folderId: 3 })).toEqual(['ai', 'questions', { folderId: 3 }]);
  });

  it('dispatches task_started and task_stopped to taskStore and notifies with monitor navigation', () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const taskStore = {
      attachTask: vi.fn(),
      applyExternalStop: vi.fn(),
    };
    const onNotify = vi.fn<(notice: AgentEffectNotification) => void>();
    const onNavigate = vi.fn<(path: string) => void>();

    const result = applyAgentEffects(
      [
        { type: 'task_started', taskId: 'agent-task-9', taskType: 'study' },
        { type: 'task_started', taskId: '../bad-id' }, // rejected
        { type: 'task_stopped', state: 'cancelled' },
      ],
      { queryClient: qc, taskStore, username: 'alice', onNotify, onNavigate },
    );

    expect(result.handled).toEqual(['task_started', 'task_stopped']);
    expect(taskStore.attachTask).toHaveBeenCalledExactlyOnceWith('agent-task-9', {
      username: 'alice',
      taskType: 'study',
      persist: true,
    });
    expect(taskStore.applyExternalStop).toHaveBeenCalledExactlyOnceWith({
      type: 'task_stopped',
      state: 'cancelled',
    });
    expect(onNotify).toHaveBeenCalledTimes(2);
    const startNotice = onNotify.mock.calls[0][0];
    expect(startNotice.type).toBe('success');
    expect(startNotice.action?.label).toBe('查看进度');
    startNotice.action?.onClick();
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('/monitor/agent-task-9');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates exact queryKeys for config_changed, bank_changed, and graph_changed with deduplication', () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();

    // config_changed
    applyAgentEffects([{ type: 'config_changed' }], { queryClient: qc });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      queryKeys.chaoxingConfig,
      queryKeys.aiConfig,
      queryKeys.aiServerStatus,
    ]);

    invalidateSpy.mockClear();

    // bank_changed + graph_changed -> aiStats deduplicated to single call
    const summary = applyAgentEffects(
      [{ type: 'bank_changed' }, { type: 'graph_changed' }],
      { queryClient: qc },
    );
    const calledKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(calledKeys).toEqual([
      queryKeys.aiQuestions,
      queryKeys.aiFolders,
      queryKeys.aiStats,
      queryKeys.aiPracticeQueue,
      queryKeys.aiStudyGraph,
      queryKeys.aiSubjects,
    ]);
    expect(calledKeys.filter((k) => k === queryKeys.aiStats)).toHaveLength(1);
    expect(summary.invalidatedKeys).toHaveLength(6);
  });

  it('safely ignores empty or non-array effects and tolerates omitted queryClient', () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    expect(applyAgentEffects(null, { queryClient: qc })).toEqual({ handled: [], invalidatedKeys: [] });
    expect(applyAgentEffects([], { queryClient: qc })).toEqual({ handled: [], invalidatedKeys: [] });
    expect(invalidateSpy).not.toHaveBeenCalled();

    const summary = applyAgentEffects([{ type: 'bank_changed' }]);
    expect(summary.handled).toEqual(['bank_changed']);
    expect(summary.invalidatedKeys).toEqual([
      queryKeys.aiQuestions,
      queryKeys.aiFolders,
      queryKeys.aiStats,
      queryKeys.aiPracticeQueue,
    ]);
  });
});
