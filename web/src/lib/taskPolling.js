export const LOG_LIMIT = 500;
export const isTerminalStatus = (status) => ['completed', 'error', 'partial', 'cancelled'].includes(status);

export function appendLogPage(previous, page, limit = LOG_LIMIT) {
  const incoming = new Map();
  for (const log of Array.isArray(page.data) ? page.data : []) {
    if (Number.isSafeInteger(log?.seq) && log.seq > previous.cursor) incoming.set(log.seq, log);
  }
  const fresh = [...incoming.values()].sort((a, b) => a.seq - b.seq);
  const logs = fresh.length ? [...previous.logs, ...fresh] : previous.logs;
  return {
    logs: logs.length > limit ? logs.slice(-limit) : logs,
    cursor: Math.max(previous.cursor, Number.isSafeInteger(page.next_cursor) ? page.next_cursor : 0, fresh.at(-1)?.seq || 0),
    truncated: previous.truncated || page.truncated === true || logs.length > limit,
  };
}

export function chapterState(chapter) {
  if (chapter.status === 'failed') return 'error';
  return chapter.status || (chapter.has_finished ? 'completed' : 'pending');
}

export const resultLabels = {
  pending: '等待中', running: '进行中', completed: '已完成',
  error: '失败', partial: '部分完成', skipped: '已跳过', empty: '无任务',
  cancelled: '已停止',
};
