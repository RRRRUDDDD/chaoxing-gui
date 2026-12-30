import type React from 'react';
import { Fragment, Suspense, lazy, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { PanelLeftClose } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/Tooltip';
import AndroidBatteryBanner from '../components/AndroidBatteryBanner';
import ErrorBoundary from '../components/ErrorBoundary';
import { ResponsiveSheet } from '../components/ui/ResponsiveSheet';
import { Skeleton, SkeletonCard } from '../components/ui/Skeleton';
import { useMediaQuery, useWindowSizeClass } from '../hooks/useMediaQuery';
import { useVisualViewport } from '../hooks/useVisualViewport';
import { selectCaptchaPrompt, useTaskStore } from '../stores/useTaskStore';
import { useUiStore } from '../stores/useUiStore';
import { TopUtilityBar } from './TopUtilityBar';
import { MobileBottomNav } from './MobileBottomNav';
import { FloatingTaskPill } from './FloatingTaskPill';
import {
  TaskInterruptHost,
  type FaceVerifyRenderProps,
  type QuizReviewRenderProps,
} from './TaskInterruptHost';
import { CommandPalette } from './CommandPalette';
import {
  ALL_NAV_ITEMS,
  NAV_GROUPS,
  getRouteMeta,
  isCompanionChatRoute,
  matchesRoutePrefixes,
} from './navConfig';
import { useCapabilities } from '../lib/capabilities';
import { cn } from '../lib/utils';

const XL_DESKTOP_QUERY = '(min-width: 1440px)';
const LazyQuickTutorPanel = lazy(() => import('@/features/tutor/QuickTutorPanel'));

export interface ShellBadges {
  bankPending?: number;
  graphDue?: number;
  companion?: number;
  knowledge?: number;
  settingsAlert?: boolean;
}

export interface CopilotSlotRenderArgs {
  docked: boolean;
  close: () => void;
}

export interface AppShellProps {
  children?: React.ReactNode;
  pageTitle?: React.ReactNode;
  headerExtra?: React.ReactNode;
  copilotSlot?: React.ReactNode | ((args: CopilotSlotRenderArgs) => React.ReactNode);
  badges?: ShellBadges;
  hideBottomNav?: boolean;
  onLogout?: () => void | Promise<void>;
  renderFaceVerify?: (props: FaceVerifyRenderProps) => React.ReactNode;
  renderQuizReview?: (props: QuizReviewRenderProps) => React.ReactNode;
  className?: string;
}

interface NavBadgeState {
  badges: ShellBadges;
  isRunning: boolean;
  pendingFaceVerify: unknown;
  pendingQuizReview: unknown;
  scheduledShutdown: boolean;
  settingsDirtyCount: number;
}

type NavBadgeDescriptor =
  | { dot: true; tone: 'error' | 'warning' | 'primary' }
  | { dot?: false; count: number; tone: 'warning' | 'secondary' };

function CopilotFallback() {
  return (
    <div role="status" aria-label="AI 助手加载中" className="flex h-full flex-col gap-3 p-4">
      <Skeleton className="h-9 w-40" rounded="full" />
      <SkeletonCard />
      <div className="mt-auto">
        <Skeleton className="h-12 w-full" rounded="lg" />
      </div>
    </div>
  );
}

function getNavBadge(
  itemId: string,
  { badges, isRunning, pendingFaceVerify, pendingQuizReview, scheduledShutdown, settingsDirtyCount }: NavBadgeState,
): NavBadgeDescriptor | null {
  if (itemId === 'monitor') {
    if (scheduledShutdown || pendingFaceVerify) return { dot: true, tone: 'error' };
    if (pendingQuizReview) return { dot: true, tone: 'warning' };
    if (isRunning) return { dot: true, tone: 'primary' };
    return null;
  }
  if (itemId === 'companion') {
    const pending = Number(badges.bankPending) || 0;
    const due = Number(badges.graphDue) || 0;
    const extra = Number(badges.companion) || 0;
    const total = pending + due + extra;
    if (total > 0) {
      return { count: total, tone: pending > 0 ? 'warning' : 'secondary' };
    }
    return null;
  }
  if (itemId === 'settings' && (settingsDirtyCount > 0 || badges.settingsAlert)) {
    return { dot: true, tone: 'warning' };
  }
  return null;
}

function NavBadgeIndicator({ badge }: { badge: NavBadgeDescriptor | null }) {
  if (!badge) return null;
  if (badge.dot) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'h-2 w-2 shrink-0 rounded-full',
          badge.tone === 'error' && 'bg-error',
          badge.tone === 'warning' && 'bg-[var(--md-sys-color-warning)]',
          badge.tone === 'primary' && 'bg-primary',
        )}
      />
    );
  }
  const text = badge.count > 99 ? '99+' : String(badge.count);
  return (
    <span
      className={cn(
        'inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold leading-none tnum',
        badge.tone === 'warning'
          ? 'bg-warning-container text-on-warning-container'
          : 'bg-secondary-container text-on-secondary-container',
      )}
    >
      {text}
    </span>
  );
}

