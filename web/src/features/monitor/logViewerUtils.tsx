import type { ReactNode } from 'react';
import { downloadTextFile, type DownloadFileResult } from '../../lib/downloadFile';
import { formatLogsForCopy, redactLogText, type LogRecordLike } from '../../lib/logPresentation';
import { useUiStore } from '../../stores';

export interface LogEntry extends LogRecordLike {
  seq: number;
  timestamp?: number | string | null;
  level?: string;
  message?: string | null;
}

export interface DisplayLogEntry {
  seq: number;
  time: string;
  level: string;
  color: string;
  bar: string;
  message: string;
}

export const LEVEL_COLORS: Record<string, string> = {
  error: 'text-log-error',
  warning: 'text-log-warning',
  success: 'text-log-success',
  info: 'text-log-info',
};

export const LEVEL_BARS: Record<string, string> = {
  error: 'bg-log-error',
  warning: 'bg-log-warning',
  success: 'bg-log-success',
  info: 'bg-log-info/50',
};

export const COPY_NOTICE = '已遮盖常见敏感字段，分享前仍需检查';

export function HighlightedText({ text, query }: { text: string; query: string }) {
  const source = String(text ?? '');
  const needle = query.trim();
  if (!needle) return <>{source}</>;

  const lowerSource = source.toLocaleLowerCase();
  const lowerNeedle = needle.toLocaleLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let matchIndex = lowerSource.indexOf(lowerNeedle, cursor);

  while (matchIndex !== -1) {
    if (matchIndex > cursor) parts.push(source.slice(cursor, matchIndex));
    const end = matchIndex + needle.length;
    parts.push(
      <mark key={`${matchIndex}-${end}`} className="rounded-[3px] bg-warning-container px-0.5 text-on-warning-container">
        {source.slice(matchIndex, end)}
      </mark>,
    );
    cursor = end;
    matchIndex = lowerSource.indexOf(lowerNeedle, cursor);
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return <>{parts}</>;
}

export async function exportFilteredLogs(filtered: LogEntry[]): Promise<DownloadFileResult> {
  if (!filtered.length) {
    return { ok: false, error: '当前没有可导出的日志', via: 'browser' };
  }
  const text = formatLogsForCopy(filtered);
  return downloadTextFile(
    text,
    `chaoxing-task-logs-${Date.now()}.log`,
    'text/plain;charset=utf-8',
    { target: 'downloads' },
  );
}

export function openErrorLogInCopilot(
  displayLogs: DisplayLogEntry[],
  logItem: DisplayLogEntry,
  idx: number,
): void {
  const start = Math.max(0, idx - 2);
  const end = Math.min(displayLogs.length, idx + 3);
  const snippetLines = displayLogs
    .slice(start, end)
    .map((entry) => `[${entry.time}] [${entry.level}] ${redactLogText(entry.message)}`)
    .join('\n');
  const redactedError = redactLogText(logItem.message);
  const shortTitle = redactedError.length > 26 ? `${redactedError.slice(0, 26)}…` : redactedError;

  useUiStore.getState().openCopilot({
    sourceChips: [
      {
        id: `log-error:${logItem.seq}`,
        type: 'log',
        label: `报错日志 · ${shortTitle}`,
        payload: {
          seq: logItem.seq,
          level: logItem.level,
          time: logItem.time,
          message: redactedError,
          context: snippetLines,
        },
      },
    ],
    prefillPrompt: `请帮我排查这条任务报错日志的原因，并给出处理建议：\n${snippetLines}`,
  });
}
