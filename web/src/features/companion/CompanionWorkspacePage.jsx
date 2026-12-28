import { Suspense, lazy, useCallback, useMemo } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BrainCircuit, Settings } from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { Skeleton, SkeletonCard } from '../../components/ui/Skeleton';
import { COMPANION_SUB_ROUTES } from '../../shell/navConfig';
import { cn } from '../../lib/utils';

const LazyAiHubPage = lazy(() =>
  import('@/features/ai-hub/AiHubPage').then((m) => ({ default: m.AiHubPage || m.default })),
);
const LazyQuestionBankPage = lazy(() =>
  import('@/features/question-bank/QuestionBankPage').then((m) => ({ default: m.QuestionBankPage || m.default })),
);
const LazyPracticePage = lazy(() =>
  import('@/features/practice/PracticePage').then((m) => ({ default: m.PracticePage || m.default })),
);
const LazyStudyGraphPage = lazy(() =>
  import('@/features/study-graph/StudyGraphPage').then((m) => ({ default: m.StudyGraphPage || m.default })),
);
const LazyAgentChatPage = lazy(() =>
  import('@/features/tutor/AgentChatPage').then((m) => ({ default: m.AgentChatPage || m.default })),
);

const DEFAULT_TAB_COMPONENTS = Object.freeze({
  query: LazyAiHubPage,
  bank: LazyQuestionBankPage,
  practice: LazyPracticePage,
  graph: LazyStudyGraphPage,
  chat: LazyAgentChatPage,
});

const VALID_TABS = new Set(COMPANION_SUB_ROUTES.map((item) => item.tab));
const FULL_HEIGHT_TABS = new Set(['graph', 'chat']);

function formatTabBadge(count) {
  if (!Number.isFinite(count) || count <= 0) return '';
  return count > 99 ? '99+' : String(Math.floor(count));
}

function WorkspaceSubFallback() {
  return (
    <div role="status" aria-label="正在加载伴学子视图" className="space-y-4 p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="h-7 w-40" rounded="md" />
        <Skeleton className="h-8 w-24" rounded="full" />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </div>
  );
}

/**
 * Unified Companion Workspace (`/companion/:tab`):
 * - Single-canvas zero-nesting container inside `AppShell <main>`
 * - Compact sticky 52px bar: 5 learning-loop pill tabs on the left + lightweight status pills on the right
 * - Aggregates `aiConfig` / `aiStats` / `aiSubjects` via canonical TanStack Query keys and passes
 *   `{ embedded: true, workspaceStats, onSwitchTab }` to each lazy sub-view.
 */
