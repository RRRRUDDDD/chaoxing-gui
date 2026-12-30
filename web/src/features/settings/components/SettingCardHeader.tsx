import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../../lib/utils';

export type SettingCardHeaderTone = 'primary' | 'secondary' | 'tertiary' | 'warning' | 'neutral';

const TONE_CLASSES: Readonly<Record<SettingCardHeaderTone, string>> = Object.freeze({
  primary: 'bg-primary-container text-on-primary-container',
  secondary: 'bg-secondary-container text-on-secondary-container',
  tertiary: 'bg-tertiary-container text-on-tertiary-container',
  warning: 'bg-warning-container text-on-warning-container',
  neutral: 'bg-surface-container text-on-surface-variant',
});

export interface SettingCardHeaderProps {
  icon?: LucideIcon;
  tone?: SettingCardHeaderTone;
  title: string;
  description?: string;
  badge?: ReactNode;
  action?: ReactNode;
  className?: string;
}

/**
 * Unified Settings Card Header:
 * - Left: 40x40 rounded-[12px] tonal icon badge + title + optional inline badge(s) + muted description
 * - Right: optional action slot (Switch, Button, etc.)
 */
export function SettingCardHeader({
  icon: Icon,
  tone = 'secondary',
  title,
  description,
  badge,
  action,
  className,
}: SettingCardHeaderProps) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-start gap-3">
        {Icon && (
          <div
            className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]',
              TONE_CLASSES[tone] || TONE_CLASSES.secondary,
            )}
          >
            <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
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
