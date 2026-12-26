import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  BrainCircuit,
  ClipboardList,
  Database,
  SearchCheck,
  Settings,
} from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { queryKeys, scopedQueryKeys } from '../../app/queryClient';
import { SkeletonCard } from '../../components/ui';
import { cn } from '../../lib/utils';
import { QueryLogsSection } from './QueryLogsSection';
import { QueryTesterCard } from './QueryTesterCard';
import { QuickSetupCard } from './QuickSetupCard';

/**
 * `/ai/hub` — Online Query & Learning Overview Page (100% TanStack Query):
 * - Unconfigured state: 30-second QuickSetupCard
 * - Configured state: Today's Todo Assist Chips
 * - 4-column clean tonal KPI cards
 * - NotebookLM QueryTesterCard + QueryLogsSection (7-day stacked trend & log inspector sheet)
 */
export function AiHubPage() {
  const navigate = useNavigate();
  const [refillPayload, setRefillPayload] = useState(null);

  const configQuery = useQuery({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig(),
  });

  const statsQuery = useQuery({
    queryKey: queryKeys.aiStats,
    queryFn: () => aiApi.getStats(),
  });

  const logsQuery = useQuery({
    queryKey: scopedQueryKeys.aiLogs(80),
    queryFn: () => aiApi.listLogs(80),
  });

  const subjectsQuery = useQuery({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects(),
  });

  const config = configQuery.data?.config ?? null;
  const stats = statsQuery.data ?? null;
  const logs = useMemo(
    () => (Array.isArray(logsQuery.data?.items) ? logsQuery.data.items : []),
    [logsQuery.data],
  );
  const subjects = useMemo(
    () => (Array.isArray(subjectsQuery.data?.items) ? subjectsQuery.data.items : []),
    [subjectsQuery.data],
  );

  const configuredPlatformCount = useMemo(() => {
    const platforms = config?.platforms || [];
    return platforms.filter((p) => p.enabled !== false && Boolean(p.apiKey)).length;
  }, [config]);

  const dueNodeCount = useMemo(
    () => subjects.reduce((sum, s) => sum + (Number(s.dueCount ?? s.dueNodes) || 0), 0),
    [subjects],
  );

  const localHitRate = useMemo(() => {
    if (!logs.length) return 0;
    const okLogs = logs.filter((l) => l.status < 400);
    if (!okLogs.length) return 0;
    const localHits = okLogs.filter((l) => Boolean(l.localSearch)).length;
    return Math.round((localHits / okLogs.length) * 100);
  }, [logs]);

  const pendingCorrections = Number(stats?.pendingCorrections) || 0;

  const kpiCards = [
    {
      label: '本地题库',
      value: stats?.totalQuestions ?? 0,
      sub: `AI 沉淀 ${stats?.aiQuestions ?? 0} 题`,
      icon: Database,
      onClick: () => navigate('/bank'),
    },
    {
      label: '今日查题',
      value: stats?.todayRequests ?? 0,
      sub: logs.length > 0 ? `近期本地命中 ${localHitRate}%` : '点击查看下方日志',
      icon: SearchCheck,
      onClick: () => document.getElementById('ai-logs-section')?.scrollIntoView?.({ behavior: 'smooth' }),
    },
    {
      label: '待修正错题',
      value: pendingCorrections,
      sub: pendingCorrections > 0 ? '点击前往逐题核对' : '暂无待复核错题',
      icon: AlertTriangle,
      warning: pendingCorrections > 0,
      onClick: () => navigate('/bank'),
    },
    {
      label: '知识图谱',
      value: stats?.knowledgeNodeCount ?? 0,
      sub: `${stats?.subjectCount ?? 0} 个学科${dueNodeCount > 0 ? ` · ${dueNodeCount} 到期` : ''}`,
      icon: BrainCircuit,
      onClick: () => navigate('/graph'),
    },
  ];

  const todoChips = [
    dueNodeCount > 0 && {
      id: 'due-nodes',
      label: `${dueNodeCount} 个知识点到期需复习`,
      icon: BrainCircuit,
      tone: 'primary',
      onClick: () => navigate('/graph'),
    },
    pendingCorrections > 0 && {
      id: 'pending-corrections',
      label: `${pendingCorrections} 道错题待核对`,
      icon: AlertTriangle,
      tone: 'warning',
      onClick: () => navigate('/bank'),
    },
    {
      id: 'practice-weak',
      label: '去刷薄弱题',
      icon: ClipboardList,
      tone: 'neutral',
      onClick: () => navigate('/practice'),
    },
    {
      id: 'settings-models',
      label: '管理模型与 Key',
      icon: Settings,
      tone: 'neutral',
      onClick: () => navigate('/settings/models'),
    },
  ].filter(Boolean);

  const showQuickSetup = Boolean(config) && configuredPlatformCount === 0;

  return (
    <div className="mx-auto w-full max-w-[1280px] space-y-5 p-4 sm:p-6">
      <header className="space-y-1">
        <h1 className="text-[20px] font-semibold tracking-[-0.015em] text-on-surface">
          在线查题与概览
        </h1>
        <p className="text-[13px] text-on-surface-variant">
          查看题库与复习状态、测试多模型查题管线，并追溯近期查题日志
        </p>
      </header>

      {/* Top Contextual Area: QuickSetupCard or Today's Todo Chips */}
      {configQuery.isLoading ? (
        <SkeletonCard />
      ) : showQuickSetup ? (
        <QuickSetupCard
          config={config}
          onNavigateSettings={() => navigate('/settings/models')}
        />
      ) : (
        <div
          aria-label="今日学习待办"
          className="flex items-center gap-2 overflow-x-auto pb-1"
        >
          {todoChips.map((chip) => {
            const Icon = chip.icon;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={chip.onClick}
                className={cn(
                  'md-state-layer inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-3.5 text-xs font-medium transition-colors',
                  chip.tone === 'primary' && 'bg-primary-container text-on-primary-container',
                  chip.tone === 'warning' && 'bg-warning-container text-on-warning-container',
                  chip.tone === 'neutral' && 'bg-surface-container-high text-on-surface',
                )}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{chip.label}</span>
                <ArrowRight className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}

      {/* 4-Column Clean Tonal KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {kpiCards.map((card) => {
          const Icon = card.icon;
          return (
            <button
              key={card.label}
              type="button"
              onClick={card.onClick}
              className={cn(
                'md-state-layer flex flex-col justify-between rounded-[16px] p-4 text-left transition-colors',
                card.warning
                  ? 'bg-warning-container/70 text-on-warning-container'
                  : 'bg-app-card-tonal text-on-surface',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-on-surface-variant">{card.label}</span>
                <Icon
                  className={cn(
                    'h-4 w-4 shrink-0',
                    card.warning ? 'text-on-warning-container' : 'text-primary',
                  )}
                  aria-hidden="true"
                />
              </div>
              <p className="mt-2.5 text-[24px] font-semibold leading-none tracking-[-0.02em] tnum">
                {card.value}
              </p>
              <p className="mt-2 truncate text-[11px] text-on-surface-variant">{card.sub}</p>
            </button>
          );
        })}
      </div>

      {/* Main Content: Query Tester + Logs & 7-Day Trend */}
      <QueryTesterCard
        config={config}
        externalPrefill={refillPayload}
        onNavigate={navigate}
      />

      <QueryLogsSection
        stats={stats}
        logs={logs}
        loadingLogs={logsQuery.isFetching}
        onRefreshLogs={() => void logsQuery.refetch()}
        onRefillQuery={setRefillPayload}
      />
    </div>
  );
}

export default AiHubPage;
