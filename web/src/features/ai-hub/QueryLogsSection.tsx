import { useId, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BarChart3, ChevronDown, MessageSquare, RefreshCw, RotateCcw, Search, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  ConfirmDialog,
  EmptyState,
  FilterChip,
} from '../../components/ui';
import { useUiStore } from '../../stores';
import { cn } from '../../lib/utils';
import type { WorkspaceStats } from '../companion/CompanionWorkspacePage';
import { LogDetailSheet, type AiQueryLog } from './LogDetailSheet';
import type { QueryPrefill } from './QueryTesterCard';
import { SevenDayTrendCard, type AiHubStats } from './SevenDayTrendCard';

type LogFilterId = 'all' | 'ok' | 'error' | 'local' | 'ai';

const LOG_FILTERS: ReadonlyArray<{ id: LogFilterId; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'ok', label: '成功' },
  { id: 'error', label: '失败' },
  { id: 'local', label: '本地命中' },
  { id: 'ai', label: 'AI 答题' },
];

export interface QueryLogsSectionProps {
  stats: AiHubStats | null;
  workspaceStats?: WorkspaceStats | null;
  logs?: AiQueryLog[];
  loadingLogs?: boolean;
  onRefreshLogs?: () => void;
  onRefillQuery?: (prefill: QueryPrefill) => void;
}

interface ParsedRequestPayload {
  title?: string;
  question?: string;
  options?: string;
  type?: string;
}

interface ParsedResponsePayload {
  answer?: string;
  error?: string;
}

function safeParseJson<T extends object>(raw: string | undefined): Partial<T> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * Query Logs panel with collapsible 7-day stacked trend header summary
 * and ResponsiveSheet log inspector.
 */
