import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { MOBILE_NAV_TABS, matchesRoutePrefixes } from './navConfig';
import { selectCaptchaPrompt, useTaskStore } from '../stores/useTaskStore';
import { useUiStore } from '../stores/useUiStore';
import { useCapabilities } from '../lib/capabilities';
import { cn } from '../lib/utils';
import type { ShellBadges } from './AppShell';

export interface MobileBottomNavProps {
  badges?: ShellBadges;
  className?: string;
}

function formatBadgeCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  return count > 99 ? '99+' : String(Math.floor(count));
}

/**
 * Pure MD3 Mobile Bottom Navigation Bar (`< 600px`):
 * - 4 items: 课程 / 进度 / 伴学 / 设置
 * - Iconic `64×32px` full-rounded `secondary-container` active pill indicator
 * - Touch target height >= 48px, `76px + pb-safe` container
 */
export function MobileBottomNav({
  badges = {},
  className = '',
}: MobileBottomNavProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const isRunning = useTaskStore((s) => s.isRunning);
  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const pendingCaptcha = useTaskStore(selectCaptchaPrompt);
  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const rawScheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const { capabilities } = useCapabilities();
  const scheduledShutdown = capabilities.shutdown && rawScheduledShutdown;
  const settingsDirtyCount = useUiStore((s) => s.settingsDirtyCount);

  const lastCompanionRouteRef = useRef('/companion/query');

  const pathname = location.pathname || '/courses';

  useEffect(() => {
    if (matchesRoutePrefixes(pathname, [
      '/companion/query',
      '/companion/bank',
      '/companion/practice',
      '/companion/graph',
      '/companion/chat',
    ])) {
      lastCompanionRouteRef.current = pathname;
    }
  }, [pathname]);

  const monitorDotTone = scheduledShutdown || pendingFaceVerify || pendingCaptcha
    ? 'bg-error'
    : pendingQuizReview
      ? 'bg-[var(--md-sys-color-warning)]'
      : isRunning
        ? 'bg-primary'
        : '';

  const bankPending = Number(badges.bankPending) || 0;
  const companionCount = bankPending
    + (Number(badges.graphDue) || 0)
    + (Number(badges.companion) || 0)
    + (Number(badges.knowledge) || 0);
  const settingsAlert = settingsDirtyCount > 0 || Boolean(badges.settingsAlert);

  return (
    <nav
      data-testid="mobile-bottom-nav"
      aria-label="主导航栏"
      className={cn(
        'fixed inset-x-0 bottom-0 z-20 border-t border-outline-variant/40 bg-surface-container text-on-surface pb-safe',
        className,
      )}
    >
      <div className="grid h-[var(--app-mobile-nav-height,76px)] grid-cols-4 items-stretch px-1">
        {MOBILE_NAV_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = matchesRoutePrefixes(pathname, tab.matchPrefixes);
          const countText = tab.id === 'companion' ? formatBadgeCount(companionCount) : '';
          const showDot = (tab.id === 'monitor' && Boolean(monitorDotTone))
            || (tab.id === 'settings' && settingsAlert);
          const dotColor = tab.id === 'monitor'
            ? monitorDotTone
            : 'bg-[var(--md-sys-color-warning)]';

          const handleSelect = () => {
            if (tab.id === 'companion') {
              navigate(lastCompanionRouteRef.current || tab.path);
              return;
            }
            navigate(tab.path);
          };

          return (
            <button
              key={tab.id}
              type="button"
              onClick={handleSelect}
              aria-current={active ? 'page' : undefined}
              className="group flex min-h-[48px] flex-col items-center justify-center gap-1 focus-visible:outline-none"
            >
              <span
                data-active={active ? 'true' : 'false'}
                className={cn(
                  'md-state-layer relative inline-flex h-8 w-16 items-center justify-center rounded-full transition-colors duration-150 ease-md-emphasized',
                  'group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-primary',
                  active
                    ? 'bg-secondary-container text-on-secondary-container'
                    : 'bg-transparent text-on-surface-variant group-hover:text-on-surface',
                )}
              >
                <Icon className="h-5 w-5" aria-hidden="true" />
                {countText && (
                  <span
                    aria-label={`${countText} 项待处理`}
                    className={cn(
                      'absolute right-2 top-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tnum',
                      bankPending > 0
                        ? 'bg-warning-container text-on-warning-container'
                        : 'bg-primary text-on-primary',
                    )}
                  >
                    {countText}
                  </span>
                )}
                {!countText && showDot && (
                  <span
                    aria-hidden="true"
                    className={cn('absolute right-3.5 top-1.5 h-2 w-2 rounded-full', dotColor)}
                  />
                )}
              </span>
              <span
                className={cn(
                  'text-[12px] leading-none tracking-[0.015em]',
                  active ? 'font-semibold text-on-surface' : 'font-medium text-on-surface-variant',
                )}
              >
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export default MobileBottomNav;
