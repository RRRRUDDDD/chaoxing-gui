import { useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronRight,
  ClipboardCheck,
  Loader2,
  Power,
  ScanFace,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';
import {
  useTaskStore,
  selectCaptchaPrompt,
  selectShutdownInfo,
} from '../stores/useTaskStore';
import { ShutdownCountdown } from '../components/ShutdownBanner';
import { useCapabilities } from '../lib/capabilities';
import { cn } from '../lib/utils';

export type FloatingTaskPillPlacement = 'topbar' | 'mobile-floating';

export interface FloatingTaskPillProps {
  placement?: FloatingTaskPillPlacement;
  isCompact?: boolean;
  alwaysShow?: boolean;
  className?: string;
}

function computeProgressPercent(taskData: Record<string, unknown> | null | undefined): number | null {
  if (!taskData || typeof taskData !== 'object') return null;
  const direct = Number(taskData.progress ?? taskData.percent);
  if (Number.isFinite(direct)) {
    return Math.max(0, Math.min(100, Math.round(direct)));
  }
  const done = Number(taskData.completed_chapters ?? taskData.completed_courses);
  const total = Number(taskData.total_chapters ?? taskData.total_courses);
  if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
    return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
  }
  return null;
}

const formatPillShutdown = (remaining: number) => (
  remaining === 0 ? '正在关机' : `${remaining}s 后关机`
);

/**
 * Restraint MD3 Tonal pill displayed when leaving `/monitor` while a task or interrupt is active.
 * - Normal running: `secondary-container`
 * - Quiz review pending: `warning-container`
 * - Face verify or 60s shutdown: `error-container`
 * - Mobile `/courses` while `isRunning`: automatically hides to prevent 3-layer bottom stacking.
 */
