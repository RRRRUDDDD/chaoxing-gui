import React from 'react';
import { cn } from '../../lib/utils';

export interface EmptyStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  icon?: React.ComponentType<{ className?: string }> | React.ReactElement | null;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  secondaryAction?: React.ReactNode;
  compact?: boolean;
}

/**
 * Clean MD3 Empty State component (0 Emoji, monochrome Lucide icon slot + concise guidance + actions).
 */
const EmptyState = React.forwardRef<HTMLDivElement, EmptyStateProps>(
  (
    {
      icon: Icon = null,
      title,
      description,
      action = null,
      secondaryAction = null,
      compact = false,
      className,
      ...props
    },
    ref,
  ) => (
    <div
      ref={ref}
      className={cn(
        'flex flex-col items-center justify-center text-center',
        compact ? 'gap-2.5 px-4 py-8' : 'gap-3 px-6 py-12',
        className,
      )}
      {...props}
    >
      {Icon && (
        <div
          aria-hidden="true"
          className={cn(
            'flex items-center justify-center rounded-[16px] bg-surface-container-high text-on-surface-variant',
            compact ? 'h-10 w-10' : 'h-12 w-12',
          )}
        >
          {React.isValidElement(Icon)
            ? Icon
            : React.createElement(Icon as React.ComponentType<{ className?: string }>, {
                className: compact ? 'h-5 w-5' : 'h-6 w-6',
              })}
        </div>
      )}

      {title && (
        <h3
          className={cn(
            'font-semibold text-on-surface',
            compact ? 'text-sm' : 'text-[15px]',
          )}
        >
          {title}
        </h3>
      )}

      {description && (
        <p className="max-w-md text-[13.5px] leading-relaxed text-on-surface-variant">
          {description}
        </p>
      )}

      {(action || secondaryAction) && (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  ),
);

EmptyState.displayName = 'EmptyState';

export { EmptyState };
export default EmptyState;
