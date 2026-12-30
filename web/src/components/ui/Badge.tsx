import React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils';

const badgeVariants = cva(
  [
    'inline-flex items-center gap-1 rounded-full font-medium leading-none tracking-[0.015em]',
    'whitespace-nowrap select-none',
  ].join(' '),
  {
    variants: {
      variant: {
        // Neutral default — prevents colorful pill proliferation per MD3 discipline
        neutral: 'bg-surface-container-high text-on-surface-variant',
        outlined: 'border border-outline-variant bg-transparent text-on-surface-variant',
        primary: 'bg-primary-container text-on-primary-container',
        success: 'bg-tertiary-container text-on-tertiary-container',
        warning: 'bg-warning-container text-on-warning-container',
        error: 'bg-error-container text-on-error-container',
      },
      size: {
        sm: 'h-5 px-2 text-[11px]',
        md: 'h-6 px-2.5 text-xs',
      },
    },
    defaultVariants: {
      variant: 'neutral',
      size: 'md',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

/**
 * MD3 Badge primitive.
 * Defaults to neutral `surface-container-high`; reserve `primary`/`success`/`warning`/`error`
 * strictly for authentic status or primary emphasis.
 */
const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant = 'neutral', size = 'md', ...props }, ref) => (
    <span
      ref={ref}
      className={cn(badgeVariants({ variant, size }), className)}
      {...props}
    />
  ),
);

Badge.displayName = 'Badge';

export { Badge, badgeVariants };
export default Badge;
