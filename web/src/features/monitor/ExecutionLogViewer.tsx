import { memo, useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, Bot, Copy, Download, ScrollText, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button, FilterChip, Input } from '../../components/ui';
import { filterLogs, formatLogsForCopy, logLevel, logTime } from '../../lib/logPresentation';
import { LOG_LIMIT } from '../../lib/taskPolling';
import { logRole } from '../../lib/uiText';
import { cn } from '../../lib/utils';
import {
  COPY_NOTICE,
  exportFilteredLogs,
  HighlightedText,
  LEVEL_BARS,
  LEVEL_COLORS,
  openErrorLogInCopilot,
  type DisplayLogEntry,
  type LogEntry,
} from './logViewerUtils';

export type LogLevelFilter = 'all' | 'warnings' | 'errors';

export interface ExecutionLogViewerProps {
  logs?: LogEntry[];
  truncated?: boolean;
  fillHeight?: boolean;
  className?: string;
}

export const ExecutionLogViewer = memo(function ExecutionLogViewer({
  logs = [],
  truncated = false,
  fillHeight = false,
  className,
}: ExecutionLogViewerProps) {
  const [level, setLevel] = useState<LogLevelFilter>('all');
  const [query, setQuery] = useState('');
  const [following, setFollowing] = useState(true);
  const [pausedAtSeq, setPausedAtSeq] = useState(0);
  const [copyStatus, setCopyStatus] = useState('');
  const [manualText, setManualText] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const isTouchingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const counts = useMemo(() => {
    let warnErr = 0;
    let err = 0;
    for (const item of logs) {
      const sev = logLevel(item.level);
      if (sev === 'error') { err += 1; warnErr += 1; }
      else if (sev === 'warning') { warnErr += 1; }
    }
    return { total: logs.length, warnErr, err };
  }, [logs]);

  const filtered = useMemo(() => filterLogs(logs, level, query) as LogEntry[], [logs, level, query]);

  const displayLogs = useMemo<DisplayLogEntry[]>(() => filtered.map((log) => {
    const normalized = logLevel(log.level);
    return {
      seq: log.seq,
      time: logTime(log.timestamp),
      level: normalized,
      color: LEVEL_COLORS[normalized] || 'text-log-fg',
      bar: LEVEL_BARS[normalized] || 'bg-log-muted/40',
      message: String(log.message ?? ''),
    };
  }), [filtered]);

  const virtualizer = useVirtualizer({
    count: displayLogs.length,
    getScrollElement: () => containerRef.current,
    estimateSize: () => 28,
    overscan: 12,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const useFallbackRender = displayLogs.length > 0 && virtualItems.length === 0;

  const lastSeq = displayLogs.at(-1)?.seq ?? 0;

  useEffect(() => {
    const container = containerRef.current;
    if (container && following && !isTouchingRef.current) {
      container.scrollTop = container.scrollHeight;
    }
  }, [lastSeq, displayLogs.length, following]);

  const unseenCount = useMemo(() => {
    if (following || displayLogs.length === 0) return 0;
    let count = 0;
    for (let i = displayLogs.length - 1; i >= 0; i -= 1) {
      if ((displayLogs[i].seq ?? 0) > pausedAtSeq) count += 1;
      else break;
    }
    return count;
  }, [following, displayLogs, pausedAtSeq]);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 24) {
      if (following) {
        setFollowing(false);
        setPausedAtSeq(lastSeq);
      }
    } else if (!following) {
      setFollowing(true);
      setPausedAtSeq(lastSeq);
    }
  }, [following, lastSeq]);

  const handleJumpLatest = useCallback(() => {
    setFollowing(true);
    setPausedAtSeq(lastSeq);
    if (containerRef.current) containerRef.current.scrollTop = containerRef.current.scrollHeight;
  }, [lastSeq]);

  const handleCopy = useCallback(async () => {
    if (copying || filtered.length === 0) return;
    const text = formatLogsForCopy(filtered);
    setCopying(true);
    setManualText(null);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('unavailable');
      await navigator.clipboard.writeText(text);
      if (mountedRef.current) setCopyStatus(`已复制当前结果。${COPY_NOTICE}`);
    } catch (error: unknown) {
      if (mountedRef.current) {
        const message = error instanceof Error ? error.message : '';
        setManualText(text);
        setCopyStatus(
          `${message === 'unavailable' ? '当前环境不支持剪贴板' : '剪贴板写入被拒绝或失败'}，请手动复制下方文本。${COPY_NOTICE}`,
        );
      }
    } finally {
      if (mountedRef.current) setCopying(false);
    }
  }, [copying, filtered]);

  const handleExport = useCallback(async () => {
    const result = await exportFilteredLogs(filtered);
    if (!mountedRef.current) return;
    if (result.ok) {
      if (result.via === 'android') {
        const pathLabel = result.displayPath ? `（${result.displayPath}）` : '';
        setCopyStatus(`已导出 .log 文件至下载目录${pathLabel}。${COPY_NOTICE}`);
        toast.success(result.displayPath ? `日志已保存至 ${result.displayPath}` : '日志已保存至下载目录');
      } else {
        setCopyStatus(`已导出 .log 文件。${COPY_NOTICE}`);
      }
      return;
    }
    if (result.via === 'android' || result.error) {
      const msg = result.error || '导出日志失败';
      setCopyStatus(`导出失败：${msg}`);
      if (result.via === 'android') toast.error(`导出日志失败：${msg}`);
    }
  }, [filtered]);

  const renderLogRow = (item: DisplayLogEntry, idx: number) => {
    if (item.level === 'error') {
      return (
        <div
          key={item.seq}
          className="group flex flex-col gap-1 px-3 py-1.5 font-mono text-xs leading-relaxed text-log-fg hover:bg-white/[0.04] sm:flex-row sm:items-start sm:gap-2.5 sm:py-1"
        >
          <div className="flex items-center justify-between gap-2 sm:contents">
            <div className="flex min-w-0 items-center gap-2 sm:contents">
              <span aria-hidden="true" className={cn('h-3 w-[3px] shrink-0 rounded-full sm:mt-1.5', item.bar)} />
              <span className="shrink-0 text-log-muted tnum">[{item.time}]</span>
              <span className="shrink-0 text-log-muted">[{item.level}]</span>
            </div>
            <button
              type="button"
              onClick={() => openErrorLogInCopilot(displayLogs, item, idx)}
              className="md-state-layer inline-flex shrink-0 items-center gap-1 rounded-full bg-error-container/90 px-2.5 py-0.5 font-sans text-[11px] font-medium text-on-error-container sm:order-last"
            >
              <Bot className="h-3 w-3" aria-hidden="true" />
              <span>问 AI 排查</span>
            </button>
          </div>
          <span className={cn('selectable-content min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] pl-3 sm:pl-0', item.color)}>
            <HighlightedText text={item.message} query={query} />
          </span>
        </div>
      );
    }
    return (
      <div
        key={item.seq}
        className="group flex items-start gap-2.5 px-3 py-1 font-mono text-xs leading-relaxed text-log-fg hover:bg-white/[0.04]"
      >
        <span aria-hidden="true" className={cn('mt-1.5 h-3 w-[3px] shrink-0 rounded-full', item.bar)} />
        <span className="shrink-0 text-log-muted tnum">[{item.time}]</span>
        <span className="shrink-0 text-log-muted">[{item.level}]</span>
        <span className={cn('selectable-content min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]', item.color)}>
          <HighlightedText text={item.message} query={query} />
        </span>
      </div>
    );
  };

  return (
    <section
      aria-label="日志工具"
      className={cn(
        'flex min-w-0 flex-col rounded-[16px] bg-app-card-tonal p-4 sm:p-5',
        fillHeight && 'h-full min-h-0 flex-1',
        className,
      )}
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-on-surface">
          <ScrollText className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>执行日志</span>
        </h2>
        <span className="text-xs text-on-surface-variant tnum" role="status">
          匹配 {filtered.length} / {logs.length} 条（缓冲上限 {LOG_LIMIT} 条）
        </span>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="日志级别筛选">
          <FilterChip selected={level === 'all'} onClick={() => setLevel('all')} className="tnum">全部 ({counts.total})</FilterChip>
          <FilterChip selected={level === 'warnings'} onClick={() => setLevel('warnings')} className="tnum">警告与错误 ({counts.warnErr})</FilterChip>
          <FilterChip selected={level === 'errors'} onClick={() => setLevel('errors')} className="tnum">仅错误 ({counts.err})</FilterChip>
        </div>

        <div className="relative min-w-[11rem] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
          <Input
            type="search"
            aria-label="搜索日志"
            placeholder="搜索日志关键词"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-9 rounded-full bg-surface-container-high pl-8 text-base [@media(pointer:fine)]:h-8 [@media(pointer:fine)]:text-xs"
          />
        </div>

        <div className="flex items-center gap-1.5">
          <Button type="button" variant="outlined" size="sm" onClick={() => void handleCopy()} disabled={filtered.length === 0 || copying}>
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            {copying ? '复制中' : '复制日志'}
          </Button>
          <Button type="button" variant="tonal" size="sm" onClick={() => void handleExport()} disabled={filtered.length === 0}>
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            导出 .log
          </Button>
        </div>
      </div>

      {truncated && (
        <p className="mb-2 text-xs text-on-surface-variant">较早的日志已省略，仅保留最近 {LOG_LIMIT} 条。</p>
      )}

      <div className={cn('relative overflow-hidden rounded-[16px] bg-log-bg', fillHeight && 'flex min-h-0 flex-1 flex-col')}>
        <div
          ref={containerRef}
          role={logRole}
          aria-label="执行日志"
          aria-live="off"
          tabIndex={0}
          onScroll={handleScroll}
          onTouchStart={() => { isTouchingRef.current = true; }}
          onTouchEnd={() => { isTouchingRef.current = false; }}
          onTouchCancel={() => { isTouchingRef.current = false; }}
          className={cn(
            'overflow-y-auto overscroll-contain py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            fillHeight ? 'min-h-[14rem] flex-1' : 'min-h-[10rem] max-h-[clamp(18rem,48vh,40rem)]',
          )}
        >
          {displayLogs.length === 0 ? (
            <p className="px-4 py-6 font-mono text-xs text-log-muted">
              {logs.length > 0 ? '没有匹配的日志，请调整级别或关键词。' : '等待日志输出…'}
            </p>
          ) : useFallbackRender ? (
            <div>{displayLogs.map((item, idx) => renderLogRow(item, idx))}</div>
          ) : (
            <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
              {virtualItems.map((vRow) => {
                const item = displayLogs[vRow.index];
                if (!item) return null;
                return (
                  <div
                    key={item.seq}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${vRow.start}px)` }}
                  >
                    {renderLogRow(item, vRow.index)}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {!following && displayLogs.length > 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <Button type="button" variant="tonal" size="sm" onClick={handleJumpLatest} className="pointer-events-auto shadow-md-2 tnum">
              <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
              {unseenCount > 0 ? `回到最新 (+${unseenCount} 条)` : '回到最新'}
            </Button>
          </div>
        )}
      </div>

      {copyStatus && <p role="status" className="mt-2.5 text-xs text-on-surface-variant">{copyStatus}</p>}

      {manualText !== null && (
        <div className="mt-2.5 space-y-2 rounded-[12px] bg-app-canvas p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-on-surface">手动复制脱敏日志</span>
            <Button type="button" size="sm" variant="text" onClick={() => setManualText(null)}>
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              关闭手动复制
            </Button>
          </div>
          <textarea
            aria-label="手动复制日志"
            readOnly
            value={manualText}
            rows={5}
            onFocus={(e) => e.target.select()}
            className="selectable-content w-full rounded-[10px] border border-outline-variant bg-surface-container-low p-2.5 font-mono text-xs text-on-surface focus:border-primary focus:outline-none"
          />
        </div>
      )}
    </section>
  );
});

export default ExecutionLogViewer;
