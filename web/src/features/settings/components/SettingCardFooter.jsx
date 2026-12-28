import { cn } from '../../../lib/utils';

/**
 * Uniform Settings Card Footer Strip:
 * - Left: muted metadata / scope hint
 * - Right: grouped action button pills
 *
 * Props:
 * - meta?: ReactNode
 * - actions?: ReactNode
 * - className?: string
 */
export function SettingCardFooter({
  meta,
  actions,
  className,
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-3 border-t border-outline-variant/50 pt-3.5 text-xs text-on-surface-variant',
        className,
      )}
    >
      <div className="min-w-0">{meta}</div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </div>
  );
}

export default SettingCardFooter;