interface ExpandedDrawerNavProps {
  pathname: string;
  onNavigate: (path: string) => void;
  onToggleCollapse?: () => void;
  badgeState: NavBadgeState;
  className?: string;
}

function ExpandedDrawerNav({
  pathname,
  onNavigate,
  onToggleCollapse,
  badgeState,
  className = '',
}: ExpandedDrawerNavProps) {
  return (
    <aside
      data-testid="nav-drawer"
      data-nav-mode="drawer"
      aria-label="主导航侧栏"
      className={cn(
        'flex w-64 shrink-0 flex-col justify-between bg-surface-container px-3 pb-3 pt-1 pl-safe pb-safe text-on-surface',
        className,
      )}
    >
      <nav aria-label="功能分组导航" className="flex-1 space-y-4 overflow-y-auto overscroll-contain pr-0.5">
        {NAV_GROUPS.map((group) => (
          <div key={group.id} className="space-y-1">
            <div className="px-3.5 py-1 text-[12px] font-medium tracking-[0.015em] text-on-surface-variant">
              {group.label}
            </div>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = matchesRoutePrefixes(pathname, item.matchPrefixes);
                const badge = getNavBadge(item.id, badgeState);
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => onNavigate(item.path)}
                      aria-current={active ? 'page' : undefined}
                      className={cn(
                        'md-state-layer flex h-11 w-full items-center justify-between gap-2.5 rounded-full px-3.5 text-left text-[13.5px] transition-colors duration-150 ease-md-emphasized',
                        active
                          ? 'bg-secondary-container font-semibold text-on-secondary-container'
                          : 'font-medium text-on-surface-variant hover:text-on-surface',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-3">
                        <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <NavBadgeIndicator badge={badge} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      {onToggleCollapse && (
        <div className="mt-2 border-t border-outline-variant/40 pt-2">
          <button
            type="button"
            onClick={onToggleCollapse}
            className="md-state-layer flex h-10 w-full items-center justify-between rounded-full px-3.5 text-[13px] font-medium text-on-surface-variant hover:text-on-surface"
          >
            <span className="flex items-center gap-2.5">
              <PanelLeftClose className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>收起侧栏</span>
            </span>
            <kbd className="kbd-chip">Ctrl+B</kbd>
          </button>
        </div>
      )}
    </aside>
  );
}

interface NavigationRailProps {
  pathname: string;
  onNavigate: (path: string) => void;
  badgeState: NavBadgeState;
  className?: string;
}

function NavigationRail({
  pathname,
  onNavigate,
  badgeState,
  className = '',
}: NavigationRailProps) {
  return (
    <aside
      data-testid="nav-rail"
      data-nav-mode="rail"
      aria-label="主导航栏"
      className={cn(
        'flex w-20 shrink-0 flex-col items-center bg-surface-container pb-3 pt-1 pl-safe pb-safe text-on-surface',
        className,
      )}
    >
      <nav aria-label="快捷导航" className="flex w-full flex-1 flex-col items-center gap-1 overflow-y-auto overscroll-contain px-1">
        {ALL_NAV_ITEMS.map((item, idx) => {
          const Icon = item.icon;
          const active = matchesRoutePrefixes(pathname, item.matchPrefixes);
          const badge = getNavBadge(item.id, badgeState);
          const showGroupDivider = idx > 0 && ALL_NAV_ITEMS[idx - 1].groupId !== item.groupId;
          return (
            <Fragment key={item.id}>
              {showGroupDivider && (
                <div
                  role="separator"
                  aria-hidden="true"
                  className="my-1 h-px w-8 shrink-0 bg-outline-variant/50"
                />
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onNavigate(item.path)}
                    aria-current={active ? 'page' : undefined}
                    aria-label={item.label}
                    className="group flex min-h-[56px] w-full flex-col items-center justify-center gap-1 rounded-[12px] py-1 focus-visible:outline-none"
                  >
                    <span
                      data-active={active ? 'true' : 'false'}
                      className={cn(
                        'md-state-layer relative inline-flex h-8 w-14 items-center justify-center rounded-full transition-colors duration-150 ease-md-emphasized',
                        'group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-primary',
                        active
                          ? 'bg-secondary-container text-on-secondary-container'
                          : 'bg-transparent text-on-surface-variant group-hover:text-on-surface',
                      )}
                    >
                      <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
                      {badge && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'absolute right-2.5 top-1 h-2 w-2 rounded-full',
                            badge.tone === 'error' && 'bg-error',
                            badge.tone === 'warning' && 'bg-[var(--md-sys-color-warning)]',
                            badge.tone === 'primary' && 'bg-primary',
                            badge.tone === 'secondary' && 'bg-primary',
                          )}
                        />
                      )}
                    </span>
                    <span
                      className={cn(
                        'max-w-full truncate text-[12px] leading-none tracking-[0.015em]',
                        active ? 'font-semibold text-on-surface' : 'font-medium text-on-surface-variant',
                      )}
                    >
                      {item.railLabel}
                    </span>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  {item.label}
                </TooltipContent>
              </Tooltip>
            </Fragment>
          );
        })}
      </nav>
    </aside>
  );
}

/**
 * Pure MD3 × NotebookLM 4-tier Adaptive AppShell:
 * - `large (>= 1280px)`: `256px` Expanded Navigation Drawer (`Ctrl/Cmd+B` collapses to `80px` Rail;
 *   `1280~1439px` auto-collapses to Rail when docked AI Copilot split pane is open).
 * - `expanded (840~1279px)` & `medium (600~839px)`: `80px` MD3 Navigation Rail (`56×32px` active pill + `12px` label).
 * - `compact (< 600px)`: `56px + pt-safe` TopUtilityBar + `76px + pb-safe` 4-slot MobileBottomNav;
 *   regular list routes keep natural scrolling (never locking `h-dvh overflow-hidden`);
 *   only `>= 840px` and mobile full-height `/companion/chat` & `/companion/graph` lock viewport height.
 */
export function AppShell({
  children,
  pageTitle,
  headerExtra = null,
  copilotSlot,
  badges = {},
  hideBottomNav = false,
  onLogout,
  renderFaceVerify,
  renderQuizReview,
  className = '',
}: AppShellProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const sizeClass = useWindowSizeClass();
  const isXlDesktop = useMediaQuery(XL_DESKTOP_QUERY, false);
  const [tempDrawerOpen, setTempDrawerOpen] = useState(false);

  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const copilotOpen = useUiStore((s) => s.copilotOpen);
  const copilotDocked = useUiStore((s) => s.copilotDocked);
  const closeCopilot = useUiStore((s) => s.closeCopilot);
  const settingsDirtyCount = useUiStore((s) => s.settingsDirtyCount);

  const taskId = useTaskStore((s) => s.taskId);
  const isRunning = useTaskStore((s) => s.isRunning);
  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const pendingCaptcha = useTaskStore(selectCaptchaPrompt);
  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const rawScheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const { capabilities } = useCapabilities();
  const scheduledShutdown = capabilities.shutdown && rawScheduledShutdown;

  const pathname = location.pathname || '/courses';
  const routeMeta = getRouteMeta(pathname);
  const suppressCopilot = isCompanionChatRoute(pathname);

  const isCompact = sizeClass === 'compact';
  const isMedium = sizeClass === 'medium';
  const isLarge = sizeClass === 'large';
  const isDesktopLocked = sizeClass === 'large' || sizeClass === 'expanded';
  const isFullHeightMobile = (isCompact || isMedium) && routeMeta.fullHeightMobile;
  const shouldLockHeight = isDesktopLocked || isFullHeightMobile;

  const { isKeyboardOpen } = useVisualViewport({ enabled: isCompact || isMedium });

  const isMonitorRoute = pathname === '/monitor' || pathname.startsWith('/monitor/');
  const isCoursesRoute = pathname === '/courses' || pathname.startsWith('/courses/');
  const hasInterrupt = scheduledShutdown
    || Boolean(pendingFaceVerify)
    || Boolean(pendingCaptcha)
    || Boolean(pendingQuizReview);
  const showMobileChrome = isCompact && !hideBottomNav && !isKeyboardOpen;
  const mobilePillVisible = showMobileChrome
    && Boolean(taskId)
    && (isRunning || hasInterrupt)
    && !isMonitorRoute
    && !(isCoursesRoute && (isRunning || hasInterrupt));

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const root = document.documentElement;
    root.style.setProperty('--app-floating-pill-offset', mobilePillVisible ? '56px' : '0px');
    return () => {
      root.style.setProperty('--app-floating-pill-offset', '0px');
    };
  }, [mobilePillVisible]);

  const resolvedCopilotSlot = copilotSlot === undefined
    ? ({ docked, close }: CopilotSlotRenderArgs) => (
      <Suspense fallback={<CopilotFallback />}>
        <LazyQuickTutorPanel embedded docked={docked} onClose={close} />
      </Suspense>
    )
    : copilotSlot;

  const showDockedCopilot = !suppressCopilot && isLarge && copilotOpen && copilotDocked && Boolean(resolvedCopilotSlot);
  const showOverlayCopilot = !suppressCopilot && copilotOpen && Boolean(resolvedCopilotSlot) && !showDockedCopilot;

  // On 1280~1439px, automatically collapse the 256px drawer into an 80px Rail when docked Copilot is open.
  const autoCollapseForCopilot = showDockedCopilot && !isXlDesktop;
  const effectiveCollapsed = !isLarge || sidebarCollapsed || autoCollapseForCopilot;

  const badgeState: NavBadgeState = {
    badges,
    isRunning,
    pendingFaceVerify,
    pendingQuizReview,
    scheduledShutdown,
    settingsDirtyCount,
  };

  const handleNavigate = (path: string) => {
    navigate(path);
    setTempDrawerOpen(false);
  };

  const renderedCopilot = (showDockedCopilot || showOverlayCopilot)
    ? (typeof resolvedCopilotSlot === 'function'
      ? resolvedCopilotSlot({ docked: showDockedCopilot, close: closeCopilot })
      : resolvedCopilotSlot)
    : null;

  return (
    <div
      data-testid="app-shell"
      data-size-class={sizeClass}
      data-height-locked={shouldLockHeight ? 'true' : 'false'}
      data-keyboard-open={isKeyboardOpen ? 'true' : 'false'}
      style={isFullHeightMobile ? { height: 'var(--vkb-viewport-height, 100dvh)' } : undefined}
      className={cn(
        'flex w-full flex-col bg-surface-container text-on-surface',
        shouldLockHeight
          ? 'h-full min-h-0 flex-1 overflow-hidden'
          : 'min-h-dvh',
        className,
      )}
    >
      <TopUtilityBar
        sizeClass={sizeClass}
        effectiveCollapsed={effectiveCollapsed}
        pageTitle={pageTitle}
        headerExtra={headerExtra}
        onOpenMobileDrawer={() => setTempDrawerOpen(true)}
        onLogout={onLogout}
      />

      <div
        className={cn(
          'flex flex-1',
          shouldLockHeight ? 'min-h-0 overflow-hidden' : 'min-h-0',
        )}
      >
        {/* Desktop / Tablet Primary Navigation */}
        {!isCompact && (
          isLarge && !effectiveCollapsed ? (
            <ExpandedDrawerNav
              pathname={pathname}
              onNavigate={handleNavigate}
              onToggleCollapse={toggleSidebar}
              badgeState={badgeState}
            />
          ) : (
            <NavigationRail
              pathname={pathname}
              onNavigate={handleNavigate}
              badgeState={badgeState}
            />
          )
        )}

        {/* NotebookLM 24px Rounded Main Work Canvas */}
        <div
          className={cn(
            'flex min-w-0 flex-1 flex-col',
            !isCompact && 'pb-3 pr-3 pr-safe',
            showMobileChrome && (
              isFullHeightMobile
                ? 'pb-[calc(var(--app-bottom-dock-offset,76px)+8px)]'
                : 'pb-[calc(var(--app-bottom-dock-offset,76px)+12px)]'
            ),
            shouldLockHeight && 'min-h-0 overflow-hidden',
          )}
        >
          {!isFullHeightMobile && <AndroidBatteryBanner />}
          <main
            data-testid="app-main-canvas"
            className={cn(
              'min-w-0 flex-1 bg-[var(--app-canvas-main)] text-on-surface',
              !isCompact && 'rounded-[24px]',
              isCompact && !isFullHeightMobile && 'rounded-t-[24px]',
              shouldLockHeight
                ? 'min-h-0 overflow-y-auto overscroll-contain'
                : 'min-h-[calc(100dvh-132px)]',
            )}
          >
            <ErrorBoundary embedded resetKey={pathname}>
              {children ?? <Outlet />}
            </ErrorBoundary>
          </main>
        </div>

        {/* Large Desktop Independent 24px Rounded Docked AI Copilot Split Panel */}
        {showDockedCopilot && (
          <div
            data-testid="copilot-docked-slot"
            className="flex w-[400px] shrink-0 flex-col pb-3 pr-3 min-h-0"
          >
            <aside
              aria-label="AI 助手分屏面板"
              className="flex h-full min-h-0 flex-col overflow-hidden rounded-[24px] bg-[var(--app-canvas-main)] text-on-surface"
            >
              {renderedCopilot}
            </aside>
          </div>
        )}
      </div>

      {/* Compact (<600px) Mobile Bottom Navigation & Floating Task Pill (hidden while soft keyboard is open) */}
      {showMobileChrome && (
        <>
          <FloatingTaskPill placement="mobile-floating" isCompact />
          <MobileBottomNav badges={badges} />
        </>
      )}

      {/* Temporary Navigation Drawer for Rail modes (medium / expanded) */}
      {!isCompact && !isLarge && (
        <ResponsiveSheet
          open={tempDrawerOpen}
          onOpenChange={setTempDrawerOpen}
          title="应用导航"
          desktopVariant="side"
          desktopSize="sm"
          zIndexClass="z-40"
          bodyClassName="px-3 pb-4"
        >
          <ExpandedDrawerNav
            pathname={pathname}
            onNavigate={handleNavigate}
            badgeState={badgeState}
            className="w-full bg-transparent px-0 pb-0 pt-0"
          />
        </ResponsiveSheet>
      )}

      {/* Overlay AI Copilot Sheet when not docked (z-[52] above QuizReviewSheet z-[50]) */}
      {showOverlayCopilot && (
        <ResponsiveSheet
          open={copilotOpen}
          onOpenChange={(next) => {
            if (!next && !useUiStore.getState().copilotDocked) closeCopilot();
          }}
          title="AI 助手"
          titleHidden
          showCloseButton={false}
          desktopVariant="side"
          desktopSize="md"
          zIndexClass="z-[52]"
          contentClassName="h-[var(--vkb-viewport-height,95dvh)] max-h-[var(--vkb-viewport-height,95dvh)] bg-app-canvas md:h-auto md:max-h-[calc(100dvh-1.5rem)]"
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
        >
          <div data-testid="copilot-overlay-slot" className="flex h-full min-h-0 flex-1 flex-col">
            {renderedCopilot}
          </div>
        </ResponsiveSheet>
      )}

      {/* Site-wide Penetrating Interrupt Host (z-[60] / z-[55] / z-[50]) */}
      <TaskInterruptHost
        renderFaceVerify={renderFaceVerify}
        renderQuizReview={renderQuizReview}
      />

      {/* Global Command Palette (z-[65]) & Keyboard Shortcuts (Ctrl+K / Ctrl+J / Ctrl+B) */}
      <CommandPalette />
    </div>
  );
}

export default AppShell;
