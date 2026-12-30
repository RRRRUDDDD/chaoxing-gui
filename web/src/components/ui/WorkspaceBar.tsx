import React from 'react';
import { cn } from '../../lib/utils';

export interface WorkspaceBarProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
}

/**
 * Unified NotebookLM × MD3 52px sticky full-width workspace bar shared across
 * Companion Workspace (`/companion/*`), Settings Center (`/settings/*`), and Task Monitor (`/monitor/*`).
 */
export const WorkspaceBar = React.forwardRef<HTMLDivElement, WorkspaceBarProps>(
  ({ className, children, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'sticky top-0 z-10 flex min-h-[52px] shrink-0 items-center justify-between gap-2',
        'border-b border-outline-variant/45 bg-[var(--app-canvas-main)]/95 px-3 py-1.5 backdrop-blur-sm sm:px-5',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  ),
);
WorkspaceBar.displayName = 'WorkspaceBar';

export interface WorkspacePillTrackProps extends React.HTMLAttributes<HTMLDivElement> {
  children?: React.ReactNode;
}

/**
 * Soft tonal pill track holding workspace navigation / view switcher tabs.
 */
export const WorkspacePillTrack = React.forwardRef<HTMLDivElement, WorkspacePillTrackProps>(
  ({ className, children, ...props }, ref) => (
    <div
      ref={ref}
      className={cn(
        'no-scrollbar inline-flex max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-full bg-surface-container-low p-1',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  ),
);
WorkspacePillTrack.displayName = 'WorkspacePillTrack';

/**
 * Canonical class names for pill tabs inside `<WorkspacePillTrack />`.
 */
export function workspacePillTabClass(active: boolean, extra?: string): string {
  return cn(
    'md-state-layer inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[13px] [@media(pointer:coarse)]:min-h-[40px]',
    'transition-colors duration-150 ease-md-emphasized',
    active
      ? 'bg-secondary-container font-semibold text-on-secondary-container'
      : 'font-medium text-on-surface-variant hover:text-on-surface',
    extra,
  );
}

export type WorkspaceStatusPillTone = 'neutral' | 'primary' | 'warning';

/**
 * Canonical class names for lightweight right-side status pills inside `<WorkspaceBar />`.
 */
export function workspaceStatusPillClass(
  tone: WorkspaceStatusPillTone = 'neutral',
  extra?: string,
): string {
  return cn(
    'md-state-layer inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium transition-colors',
    tone === 'neutral' && 'bg-surface-container-low text-on-surface-variant hover:text-on-surface',
    tone === 'primary' && 'bg-primary-container/75 text-on-primary-container',
    tone === 'warning' && 'bg-warning-container/90 text-on-warning-container',
    extra,
  );
}

export default WorkspaceBar;