export function QueryLogsSection({
  stats,
  workspaceStats = null,
  logs = [],
  loadingLogs = false,
  onRefreshLogs,
  onRefillQuery,
}: QueryLogsSectionProps) {
  const queryClient = useQueryClient();
  const [logFilter, setLogFilter] = useState<LogFilterId>('all');
  const [logSearch, setLogSearch] = useState('');
  const [selectedLog, setSelectedLog] = useState<AiQueryLog | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [trendOpen, setTrendOpen] = useState(false);

  const searchId = useId();
  const refillSeqRef = useRef(0);

  const todayRequests = Number(stats?.todayRequests ?? workspaceStats?.todayRequests) || 0;
  const localHitRate = useMemo(() => {
    const okLogs = logs.filter((l) => l.status < 400);
    if (!okLogs.length) return 0;
    const localHits = okLogs.filter((l) => Boolean(l.localSearch)).length;
    return Math.round((localHits / okLogs.length) * 100);
  }, [logs]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((log) => {
      if (logFilter === 'ok' && log.status >= 400) return false;
      if (logFilter === 'error' && log.status < 400) return false;
      if (logFilter === 'local' && !log.localSearch) return false;
      if (logFilter === 'ai' && (log.localSearch || log.status >= 400)) return false;
      if (q) {
        const hay = `${log.requestBody || ''} ${log.responseBody || ''} ${log.modelName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [logs, logFilter, logSearch]);

  const handleClearLogs = async () => {
    setClearing(true);
    try {
      await aiApi.clearLogs();
      setSelectedLog(null);
      setConfirmClear(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.aiLogs }),
        queryClient.invalidateQueries({ queryKey: queryKeys.aiStats }),
      ]);
      toast.success('查题请求日志已清空');
    } catch (err) {
      toast.error(getErrorMessage(err, '清空日志失败'));
    } finally {
      setClearing(false);
    }
  };

  const triggerRefill = (log: AiQueryLog) => {
    const reqObj = safeParseJson<ParsedRequestPayload>(log.requestBody);
    const title = reqObj.title || reqObj.question || '';
    if (!title) {
      toast('该日志中未解析出可重测的题干');
      return;
    }
    refillSeqRef.current += 1;
    onRefillQuery?.({
      title: String(title),
      options: String(reqObj.options || ''),
      type: reqObj.type || 'single',
      _ts: refillSeqRef.current,
    });
    setSelectedLog(null);
    document.getElementById('ai-test-query')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    toast('已回填题目至查题实验室');
  };

  const triggerAskCopilot = (log: AiQueryLog) => {
    const reqObj = safeParseJson<ParsedRequestPayload>(log.requestBody);
    const resObj = safeParseJson<ParsedResponsePayload>(log.responseBody);
    const title = reqObj.title || reqObj.question || log.path || '查题日志';
    const answer = resObj.answer || resObj.error || '';
    const promptLines = [
      '请帮我分析这条查题记录并核验答案：',
      `题干：${title}`,
      reqObj.options ? `选项：\n${reqObj.options}` : '',
      answer ? `记录返回：${answer}` : '',
    ].filter(Boolean);

    setSelectedLog(null);
    useUiStore.getState().openCopilot({
      sourceChips: [
        {
          id: `query-log:${log.logId}`,
          type: 'log',
          label: `查题日志 #${log.logId}`,
          payload: { logId: log.logId, title, answer, status: log.status },
        },
      ],
      prefillPrompt: promptLines.join('\n'),
    });
  };

  return (
    <>
      <section
        id="ai-logs-section"
        data-testid="query-logs-section"
        className="space-y-3 rounded-[16px] bg-app-card-tonal p-4 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-[15px] font-semibold text-on-surface">查题请求日志</h2>
            <Badge variant="neutral" size="sm" className="tnum">
              {filteredLogs.length} / {logs.length}
            </Badge>
          </div>

          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outlined" size="sm" onClick={onRefreshLogs} disabled={loadingLogs} className="h-8 px-2.5 text-xs">
              <RefreshCw className={cn('h-3.5 w-3.5', loadingLogs && 'animate-spin')} aria-hidden="true" />
              <span>刷新</span>
            </Button>

            <Button
              type="button"
              variant="text"
              size="sm"
              disabled={!logs.length}
              onClick={() => setConfirmClear(true)}
              className="h-8 px-2 text-xs text-error"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>清空</span>
            </Button>
          </div>
        </div>

        <Collapsible open={trendOpen} onOpenChange={setTrendOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              data-testid="trend-collapsible-trigger"
              className="md-state-layer flex w-full items-center justify-between gap-2 rounded-[12px] bg-app-canvas px-3 py-2 text-xs text-on-surface transition-colors"
            >
              <span className="flex min-w-0 items-center gap-2">
                <BarChart3 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate font-medium tnum">
                  今日 {todayRequests} 次 · 本地命中 {localHitRate}%
                </span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-on-surface-variant">
                <span>{trendOpen ? '收起趋势' : '7 天趋势'}</span>
                <ChevronDown
                  className={cn('h-3.5 w-3.5 transition-transform duration-150', trendOpen && 'rotate-180')}
                  aria-hidden="true"
                />
              </span>
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-2">
            <SevenDayTrendCard stats={stats} logs={logs} embedded />
          </CollapsibleContent>
        </Collapsible>

        <div className="relative">
          <label htmlFor={searchId} className="sr-only">搜索查题日志</label>
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
          <input
            id={searchId}
            type="search"
            value={logSearch}
            onChange={(e) => setLogSearch(e.target.value)}
            placeholder="筛选题干、答案或模型..."
            className="h-9 w-full rounded-full bg-app-canvas pl-9 pr-3 text-base text-on-surface placeholder:text-on-surface-variant/70 focus:outline-none focus:ring-2 focus:ring-primary/30 sm:text-xs"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="日志状态筛选">
          {LOG_FILTERS.map((f) => (
            <FilterChip key={f.id} selected={logFilter === f.id} onClick={() => setLogFilter(f.id)}>
              {f.label}
            </FilterChip>
          ))}
        </div>

        {filteredLogs.length === 0 ? (
          <EmptyState
            compact
            icon={Search}
            title={logs.length === 0 ? '暂无查题记录' : '没有符合当前筛选条件的日志'}
            description={logs.length === 0 ? '可在左侧查题实验室运行一次测试。' : '尝试切换状态筛选或清空搜索词。'}
          />
        ) : (
          <div className="divide-y divide-outline-variant/45 overflow-hidden rounded-[12px] bg-app-canvas">
            {filteredLogs.slice(0, 40).map((log) => {
              const reqObj = safeParseJson<ParsedRequestPayload>(log.requestBody);
              const resObj = safeParseJson<ParsedResponsePayload>(log.responseBody);
              const titlePreview = reqObj.title || reqObj.question || log.path;
              const answerPreview = resObj.answer || resObj.error || '';
              const isOk = log.status < 400;

              return (
                <div
                  key={log.logId}
                  className="flex items-center gap-2 px-3.5 py-2.5 text-xs transition-colors hover:bg-surface-container-low"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedLog(log)}
                    className="min-w-0 flex-1 space-y-1 text-left"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn('h-2 w-2 shrink-0 rounded-full', isOk ? 'bg-tertiary' : 'bg-error')}
                      />
                      <span className="truncate text-[13px] font-medium text-on-surface">{titlePreview}</span>
                    </div>
                    {answerPreview && (
                      <p className="truncate pl-4 text-xs text-on-surface-variant">{answerPreview}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 pl-4 text-[11px] text-on-surface-variant">
                      <Badge variant={log.localSearch ? 'success' : isOk ? 'neutral' : 'error'} size="sm">
                        {log.localSearch ? '本地命中' : (log.modelName || (isOk ? 'AI' : `错误 ${log.status}`))}
                      </Badge>
                      <span className="tnum">{log.responseTime}ms</span>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      type="button"
                      variant="text"
                      size="icon-sm"
                      aria-label={`回填重测日志 ${log.logId}`}
                      title="回填重测"
                      onClick={() => triggerRefill(log)}
                      className="text-on-surface-variant hover:text-on-surface"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="text"
                      size="icon-sm"
                      aria-label={`追问助手日志 ${log.logId}`}
                      title="追问助手"
                      onClick={() => triggerAskCopilot(log)}
                      className="text-primary"
                    >
                      <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <LogDetailSheet
        log={selectedLog}
        onClose={() => setSelectedLog(null)}
        onRefill={triggerRefill}
        onAskCopilot={triggerAskCopilot}
      />

      <ConfirmDialog
        open={confirmClear}
        title="清空查题日志"
        message="确定清空全部历史查题请求日志吗？此操作不会删除本地题库数据。"
        confirmLabel="清空日志"
        variant="danger"
        loading={clearing}
        onConfirm={() => void handleClearLogs()}
        onCancel={() => setConfirmClear(false)}
      />
    </>
  );
}

export default QueryLogsSection;
