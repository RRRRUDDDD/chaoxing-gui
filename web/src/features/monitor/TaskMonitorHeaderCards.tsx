import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, StopCircle } from 'lucide-react';
import { Badge, Button, Progress } from '../../components/ui';
import { cn } from '../../lib/utils';

export type MonitorBadgeVariant = 'neutral' | 'outlined' | 'primary' | 'success' | 'warning' | 'error';

export interface MonitorStatusInfo {
  text: string;
  badgeVariant: MonitorBadgeVariant;
}

export interface StopTaskButtonProps {
  canStop: boolean;
  stopPending: boolean;
  onStop?: () => void;
  size?: 'sm' | 'md' | 'lg' | 'default';
  className?: string;
}

export interface MobileCompactProgressCardProps {
  title: string;
  statusInfo: MonitorStatusInfo;
  knownTotal: boolean;
  progress: number;
  progressText: string;
  currentCourse?: string;
  currentChapter?: string;
  canStop: boolean;
  stopPending: boolean;
  onStop?: () => void;
}

const STOP_ARM_SECONDS = 5;

export function StopTaskButton({
  canStop,
  stopPending,
  onStop,
  size = 'sm',
  className,
}: StopTaskButtonProps) {
  const [countdown, setCountdown] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  const disarm = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setCountdown(0);
  }, []);

  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current);
  }, []);

  const armed = countdown > 0;

  useEffect(() => {
    if (!armed) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (buttonRef.current && event.target instanceof Node && buttonRef.current.contains(event.target)) {
        return;
      }
      disarm();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [armed, disarm]);

  if (!canStop) return null;

  const handleClick = () => {
    if (stopPending) return;
    if (!armed) {
      setCountdown(STOP_ARM_SECONDS);
      if (timerRef.current) clearInterval(timerRef.current);
      timerRef.current = setInterval(() => {
        setCountdown((prev) => {
          if (prev <= 1) {
            if (timerRef.current) {
              clearInterval(timerRef.current);
              timerRef.current = null;
            }
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return;
    }
    disarm();
    onStop?.();
  };

  return (
    <Button
      ref={buttonRef}
      type="button"
      variant={armed ? 'error' : 'outlined'}
      size={size}
      onClick={handleClick}
      disabled={stopPending}
      aria-label={armed ? '确认停止任务' : '停止任务'}
      className={cn('tnum [@media(pointer:coarse)]:min-h-[40px]', className)}
    >
      {stopPending
        ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        : <StopCircle className="h-3.5 w-3.5" aria-hidden="true" />}
      {stopPending ? '正在停止' : armed ? `确认停止 (${countdown}s)` : '停止任务'}
    </Button>
  );
}

export const MobileCompactProgressCard = memo(function MobileCompactProgressCard({
  title,
  statusInfo,
  knownTotal,
  progress,
  progressText,
  currentCourse,
  currentChapter,
  canStop,
  stopPending,
  onStop,
}: MobileCompactProgressCardProps) {
  return (
    <section
      aria-label="任务进度摘要"
      className="shrink-0 rounded-[20px] bg-app-canvas px-4 py-3 shadow-md-1"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h1 className="truncate text-sm font-semibold text-on-surface">{title}</h1>
          <Badge variant={statusInfo.badgeVariant} size="sm" className="shrink-0">{statusInfo.text}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-xs font-semibold text-primary tnum">
            {knownTotal ? `${Math.round(progress)}%` : '--'}
          </span>
          <StopTaskButton canStop={canStop} stopPending={stopPending} onStop={onStop} size="sm" />
        </div>
      </div>

      <div className="mt-2">
        <Progress value={knownTotal ? progress : null} indeterminate={!knownTotal} size="md" ariaLabel="整体任务进度" />
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 text-xs text-on-surface-variant">
        <p className="min-w-0 truncate">
          {currentCourse ? `${currentCourse}${currentChapter ? ` · ${currentChapter}` : ''}` : statusInfo.text}
        </p>
        <span className="shrink-0 tnum">{progressText}</span>
      </div>
    </section>
  );
});
