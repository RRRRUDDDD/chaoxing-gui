import { ArrowRight, type LucideIcon } from 'lucide-react';
import { cn } from '../../../lib/utils';

export type PipelineStepTone = 'primary' | 'tertiary' | 'warning' | 'error' | 'muted';

export interface PipelineStep {
  id: string;
  label: string;
  detail?: string;
  icon?: LucideIcon;
  tone?: PipelineStepTone;
}

export interface PipelineFlowBarProps {
  steps?: PipelineStep[];
  ariaLabel?: string;
  className?: string;
}

const STEP_TONE_CLASSES: Readonly<Record<PipelineStepTone, string>> = Object.freeze({
  primary: 'bg-primary-container text-on-primary-container',
  tertiary: 'bg-tertiary-container text-on-tertiary-container',
  warning: 'bg-warning-container text-on-warning-container',
  error: 'bg-error-container text-on-error-container',
  muted: 'bg-app-canvas/80 text-on-surface-variant',
});

/**
 * Live Pipeline Flow Bar rendered inside an L3a recessed container (`bg-surface-container`).
 */
export function PipelineFlowBar({
  steps = [],
  ariaLabel = '当前查题链路',
  className,
}: PipelineFlowBarProps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;

  return (
    <div
      role="list"
      aria-label={ariaLabel}
      className={cn(
        'flex flex-wrap items-center gap-2 rounded-[14px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5',
        className,
      )}
    >
      {steps.map((step, index) => {
        const StepIcon = step.icon;
        const toneClass = (step.tone && STEP_TONE_CLASSES[step.tone]) || STEP_TONE_CLASSES.muted;

        return (
          <div
            key={step.id}
            role="listitem"
            className="inline-flex items-center gap-2"
          >
            {index > 0 && (
              <ArrowRight
                className="h-3.5 w-3.5 shrink-0 text-on-surface-variant/60"
                aria-hidden="true"
              />
            )}
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium leading-none tnum',
                toneClass,
              )}
            >
              {StepIcon && (
                <StepIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{step.label}</span>
              {step.detail && (
                <span className="opacity-80">· {step.detail}</span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export default PipelineFlowBar;
