import {
  ChevronRight,
  ChevronUp,
  ClipboardCheck,
  Loader2,
  Play,
  Power,
  ScanFace,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/utils';
import { selectCaptchaPrompt, useTaskStore } from '../../stores';

export interface MobileCoursesBarTaskData {
  current_course?: string;
  progress?: number;
  total?: number;
}

export interface MobileCoursesBarProps {
  isCompact: boolean;
  isRunning?: boolean;
  pendingFaceVerify?: unknown;
  pendingQuizReview?: unknown;
  scheduledShutdown?: boolean;
  taskData?: MobileCoursesBarTaskData | null;
  lastActiveCourse?: string | null;
  summaryText: string;
  startLabel: string;
  selectedCount: number;
  isLinkMode: boolean;
  canStart: boolean;
  starting: boolean;
  onOpenConfig: () => void;
  onStart: () => void;
  onOpenMonitor: () => void;
  onRestoreFaceVerify?: () => void;
  onRestoreQuizReview?: () => void;
}

/**
 * Mobile / Tablet single-slot sticky bottom bar for `/courses`:
 * - Idle (`isRunning === false`): parameter summary (opens 75% ResponsiveSheet) + start button.
 * - Running (`isRunning === true`): fuses IN PLACE into a single running / interrupt status bar,
 *   preventing double-stacked bottom bars above `MobileBottomNav`.
 * Subscribes directly to high-frequency `taskData` and interrupt signals so desktop `CoursesPage`
 * never re-renders on polling ticks.
 */
export function MobileCoursesBar({
  isCompact,
  isRunning: isRunningProp,
  pendingFaceVerify: pendingFaceVerifyProp,
  pendingQuizReview: pendingQuizReviewProp,
  scheduledShutdown: scheduledShutdownProp,
  taskData: taskDataProp,
  lastActiveCourse: lastActiveCourseProp,
  summaryText,
  startLabel,
  selectedCount,
  isLinkMode,
  canStart,
  starting,
  onOpenConfig,
  onStart,
  onOpenMonitor,
  onRestoreFaceVerify: onRestoreFaceVerifyProp,
  onRestoreQuizReview: onRestoreQuizReviewProp,
}: MobileCoursesBarProps) {
  const storeIsRunning = useTaskStore((s) => s.isRunning);
  const storePendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const storePendingCaptcha = useTaskStore(selectCaptchaPrompt);
  const storePendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const storeScheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const storeTaskData = useTaskStore((s) => s.taskData);
  const storeLastActiveCourse = useTaskStore((s) => s.lastActiveCourse);
  const storeRestoreFaceVerify = useTaskStore((s) => s.restoreFaceVerify);
  const storeRestoreCaptcha = useTaskStore((s) => s.restoreCaptcha);
  const storeRestoreQuizReview = useTaskStore((s) => s.restoreQuizReview);

  const isRunning = isRunningProp ?? storeIsRunning;
  const pendingFaceVerify = pendingFaceVerifyProp !== undefined ? pendingFaceVerifyProp : storePendingFaceVerify;
  const pendingCaptcha = storePendingCaptcha;
  const pendingQuizReview = pendingQuizReviewProp !== undefined ? pendingQuizReviewProp : storePendingQuizReview;
  const scheduledShutdown = scheduledShutdownProp !== undefined ? scheduledShutdownProp : storeScheduledShutdown;
  const taskData = taskDataProp !== undefined ? taskDataProp : storeTaskData;
  const lastActiveCourse = lastActiveCourseProp !== undefined ? lastActiveCourseProp : storeLastActiveCourse;
  const onRestoreFaceVerify = onRestoreFaceVerifyProp ?? storeRestoreFaceVerify;
  const onRestoreQuizReview = onRestoreQuizReviewProp ?? storeRestoreQuizReview;
  const bottomOffsetClass = isCompact
    ? 'bottom-[calc(var(--app-mobile-nav-height,76px)+env(safe-area-inset-bottom,0px))]'
    : 'bottom-0 pb-safe';
  const hasInterrupt = Boolean(scheduledShutdown || pendingFaceVerify || pendingCaptcha || pendingQuizReview);

  if (isRunning || hasInterrupt) {
    let toneCls = 'bg-secondary-container text-on-secondary-container';
    let Icon = Loader2;
    let iconCls = 'h-4 w-4 shrink-0 animate-spin';
    let title = taskData?.current_course || lastActiveCourse || '任务运行中';
    let actionLabel = '查看进度';
    let onClick = onOpenMonitor;
    let barState = 'running';

    if (scheduledShutdown) {
      barState = 'shutdown';
      toneCls = 'bg-error-container text-on-error-container';
      Icon = Power;
      iconCls = 'h-4 w-4 shrink-0';
      title = '自动关机倒计时已启动';
      actionLabel = '查看或取消';
    } else if (pendingCaptcha) {
      barState = 'captcha';
      toneCls = 'bg-error-container text-on-error-container';
      Icon = ShieldAlert;
      iconCls = 'h-4 w-4 shrink-0';
      title = '图片验证码等待输入';
      actionLabel = '去验证';
      onClick = storeRestoreCaptcha;
    } else if (pendingFaceVerify) {
      barState = 'face-verify';
      toneCls = 'bg-error-container text-on-error-container';
      Icon = ScanFace;
      iconCls = 'h-4 w-4 shrink-0';
      title = '需要人脸识别验证';
      actionLabel = '去扫码';
      onClick = onRestoreFaceVerify;
    } else if (pendingQuizReview) {
      barState = 'quiz-review';
      toneCls = 'bg-warning-container text-on-warning-container';
      Icon = ClipboardCheck;
      iconCls = 'h-4 w-4 shrink-0';
      title = '章节测验等待核验';
      actionLabel = '去处理';
      onClick = onRestoreQuizReview;
    }

    const rawPercent = Number(taskData?.progress);
    const rawTotal = Number(taskData?.total);
    const percentText = Number.isFinite(rawPercent) && Number.isFinite(rawTotal) && rawTotal > 0
      ? `${Math.min(100, Math.round((rawPercent / rawTotal) * 100))}%`
      : null;

    return (
      <div
        data-testid="mobile-courses-bar"
        data-bar-mode="running"
        data-bar-state={barState}
        className={cn(
          'fixed inset-x-0 z-30 border-t border-outline-variant/40 bg-app-canvas px-3 py-2',
          bottomOffsetClass,
        )}
      >
        <button
          type="button"
          onClick={onClick}
          className={cn(
            'md-state-layer flex h-12 w-full items-center justify-between gap-3 rounded-full px-4 text-sm font-medium',
            toneCls,
          )}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon className={iconCls} aria-hidden="true" />
            <span className="truncate">{title}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-xs font-semibold tnum">
            {barState === 'running' && percentText && <span>{percentText}</span>}
            <span>{actionLabel}</span>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="mobile-courses-bar"
      data-bar-mode="idle"
      className={cn(
        'fixed inset-x-0 z-30 border-t border-outline-variant/40 bg-app-canvas px-3 py-2',
        bottomOffsetClass,
      )}
    >
      <div className="flex h-12 items-center gap-2.5">
        <button
          type="button"
          onClick={onOpenConfig}
          aria-label="展开任务参数配置"
          className="md-state-layer flex h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-full bg-secondary-container/75 px-3.5 text-left text-xs font-medium text-on-secondary-container"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate tnum">{summaryText}</span>
          </span>
          <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
        </button>

        <Button
          type="button"
          variant="filled"
          size="default"
          disabled={!canStart}
          onClick={onStart}
          className="h-11 shrink-0 px-4"
        >
          {starting ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Play className="h-4 w-4" aria-hidden="true" />
          )}
          <span className="tnum">
            {starting
              ? '启动中'
              : `${startLabel}${!isLinkMode && selectedCount > 0 ? ` (${selectedCount})` : ''}`}
          </span>
        </Button>
      </div>
    </div>
  );
}

export default MobileCoursesBar;
