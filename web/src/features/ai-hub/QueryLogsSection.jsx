import { useId, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { MessageSquare, RefreshCw, RotateCcw, Search, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { Badge, Button, ConfirmDialog, EmptyState, FilterChip } from '../../components/ui';
import { useUiStore } from '../../stores';
import { cn } from '../../lib/utils';
import { LogDetailSheet } from './LogDetailSheet';
import { SevenDayTrendCard } from './SevenDayTrendCard';

const LOG_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'ok', label: '成功' },
  { id: 'error', label: '失败' },
  { id: 'local', label: '本地命中' },
  { id: 'ai', label: 'AI 答题' },
];

function safeParseJson(raw) {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}

/**
 * 7-day Local vs AI Stacked Trend + MD3 Query Logs Table + ResponsiveSheet Inspector.
 */
export function QueryLogsSection({
  stats,
  logs = [],
  loadingLogs = false,
  onRefreshLogs,
  onRefillQuery,
}) {
  const queryClient = useQueryClient();
  const [logFilter, setLogFilter] = useState('all');
  const [logSearch, setLogSearch] = useState('');
  const [selectedLog, setSelectedLog] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const searchId = useId();
  const refillSeqRef = useRef(0);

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
      toast.error(err?.message || '清空日志失败');
    } finally {
      setClearing(false);
    }
  };

  const triggerRefill = (log) => {
    const reqObj = safeParseJson(log.requestBody);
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

  const triggerAskCopilot = (log) => {
    const reqObj = safeParseJson(log.requestBody);
    const resObj = safeParseJson(log.responseBody);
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
    <div id="ai-logs-section" className="space-y-5">
      <SevenDayTrendCard stats={stats} logs={logs} />

      <section className="space-y-3.5 rounded-[20px] bg-app-card-tonal p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h2 className="text-[15px] font-semibold text-on-surface">查题请求日志</h2>
            <Badge variant="neutral" size="sm" className="tnum">
              {filteredLogs.length} / {logs.length}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-44 sm:w-52">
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

            <Button type="button" variant="outlined" size="sm" onClick={onRefreshLogs} disabled={loadingLogs}>
              <RefreshCw className={cn('h-3.5 w-3.5', loadingLogs && 'animate-spin')} aria-hidden="true" />
              <span>刷新</span>
            </Button>

            <Button
              type="button"
              variant="text"
              size="sm"
              disabled={!logs.length}
              onClick={() => setConfirmClear(true)}
              className="text-error"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>清空</span>
            </Button>
          </div>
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
            description={logs.length === 0 ? '可在上方查题实验室运行一次测试。' : '尝试切换状态筛选或清空搜索词。'}
          />
        ) : (
          <div className="divide-y divide-outline-variant/45 overflow-hidden rounded-[16px] bg-app-canvas">
            {filteredLogs.slice(0, 40).map((log) => {
              const reqObj = safeParseJson(log.requestBody);
              const resObj = safeParseJson(log.responseBody);
              const titlePreview = reqObj.title || reqObj.question || log.path;
              const answerPreview = resObj.answer || resObj.error || '';
              const isOk = log.status < 400;

              return (
                <div
                  key={log.logId}
                  className="flex items-center gap-2 px-4 py-3 text-xs transition-colors hover:bg-surface-container-low"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedLog(log)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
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
                    </div>

                    <div className="hidden shrink-0 items-center gap-2 text-[11px] text-on-surface-variant sm:flex">
                      <Badge variant={log.localSearch ? 'success' : isOk ? 'neutral' : 'error'} size="sm">
                        {log.localSearch ? '本地命中' : (log.modelName || (isOk ? 'AI' : `错误 ${log.status}`))}
                      </Badge>
                      <span className="w-14 text-right tnum">{log.responseTime}ms</span>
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
    </div>
  );
}

export default QueryLogsSection;
