import React, { useEffect, useState } from 'react';
import { cn } from '../../lib/utils';

const FILL_CLASSES = {
  primary: 'bg-primary',
  success: 'bg-tertiary',
  warning: 'bg-warning',
  error: 'bg-error',
};

const STOP_DOT_CLASSES = {
  primary: 'bg-primary',
  success: 'bg-tertiary',
  warning: 'bg-warning',
  error: 'bg-error',
};

const HEIGHT_CLASSES = {
  sm: 'h-1',
  md: 'h-1.5',
  lg: 'h-2',
};

function clamp(num, min, max) {
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function IndeterminateBar({ variant = 'primary' }) {
  const [phase, setPhase] = useState(0);

  useEffect(() => {
    if (
      typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return undefined;
    }

    const timer = setInterval(() => {
      setPhase((prev) => (prev + 1) % 2);
    }, 850);

    return () => clearInterval(timer);
  }, []);

  return (
    <div className="relative h-full w-full overflow-hidden rounded-full bg-secondary-container">
      <div
        data-progress-indeterminate-bar="true"
        className={cn(
          'absolute inset-y-0 left-0 w-2/5 rounded-full transition-transform duration-700 ease-md-emphasized',
          FILL_CLASSES[variant] || FILL_CLASSES.primary,
        )}
        style={{
          transform: phase === 0 ? 'translateX(0%)' : 'translateX(150%)',
        }}
      />
    </div>
  );
}

/**
 * MD3 Linear Progress Indicator with 4px segment gap and trailing stop-indicator dot.
 * Supports determinate values, multi-segment breakdown (success/warning/error),
 * and indeterminate flowing state. Strictly no decorative circular rings.
 */
const Progress = React.forwardRef(
  (
    {
      value,
      max = 100,
      indeterminate = false,
      variant = 'primary',
      size = 'md',
      segments,
      showStopIndicator = true,
      ariaLabel,
      className,
      ...props
    },
    ref,
  ) => {
    const safeMax = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 100;
    const hasSegments = Array.isArray(segments) && segments.length > 0;
    const isIndeterminate = Boolean(
      indeterminate || (!hasSegments && (value === null || value === undefined)),
    );

    const heightCls = HEIGHT_CLASSES[size] || HEIGHT_CLASSES.md;
    const stopDotSizeCls = size === 'lg' ? 'h-1.5 w-1.5' : 'h-1 w-1';

    if (isIndeterminate) {
      return (
        <div
          ref={ref}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={safeMax}
          aria-label={ariaLabel}
          data-state="indeterminate"
          className={cn('relative flex w-full items-center', heightCls, className)}
          {...props}
        >
          <IndeterminateBar variant={variant} />
        </div>
      );
    }

    if (hasSegments) {
      const normalized = segments
        .map((seg, idx) => {
          const rawVal = Number(seg?.value);
          const safeVal = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 0;
          return {
            key: seg?.key ?? `seg-${idx}`,
            value: safeVal,
            variant: seg?.variant || 'primary',
            label: seg?.label,
          };
        })
        .filter((seg) => seg.value > 0);

      const rawTotal = normalized.reduce((sum, seg) => sum + seg.value, 0);
      const clampedTotal = clamp(rawTotal, 0, safeMax);
      const totalPercent = (clampedTotal / safeMax) * 100;
      const scale = rawTotal > safeMax && rawTotal > 0 ? safeMax / rawTotal : 1;
      const hasRemaining = totalPercent < 100;
      const lastVariant = normalized.length > 0 ? normalized[normalized.length - 1].variant : variant;

      return (
        <div
          ref={ref}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={safeMax}
          aria-valuenow={Math.round(clampedTotal * 100) / 100}
          aria-label={ariaLabel}
          data-state={totalPercent >= 100 ? 'complete' : 'determinate'}
          className={cn('relative flex w-full items-center gap-1', heightCls, className)}
          {...props}
        >
          {normalized.map((seg) => {
            const segPercent = ((seg.value * scale) / safeMax) * 100;
            return (
              <div
                key={seg.key}
                data-progress-segment={seg.variant}
                title={seg.label}
                className={cn(
                  'h-full rounded-full transition-[width] duration-300 ease-md-emphasized',
                  FILL_CLASSES[seg.variant] || FILL_CLASSES.primary,
                )}
                style={{ width: `${segPercent}%` }}
              />
            );
          })}

          {hasRemaining && (
            <div
              data-progress-track="remaining"
              className="relative h-full min-w-0 flex-1 rounded-full bg-secondary-container"
            >
              {showStopIndicator && (
                <span
                  aria-hidden="true"
                  data-progress-stop="true"
                  className={cn(
                    'absolute right-0.5 top-1/2 -translate-y-1/2 rounded-full',
                    stopDotSizeCls,
                    STOP_DOT_CLASSES[lastVariant] || STOP_DOT_CLASSES.primary,
                  )}
                />
              )}
            </div>
          )}
        </div>
      );
    }

    const clampedValue = clamp(Number(value), 0, safeMax);
    const percent = (clampedValue / safeMax) * 100;
    const hasActive = percent > 0;
    const hasRemaining = percent < 100;

    return (
      <div
        ref={ref}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-valuenow={Math.round(clampedValue * 100) / 100}
        aria-label={ariaLabel}
        data-state={percent >= 100 ? 'complete' : 'determinate'}
        className={cn('relative flex w-full items-center gap-1', heightCls, className)}
        {...props}
      >
        {hasActive && (
          <div
            data-progress-indicator="true"
            className={cn(
              'h-full rounded-full transition-[width] duration-300 ease-md-emphasized',
              FILL_CLASSES[variant] || FILL_CLASSES.primary,
            )}
            style={{ width: `${percent}%` }}
          />
        )}

        {hasRemaining && (
          <div
            data-progress-track="remaining"
            className="relative h-full min-w-0 flex-1 rounded-full bg-secondary-container"
          >
            {showStopIndicator && (
              <span
                aria-hidden="true"
                data-progress-stop="true"
                className={cn(
                  'absolute right-0.5 top-1/2 -translate-y-1/2 rounded-full',
                  stopDotSizeCls,
                  STOP_DOT_CLASSES[variant] || STOP_DOT_CLASSES.primary,
                )}
              />
            )}
          </div>
        )}
      </div>
    );
  },
);

Progress.displayName = 'Progress';

const LinearProgress = Progress;

export { Progress, LinearProgress };
export default Progress;
