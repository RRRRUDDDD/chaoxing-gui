import { cn } from '../../../lib/utils';

const TONE_CLASSES = Object.freeze({
  primary: 'bg-primary-container text-on-primary-container',
  secondary: 'bg-secondary-container text-on-secondary-container',
  tertiary: 'bg-tertiary-container text-on-tertiary-container',
  warning: 'bg-warning-container text-on-warning-container',
  neutral: 'bg-surface-container text-on-surface-variant',
});

/**
 * Unified Settings Card Header:
 * - Left: 40x40 rounded-[12px] tonal icon badge + title + optional inline badge(s) + muted description
 * - Right: optional action slot (Switch, Button, etc.)
 *
 * Props:
 * - icon: LucideIconComponent (required)
 * - tone?: 'primary' | 'secondary' | 'tertiary' | 'warning' | 'neutral' (default: 'secondary')
 * - title: string (required)
 * - description?: string
 * - badge?: ReactNode
 * - action?: ReactNode
 * - className?: string
 */
export function SettingCardHeader({
  icon: Icon,
  tone = 'secondary',
  title,
  description,
  badge,
  action,
  className,
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-start gap-3">
        {Icon && (
          <div
            className={cn(
              'flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px]',
              TONE_CLASSES[tone] || TONE_CLASSES.secondary,
            )}
          >
            <Icon className="h-5 w-5" aria-hidden="true" />
          </div>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[15px] font-semibold leading-snug text-on-surface">
              {title}
            </h3>
            {badge}
          </div>
          {description && (
            <p className="mt-0.5 text-xs leading-relaxed text-on-surface-variant">
              {description}
            </p>
          )}
        </div>
      </div>

      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export default SettingCardHeader;
