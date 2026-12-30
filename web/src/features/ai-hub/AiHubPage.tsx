import { useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  BrainCircuit,
  ClipboardList,
  Database,
  SearchCheck,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { queryKeys, scopedQueryKeys } from '../../app/queryClient';
import { SkeletonCard } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { WorkspaceStats } from '../companion/CompanionWorkspacePage';
import type { AiConfig } from '../settings/settingsHelpers';
import type { AiQueryLog } from './LogDetailSheet';
import { QueryLogsSection } from './QueryLogsSection';
import { QueryTesterCard, type QueryPrefill } from './QueryTesterCard';
import { QuickSetupCard } from './QuickSetupCard';
import type { AiHubStats } from './SevenDayTrendCard';

export interface AiHubPageProps {
  embedded?: boolean;
  workspaceStats?: WorkspaceStats | null;
  onSwitchTab?: (tab: string, state?: unknown) => void;
}

interface AiHubRouteState {
  prefill?: {
    title?: string;
    options?: string;
    type?: string;
  };
}

interface AiConfigQueryResponse {
  config?: AiConfig | null;
}

interface AiLogsQueryResponse {
  items?: AiQueryLog[];
}

interface AiSubjectSummary {
  id?: number | string;
  name?: string;
  dueCount?: number;
  dueNodes?: number;
}

interface AiSubjectsQueryResponse {
  items?: AiSubjectSummary[];
}

interface TodoChipItem {
  id: string;
  label: string;
  icon: LucideIcon;
  tone: 'primary' | 'warning' | 'neutral';
  onClick: () => void;
}

/**
 * `/companion/query` (legacy `/ai/hub`) — Online Query & Logs Workspace:
 * - Embedded mode (`embedded = true`): compact workspace without hero h1 / KPI cards / todo chips
 * - Standalone mode (`embedded = false`): retains full overview header, todo chips & KPI cards
 * - Desktop `>=1280px`: 7:5 side-by-side split (`QueryTesterCard` + `QueryLogsSection`)
 * - Supports `location.state.prefill` and `onSwitchTab(tab, state)` closed-loop navigation
 */
export function AiHubPage({
  embedded = false,
  workspaceStats = null,
  onSwitchTab,
}: AiHubPageProps = {}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [manualRefill, setManualRefill] = useState<QueryPrefill | null>(null);
  const [prevLocationKey, setPrevLocationKey] = useState(location.key);

  if (location.key !== prevLocationKey) {
    setPrevLocationKey(location.key);
    if (manualRefill !== null) setManualRefill(null);
  }

  const routePrefill = useMemo<QueryPrefill | null>(() => {
    const state = location.state as AiHubRouteState | null;
    const prefill = state?.prefill;
    if (!prefill || typeof prefill !== 'object') return null;
    const title = String(prefill.title || '').trim();
    const options = String(prefill.options || '');
    if (!title && !options.trim()) return null;
    return {
      title: String(prefill.title || ''),
      options,
      type: prefill.type || 'single',
      _ts: `route:${location.key || 'init'}:${title}:${options}:${prefill.type || ''}`,
    };
  }, [location.key, location.state]);

  const activePrefill = manualRefill || routePrefill;

  const configQuery = useQuery<AiConfigQueryResponse>({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig() as Promise<AiConfigQueryResponse>,
  });

  const statsQuery = useQuery<AiHubStats>({
    queryKey: queryKeys.aiStats,
    queryFn: () => aiApi.getStats() as Promise<AiHubStats>,
  });

  const logsQuery = useQuery<AiLogsQueryResponse>({
    queryKey: scopedQueryKeys.aiLogs(80),
    queryFn: () => aiApi.listLogs(80) as Promise<AiLogsQueryResponse>,
  });

  const subjectsQuery = useQuery<AiSubjectsQueryResponse>({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects() as Promise<AiSubjectsQueryResponse>,
    enabled: !embedded && !workspaceStats,
  });

  const config = configQuery.data?.config ?? null;
  const stats = statsQuery.data ?? null;
  const logs = useMemo<AiQueryLog[]>(
    () => (Array.isArray(logsQuery.data?.items) ? logsQuery.data.items : []),
    [logsQuery.data],
  );
  const subjects = useMemo<AiSubjectSummary[]>(
    () => (Array.isArray(subjectsQuery.data?.items) ? subjectsQuery.data.items : []),
    [subjectsQuery.data],
  );

  const configuredPlatformCount = useMemo(() => {
    if (config) {
      const platforms = config.platforms || [];
      return platforms.filter((p) => p.enabled !== false && Boolean(p.apiKey)).length;
    }
    return Number(workspaceStats?.configuredPlatformCount) || 0;
  }, [config, workspaceStats]);

  const dueNodeCount = useMemo(() => {
    if (workspaceStats && typeof workspaceStats.dueNodeCount === 'number') {
      return workspaceStats.dueNodeCount;
    }
    return subjects.reduce((sum, s) => sum + (Number(s.dueCount ?? s.dueNodes) || 0), 0);
  }, [subjects, workspaceStats]);

  const localHitRate = useMemo(() => {
    if (!logs.length) return 0;
    const okLogs = logs.filter((l) => l.status < 400);
    if (!okLogs.length) return 0;
    const localHits = okLogs.filter((l) => Boolean(l.localSearch)).length;
    return Math.round((localHits / okLogs.length) * 100);
  }, [logs]);

  const pendingCorrections = Number(stats?.pendingCorrections ?? workspaceStats?.pendingCorrections) || 0;
  const totalQuestions = Number(stats?.totalQuestions ?? workspaceStats?.totalQuestions) || 0;
  const aiQuestions = Number(stats?.aiQuestions ?? workspaceStats?.aiQuestions) || 0;
  const todayRequests = Number(stats?.todayRequests ?? workspaceStats?.todayRequests) || 0;
  const knowledgeNodeCount = Number(stats?.knowledgeNodeCount ?? workspaceStats?.knowledgeNodeCount) || 0;
  const subjectCount = Number(stats?.subjectCount ?? workspaceStats?.subjectCount) || 0;

  const switchCompanionTab = (tab: string, state?: unknown) => {
    if (typeof onSwitchTab === 'function') {
      onSwitchTab(tab, state);
    } else {
      navigate(`/companion/${tab}`, state ? { state } : undefined);
    }
  };

  const kpiCards = [
    {
      label: '本地题库',
      value: totalQuestions,
      sub: `AI 沉淀 ${aiQuestions} 题`,
      icon: Database,
      warning: false,
      onClick: () => switchCompanionTab('bank'),
    },
    {
      label: '今日查题',
      value: todayRequests,
      sub: logs.length > 0 ? `近期本地命中 ${localHitRate}%` : '点击查看下方日志',
      icon: SearchCheck,
      warning: false,
      onClick: () => document.getElementById('ai-logs-section')?.scrollIntoView?.({ behavior: 'smooth' }),
    },
    {
      label: '待修正错题',
      value: pendingCorrections,
      sub: pendingCorrections > 0 ? '点击前往逐题核对' : '暂无待复核错题',
      icon: AlertTriangle,
      warning: pendingCorrections > 0,
      onClick: () => switchCompanionTab('bank', pendingCorrections > 0 ? { openTriage: true } : undefined),
    },
    {
      label: '知识图谱',
      value: knowledgeNodeCount,
      sub: `${subjectCount} 个学科${dueNodeCount > 0 ? ` · ${dueNodeCount} 到期` : ''}`,
      icon: BrainCircuit,
      warning: false,
      onClick: () => switchCompanionTab('graph', dueNodeCount > 0 ? { focusDue: true } : undefined),
    },
  ];

  const todoChips: TodoChipItem[] = [
    ...(dueNodeCount > 0
      ? [{
          id: 'due-nodes',
          label: `${dueNodeCount} 个知识点到期需复习`,
          icon: BrainCircuit,
          tone: 'primary' as const,
          onClick: () => switchCompanionTab('graph', { focusDue: true }),
        }]
      : []),
    ...(pendingCorrections > 0
      ? [{
          id: 'pending-corrections',
          label: `${pendingCorrections} 道错题待核对`,
          icon: AlertTriangle,
          tone: 'warning' as const,
          onClick: () => switchCompanionTab('bank', { openTriage: true }),
        }]
      : []),
    {
      id: 'practice-weak',
      label: '去刷薄弱题',
      icon: ClipboardList,
      tone: 'neutral',
      onClick: () => switchCompanionTab('practice', { mode: 'wrong' }),
    },
    {
      id: 'settings-models',
      label: '管理模型与 Key',
      icon: Settings,
      tone: 'neutral',
      onClick: () => navigate('/settings/models'),
    },
  ];

  const showQuickSetup = Boolean(config) && configuredPlatformCount === 0;

  const mainGrid = (
    <div
      data-testid="ai-hub-main-grid"
      className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12"
    >
      <div className="min-w-0 xl:col-span-7">
        <QueryTesterCard
          config={config}
          externalPrefill={activePrefill}
          onNavigate={navigate}
          onSwitchTab={switchCompanionTab}
        />
      </div>
      <div className="min-w-0 xl:col-span-5">
        <QueryLogsSection
          stats={stats}
          workspaceStats={workspaceStats}
          logs={logs}
          loadingLogs={logsQuery.isFetching}
          onRefreshLogs={() => void logsQuery.refetch()}
          onRefillQuery={setManualRefill}
        />
      </div>
    </div>
  );

  if (embedded) {
    return (
      <div
        data-testid="ai-hub-page"
        data-embedded="true"
        className="w-full space-y-4 p-4 sm:p-5"
      >
        {configQuery.isLoading ? (
          <SkeletonCard />
        ) : showQuickSetup ? (
          <QuickSetupCard
            compact
            config={config}
            onNavigateSettings={() => navigate('/settings/models')}
          />
        ) : null}

        {mainGrid}
      </div>
    );
  }

  return (
    <div
      data-testid="ai-hub-page"
      data-embedded="false"
      className="mx-auto w-full max-w-[1280px] space-y-5 p-4 sm:p-6"
    >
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

      {mainGrid}
    </div>
  );
}

export default AiHubPage;
