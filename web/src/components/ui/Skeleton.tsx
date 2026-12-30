import React from 'react';
import { cn } from '../../lib/utils';

export type SkeletonRounded = 'sm' | 'md' | 'lg' | 'full';

export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  rounded?: SkeletonRounded;
}

/**
 * Structured MD3 Skeleton block using calm tonal `surface-container-high` without harsh pulsing or glow.
 */
const Skeleton = React.forwardRef<HTMLDivElement, SkeletonProps>(
  ({ className, rounded = 'md', ...props }, ref) => {
    const radiusClass =
      rounded === 'full'
        ? 'rounded-full'
        : rounded === 'lg'
          ? 'rounded-[16px]'
          : rounded === 'sm'
            ? 'rounded-[8px]'
            : 'rounded-[12px]';

    return (
      <div
        ref={ref}
        aria-hidden="true"
        className={cn('bg-surface-container-high/90', radiusClass, className)}
        {...props}
      />
    );
  },
);
Skeleton.displayName = 'Skeleton';

export interface SkeletonTextProps {
  lines?: number;
  className?: string;
}

/**
 * Multi-line structured text skeleton.
 */
function SkeletonText({ lines = 3, className }: SkeletonTextProps) {
  return (
    <div aria-hidden="true" className={cn('space-y-2', className)}>
      {Array.from({ length: Math.max(1, lines) }).map((_, idx) => (
        <Skeleton
          key={idx}
          rounded="sm"
          className={cn('h-3.5', idx === lines - 1 && lines > 1 ? 'w-3/5' : 'w-full')}
        />
      ))}
    </div>
  );
}

export interface SkeletonCardProps {
  className?: string;
}

/**
 * Card-shaped tonal skeleton matching MD3 `16px` surface cards.
 */
function SkeletonCard({ className }: SkeletonCardProps) {
  return (
    <div
      aria-hidden="true"
      className={cn('space-y-3 rounded-[16px] bg-app-card-tonal p-5', className)}
    >
      <div className="flex items-center gap-3">
        <Skeleton rounded="full" className="h-9 w-9 shrink-0" />
        <div className="flex-1 space-y-2">
          <Skeleton rounded="sm" className="h-4 w-2/5" />
          <Skeleton rounded="sm" className="h-3 w-3/5" />
        </div>
      </div>
      <SkeletonText lines={2} />
    </div>
  );
}

export { Skeleton, SkeletonText, SkeletonCard };
export default Skeleton;