export function FloatingTaskPill({
  placement = 'topbar',
  isCompact = false,
  alwaysShow = false,
  className = '',
}: FloatingTaskPillProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const taskId = useTaskStore((s) => s.taskId);
  const taskData = useTaskStore((s) => s.taskData);
  const isRunning = useTaskStore((s) => s.isRunning);
  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const pendingCaptcha = useTaskStore(selectCaptchaPrompt);
  const rawScheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const { capabilities } = useCapabilities();
  const scheduledShutdown = capabilities.shutdown && rawScheduledShutdown;
  const shutdownInfo = useTaskStore(selectShutdownInfo);
  const lastActiveCourse = useTaskStore((s) => s.lastActiveCourse);
  const restoreFaceVerify = useTaskStore((s) => s.restoreFaceVerify);
  const restoreQuizReview = useTaskStore((s) => s.restoreQuizReview);
  const restoreCaptcha = useTaskStore((s) => s.restoreCaptcha);

  const pathname = location.pathname || '';
  const isMonitorRoute = pathname === '/monitor' || pathname.startsWith('/monitor/');
  const isCoursesRoute = pathname === '/courses' || pathname.startsWith('/courses/');
  const hasInterrupt = scheduledShutdown
    || Boolean(pendingFaceVerify)
    || Boolean(pendingCaptcha)
    || Boolean(pendingQuizReview);

  if (!taskId || (!isRunning && !hasInterrupt)) {
    return null;
  }

  if (!alwaysShow && isMonitorRoute) {
    return null;
  }

  // Mobile `/courses` single-slot fusion rule: hide floating pill when task is running or an interrupt is active
  // so bottom area stays strictly within 1 action/status slot + 1 BottomNav.
  if ((placement === 'mobile-floating' || isCompact) && isCoursesRoute && (isRunning || hasInterrupt)) {
    return null;
  }

  const rawTaskData = taskData as Record<string, unknown> | null | undefined;
  const courseName = (typeof rawTaskData?.current_course === 'string' && rawTaskData.current_course)
    || lastActiveCourse
    || '学习任务';
  const percent = computeProgressPercent(rawTaskData);

  let toneClasses = 'bg-secondary-container text-on-secondary-container';
  let Icon: LucideIcon = Loader2;
  let iconClassName = 'h-4 w-4 shrink-0 animate-spin';
  let primaryLabel = courseName;
  let secondaryLabel: string | null = percent !== null ? `${percent}%` : '运行中';
  let ariaLabel = `查看运行中的任务：${courseName}`;
  let stateKind = 'running';

  const handleClick = () => {
    if (pendingCaptcha) {
      restoreCaptcha();
      return;
    }
    if (pendingFaceVerify) {
      restoreFaceVerify();
      return;
    }
    if (pendingQuizReview) {
      restoreQuizReview();
      return;
    }
    navigate(taskId ? `/monitor/${encodeURIComponent(taskId)}` : '/monitor');
  };

  if (scheduledShutdown) {
    stateKind = 'shutdown';
    toneClasses = 'bg-error-container text-on-error-container';
    Icon = Power;
    iconClassName = 'h-4 w-4 shrink-0';
    primaryLabel = '自动关机已排程';
    secondaryLabel = null;
    ariaLabel = '查看或取消自动关机倒计时';
  } else if (pendingCaptcha) {
    stateKind = 'captcha';
    toneClasses = 'bg-error-container text-on-error-container';
    Icon = ShieldAlert;
    iconClassName = 'h-4 w-4 shrink-0';
    primaryLabel = '验证码待输入';
    secondaryLabel = '点击处理';
    ariaLabel = '打开图片验证码弹窗';
  } else if (pendingFaceVerify) {
    stateKind = 'face-verify';
    toneClasses = 'bg-error-container text-on-error-container';
    Icon = ScanFace;
    iconClassName = 'h-4 w-4 shrink-0';
    primaryLabel = '人脸验证待处理';
    secondaryLabel = '立即扫码';
    ariaLabel = '打开人脸识别验证弹窗';
  } else if (pendingQuizReview) {
    stateKind = 'quiz-review';
    toneClasses = 'bg-warning-container text-on-warning-container';
    Icon = ClipboardCheck;
    iconClassName = 'h-4 w-4 shrink-0';
    primaryLabel = '测验待核验';
    secondaryLabel = '点击处理';
    ariaLabel = '打开测验人工核验抽屉';
  }

  const isMobileFloating = placement === 'mobile-floating';

  return (
    <button
      type="button"
      data-testid="floating-task-pill"
      data-pill-state={stateKind}
      data-pill-placement={placement}
      aria-label={ariaLabel}
      onClick={handleClick}
      className={cn(
        'md-state-layer inline-flex max-w-full items-center gap-2 rounded-full font-medium transition-colors duration-150 ease-md-emphasized',
        toneClasses,
        isMobileFloating
          ? 'fixed inset-x-4 bottom-[calc(var(--app-mobile-nav-height,76px)+env(safe-area-inset-bottom,0px)+8px)] z-30 min-h-[44px] justify-between px-4 py-2 text-[13.5px] shadow-md-1'
          : 'h-9 max-w-[260px] px-3.5 text-[13px]',
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <Icon className={iconClassName} aria-hidden="true" />
        <span className="truncate">{primaryLabel}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1 text-[12px] font-semibold tnum">
        {scheduledShutdown ? (
          <ShutdownCountdown
            shutdownAt={typeof shutdownInfo?.shutdown_at === 'number' ? shutdownInfo.shutdown_at : undefined}
            delaySeconds={typeof shutdownInfo?.delay_seconds === 'number' ? shutdownInfo.delay_seconds : undefined}
            format={formatPillShutdown}
          />
        ) : (
          secondaryLabel && <span>{secondaryLabel}</span>
        )}
        <ChevronRight className="h-3.5 w-3.5 opacity-80" aria-hidden="true" />
      </span>
    </button>
  );
}

export default FloatingTaskPill;
