import { useMemo, useState } from 'react';
import { cn } from '../../lib/utils';
import type { AiQueryLog } from './LogDetailSheet';

export interface AiDailyCount {
  day: string;
  count: number;
}

export interface AiHubStats {
  totalQuestions?: number;
  aiQuestions?: number;
  pendingCorrections?: number;
  subjectCount?: number;
  knowledgeNodeCount?: number;
  todayRequests?: number;
  dailyCounts?: AiDailyCount[];
}

export interface SevenDayTrendCardProps {
  stats: AiHubStats | null;
  logs?: AiQueryLog[];
  embedded?: boolean;
}

interface StackedTrendDay {
  day: string;
  total: number;
  localCount: number;
  aiCount: number;
}

/**
 * Clean 7-day stacked bar chart showing Local Hit vs AI Answer distribution.
 * Supports `embedded` mode when rendered inside QueryLogsSection's collapsible header.
 */
export function SevenDayTrendCard({ stats, logs = [], embedded = false }: SevenDayTrendCardProps) {
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const dailyCounts = stats?.dailyCounts;
  const stackedTrend = useMemo<StackedTrendDay[]>(() => {
    const daily = Array.isArray(dailyCounts) ? dailyCounts : [];
    const localByDay = new Map<string, number>();
    for (const log of logs) {
      const day = String(log.timestamp || '').slice(0, 10);
      if (!day || !log.localSearch) continue;
      localByDay.set(day, (localByDay.get(day) || 0) + 1);
    }
    return daily.map((item) => {
      const total = Number(item.count) || 0;
      const localCount = Math.min(total, localByDay.get(item.day) || 0);
      return {
        day: item.day,
        total,
        localCount,
        aiCount: Math.max(0, total - localCount),
      };
    });
  }, [dailyCounts, logs]);

  const maxDaily = Math.max(1, ...stackedTrend.map((d) => d.total));

  const legend = (
    <div className="flex items-center gap-3 text-[11px] text-on-surface-variant">
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[3px] bg-primary" />
        <span>本地命中</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[3px] bg-secondary-container" />
        <span>AI 解答</span>
      </span>
    </div>
  );

  const selectedItem = stackedTrend.find((d) => d.day === selectedDay) || null;

  const chartBars = (
    <div className="space-y-2">
      <div className={cn('grid grid-cols-7 items-end gap-2 pt-2', embedded ? 'h-24' : 'h-28 gap-2.5')}>
        {stackedTrend.map((item) => {
          const totalPct = item.total > 0 ? Math.max(14, Math.round((item.total / maxDaily) * 100)) : 6;
          const localShare = item.total > 0 ? Math.round((item.localCount / item.total) * 100) : 0;
          const aiShare = item.total > 0 ? 100 - localShare : 0;
          const isSelected = selectedDay === item.day;
          return (
            <button
              key={item.day}
              type="button"
              onClick={() => setSelectedDay((prev) => (prev === item.day ? null : item.day))}
              aria-pressed={isSelected}
              className={cn(
                'flex h-full flex-col items-center justify-end gap-1 rounded-[8px] px-0.5 transition-colors',
                isSelected && 'bg-secondary-container/45',
              )}
              title={`${item.day}：共 ${item.total} 次（本地 ${item.localCount} / AI ${item.aiCount}）`}
            >
              <span className="text-[10px] font-medium text-on-surface-variant tnum">
                {item.total > 0 ? item.total : ''}
              </span>
              <div className={cn('flex w-full max-w-[28px] items-end justify-center', embedded ? 'h-12' : 'h-16 max-w-[32px]')}>
                <div
                  className={cn(
                    'flex w-full flex-col-reverse overflow-hidden rounded-t-[6px]',
                    item.total === 0 && 'bg-surface-container-highest',
                  )}
                  style={{ height: `${totalPct}%` }}
                >
                  {item.localCount > 0 && (
                    <div className="w-full bg-primary" style={{ height: `${localShare}%` }} />
                  )}
                  {item.aiCount > 0 && (
                    <div className="w-full bg-secondary-container" style={{ height: `${aiShare}%` }} />
                  )}
                </div>
              </div>
              <span className="text-[10px] text-on-surface-variant tnum">{item.day.slice(5)}</span>
            </button>
          );
        })}
      </div>
      {selectedItem && (
        <p role="status" className="rounded-[10px] bg-surface-container px-2.5 py-1.5 text-center text-[11px] text-on-surface-variant tnum">
          {selectedItem.day}：共 {selectedItem.total} 次（本地命中 {selectedItem.localCount} / AI 解答 {selectedItem.aiCount}）
        </p>
      )}
    </div>
  );

  if (embedded) {
    return (
      <div data-testid="seven-day-trend-chart" className="rounded-[12px] bg-app-canvas p-3">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-on-surface">近 7 天查题分布</span>
          {legend}
        </div>
        {chartBars}
      </div>
    );
  }

  return (
    <section data-testid="seven-day-trend-chart" className="rounded-[16px] bg-app-card-tonal p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[15px] font-semibold text-on-surface">近 7 天查题趋势</h2>
          <p className="mt-0.5 text-xs text-on-surface-variant">本地命中与 AI 解答分布</p>
        </div>
        {legend}
      </div>
      {chartBars}
    </section>
  );
}

export default SevenDayTrendCard;
