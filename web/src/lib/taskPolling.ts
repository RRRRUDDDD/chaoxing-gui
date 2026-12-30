export const LOG_LIMIT = 500;

export type TerminalTaskStatus = 'completed' | 'error' | 'partial' | 'cancelled';

export type TaskStatus =
  | 'pending'
  | 'checking'
  | 'running'
  | 'interrupted'
  | 'missing'
  | 'skipped'
  | 'empty'
  | TerminalTaskStatus
  | (string & {});

export interface TaskLogEntry {
  seq: number;
  timestamp?: number | string;
  level?: string;
  message?: string;
  [key: string]: unknown;
}

export interface LogBufferState<TLog extends TaskLogEntry = TaskLogEntry> {
  logs: TLog[];
  cursor: number;
  truncated: boolean;
}

export interface LogPageResponse<TLog extends TaskLogEntry = TaskLogEntry> {
  data?: TLog[] | null;
  next_cursor?: number;
  truncated?: boolean;
}

export interface ChapterLike {
  status?: string;
  has_finished?: boolean;
}

const TERMINAL_STATUSES: readonly string[] = ['completed', 'error', 'partial', 'cancelled'];

export const isTerminalStatus = (status: string | null | undefined): status is TerminalTaskStatus => (
  typeof status === 'string' && TERMINAL_STATUSES.includes(status)
);

export function appendLogPage<TLog extends TaskLogEntry = TaskLogEntry>(
  previous: LogBufferState<TLog>,
  page: LogPageResponse<TLog>,
  limit = LOG_LIMIT,
): LogBufferState<TLog> {
  const incoming = new Map<number, TLog>();
  for (const log of Array.isArray(page.data) ? page.data : []) {
    if (Number.isSafeInteger(log?.seq) && log.seq > previous.cursor) incoming.set(log.seq, log);
  }
  const fresh = [...incoming.values()].sort((a, b) => a.seq - b.seq);
  const logs = fresh.length ? [...previous.logs, ...fresh] : previous.logs;
  const nextCursor = typeof page.next_cursor === 'number' && Number.isSafeInteger(page.next_cursor)
    ? page.next_cursor
    : 0;
  return {
    logs: logs.length > limit ? logs.slice(-limit) : logs,
    cursor: Math.max(previous.cursor, nextCursor, fresh.at(-1)?.seq || 0),
    truncated: previous.truncated || page.truncated === true || logs.length > limit,
  };
}

export function chapterState(chapter: ChapterLike): string {
  if (chapter.status === 'failed') return 'error';
  return chapter.status || (chapter.has_finished ? 'completed' : 'pending');
}

export const resultLabels: Record<string, string> = {
  pending: '等待中',
  running: '进行中',
  completed: '已完成',
  error: '失败',
  partial: '部分完成',
  skipped: '已跳过',
  empty: '无任务',
  cancelled: '已停止',
};
