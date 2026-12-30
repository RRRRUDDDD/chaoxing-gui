import { describe, expect, it } from 'vitest';
import { appendLogPage, chapterState, isTerminalStatus, LOG_LIMIT, resultLabels, type TaskLogEntry } from './taskPolling';

describe('taskPolling helpers', () => {
  it('bounds logs, deduplicates sequence numbers and never moves the cursor backward', () => {
    const data: TaskLogEntry[] = Array.from({ length: 510 }, (_, index) => ({ seq: index + 1, message: String(index) }));
    const first = appendLogPage({ logs: [], cursor: 0, truncated: false }, { data, next_cursor: 510 });
    expect(first.logs).toHaveLength(LOG_LIMIT);
    expect(first.logs[0].seq).toBe(11);
    expect(first.truncated).toBe(true);
    const next = appendLogPage(first, { data: [{ seq: 510 }, { seq: 512 }, { seq: 511 }, { seq: 512 }], next_cursor: 1 });
    expect(next.logs.slice(-3).map((log) => log.seq)).toEqual([510, 511, 512]);
    expect(next.cursor).toBe(512);
    expect(next.logs).toHaveLength(LOG_LIMIT);
    expect(appendLogPage(next, { data: [], next_cursor: 520, truncated: true }).cursor).toBe(520);
  });

  it('classifies terminal statuses, normalizes chapter states, and exposes Chinese labels', () => {
    expect(isTerminalStatus('completed')).toBe(true);
    expect(isTerminalStatus('error')).toBe(true);
    expect(isTerminalStatus('partial')).toBe(true);
    expect(isTerminalStatus('cancelled')).toBe(true);
    expect(isTerminalStatus('running')).toBe(false);
    expect(chapterState({ status: 'failed' })).toBe('error');
    expect(chapterState({ has_finished: true })).toBe('completed');
    expect(chapterState({ has_finished: false })).toBe('pending');
    expect(resultLabels.cancelled).toBe('已停止');
  });
});