export function CompanionWorkspacePage({ tabComponents } = {}) {
  const { tab } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const isValidTab = Boolean(tab && VALID_TABS.has(tab));
  const activeTab = isValidTab ? tab : 'query';

  const configQuery = useQuery({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig(),
  });

  const statsQuery = useQuery({
    queryKey: queryKeys.aiStats,
    queryFn: () => aiApi.getStats(),
  });

  const subjectsQuery = useQuery({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects(),
  });

  const config = configQuery.data?.config ?? null;
  const stats = statsQuery.data ?? null;
  const subjects = useMemo(
    () => (Array.isArray(subjectsQuery.data?.items) ? subjectsQuery.data.items : []),
    [subjectsQuery.data],
  );

  const configuredPlatformCount = useMemo(() => {
    const platforms = config?.platforms || [];
    return platforms.filter(
      (p) => p.enabled !== false && (Boolean(String(p.apiKey || '').trim()) || (p.id === 'ollama' && p.enabled === true)),
    ).length;
  }, [config]);

  const dueNodeCount = useMemo(
    () => subjects.reduce((sum, s) => sum + (Number(s.dueCount ?? s.dueNodes) || 0), 0),
    [subjects],
  );

  const workspaceStats = useMemo(() => ({
    totalQuestions: Number(stats?.totalQuestions) || 0,
    aiQuestions: Number(stats?.aiQuestions) || 0,
    todayRequests: Number(stats?.todayRequests) || 0,
    pendingCorrections: Number(stats?.pendingCorrections) || 0,
    knowledgeNodeCount: Number(stats?.knowledgeNodeCount) || 0,
    subjectCount: Number(stats?.subjectCount) || subjects.length || 0,
    dueNodeCount,
    configuredPlatformCount,
  }), [stats, subjects.length, dueNodeCount, configuredPlatformCount]);

  const onSwitchTab = useCallback((nextTab, state) => {
    const target = VALID_TABS.has(nextTab) ? nextTab : 'query';
    navigate(`/companion/${target}`, state !== undefined ? { state } : undefined);
  }, [navigate]);

  if (!isValidTab) {
    return (
      <Navigate
        to={{ pathname: '/companion/query', search: location.search }}
        state={location.state}
        replace
      />
    );
  }

  const resolvedComponents = tabComponents
    ? { ...DEFAULT_TAB_COMPONENTS, ...tabComponents }
    : DEFAULT_TAB_COMPONENTS;
  const ActiveComponent = resolvedComponents[activeTab] || LazyAiHubPage;
  const isFullHeightTab = FULL_HEIGHT_TABS.has(activeTab);

  const pendingBadgeText = formatTabBadge(workspaceStats.pendingCorrections);
  const dueBadgeText = formatTabBadge(workspaceStats.dueNodeCount);

  return (
    <div
      data-testid="companion-workspace"
      data-active-tab={activeTab}
      data-full-height={isFullHeightTab ? 'true' : 'false'}
      className={cn(
        'flex w-full flex-col',
        isFullHeightTab ? 'h-full min-h-0 overflow-hidden' : 'min-h-full',
      )}
    >
      {/* Compact Sticky Workspace Bar (52px) */}
      <div
        data-testid="companion-workspace-bar"
        className="sticky top-0 z-10 flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-outline-variant/45 bg-[var(--app-canvas-main)]/95 px-3 py-1.5 backdrop-blur-sm sm:px-5"
      >
        {/* Left: 5 Learning-Loop Pill Tabs (Horizontally scrollable on compact viewports) */}
        <div
          role="tablist"
          aria-label="伴学工具视图"
          className="no-scrollbar flex max-w-full min-w-0 items-center overflow-x-auto"
        >
          <div className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-surface-container-low p-1">
            {COMPANION_SUB_ROUTES.map((sub) => {
              const Icon = sub.icon;
              const active = sub.tab === activeTab;
              const badgeText = sub.tab === 'bank'
                ? pendingBadgeText
                : sub.tab === 'graph'
                  ? dueBadgeText
                  : '';
              const badgeTone = sub.tab === 'bank' ? 'warning' : 'primary';

              return (
                <button
                  key={sub.tab}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={sub.shortLabel}
                  data-companion-tab={sub.tab}
                  onClick={() => onSwitchTab(sub.tab)}
                  className={cn(
                    'md-state-layer inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] transition-colors duration-150 ease-md-emphasized',
                    active
                      ? 'bg-secondary-container font-semibold text-on-secondary-container'
                      : 'font-medium text-on-surface-variant hover:text-on-surface',
                  )}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{sub.shortLabel}</span>
                  {badgeText && (
                    <span
                      className={cn(
                        'inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10.5px] font-semibold leading-none tnum',
                        badgeTone === 'warning'
                          ? 'bg-warning-container text-on-warning-container'
                          : active
                            ? 'bg-primary text-on-primary'
                            : 'bg-secondary-container text-on-secondary-container',
                      )}
                    >
                      {badgeText}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Lightweight Clickable Status Pills (>= 768px) */}
        <div
          data-testid="companion-status-pills"
          className="hidden shrink-0 items-center gap-1.5 md:flex"
        >
          {!configQuery.isLoading && (
            <button
              type="button"
              onClick={() => navigate('/settings/models')}
              title={configuredPlatformCount > 0 ? '管理 AI 模型与平台配置' : '前往配置 AI 模型平台'}
              className={cn(
                'md-state-layer inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors',
                configuredPlatformCount > 0
                  ? 'bg-surface-container-low text-on-surface-variant hover:text-on-surface'
                  : 'bg-warning-container/85 text-on-warning-container',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'h-1.5 w-1.5 shrink-0 rounded-full',
                  configuredPlatformCount > 0
                    ? 'bg-tertiary'
                    : 'bg-[var(--md-sys-color-warning)]',
                )}
              />
              {configuredPlatformCount > 0 ? (
                <span>
                  AI 就绪
                  <span className="hidden lg:inline tnum"> · {configuredPlatformCount} 平台</span>
                </span>
              ) : (
                <span>未配置模型</span>
              )}
            </button>
          )}

          {workspaceStats.pendingCorrections > 0 && (
            <button
              type="button"
              onClick={() => onSwitchTab('bank', { openTriage: true })}
              className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full bg-warning-container px-2.5 text-[12px] font-medium text-on-warning-container tnum"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden lg:inline">待核对</span>
              <span>{workspaceStats.pendingCorrections}</span>
            </button>
          )}

          {workspaceStats.dueNodeCount > 0 && (
            <button
              type="button"
              onClick={() => onSwitchTab('graph', { focusDue: true })}
              className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full bg-primary-container/75 px-2.5 text-[12px] font-medium text-on-primary-container tnum"
            >
              <BrainCircuit className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden lg:inline">到期</span>
              <span>{workspaceStats.dueNodeCount}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => navigate('/settings/models')}
            aria-label="模型与引擎设置"
            title="模型与引擎设置"
            className="md-state-layer inline-flex h-7 w-7 items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-low hover:text-on-surface"
          >
            <Settings className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Unified Content Canvas */}
      <div
        data-testid="companion-workspace-content"
        className={cn(
          'min-w-0 flex-1',
          isFullHeightTab && 'flex min-h-0 flex-col overflow-hidden',
        )}
      >
        <Suspense fallback={<WorkspaceSubFallback />}>
          <ActiveComponent
            embedded
            workspaceStats={workspaceStats}
            onSwitchTab={onSwitchTab}
          />
        </Suspense>
      </div>
    </div>
  );
}

export default CompanionWorkspacePage;
