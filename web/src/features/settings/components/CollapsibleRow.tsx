import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../../components/ui';
import { cn } from '../../../lib/utils';

export type CollapsibleSummaryTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error';

const SUMMARY_TONE_CLASSES: Readonly<Record<CollapsibleSummaryTone, string>> = Object.freeze({
  neutral: 'text-on-surface-variant',
  primary: 'text-primary',
  success: 'text-tertiary',
  warning: 'text-warning',
  error: 'text-error',
});

export interface CollapsibleRowProps {
  title: string;
  summary?: ReactNode;
  summaryTone?: CollapsibleSummaryTone;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  headerExtra?: ReactNode;
  testId?: string;
  className?: string;
  children: ReactNode;
}

/**
 * Progressive-disclosure Settings Accordion Row built on Radix Collapsible.
 *
 * Surface: L3a recessed container (`bg-surface-container`) safe inside L2 `bg-app-card-tonal`
 * in both light and dark modes.
 *
 * HTML Validity (Guardrail #3): `headerExtra` (e.g. CopyButton) is rendered as a flex sibling
 * beside `<CollapsibleTrigger className="flex-1 ...">`, never nested inside the trigger `<button>`.
 */
export function CollapsibleRow({
  title,
  summary,
  summaryTone = 'neutral',
  defaultOpen = false,
  open,
  onOpenChange,
  headerExtra,
  testId,
  className,
  children,
}: CollapsibleRowProps) {
  const collapsibleProps = open !== undefined
    ? { open, onOpenChange }
    : { defaultOpen, onOpenChange };

  return (
    <Collapsible
      {...collapsibleProps}
      data-testid={testId}
      className={cn(
        'overflow-hidden rounded-[14px] border border-outline-variant/50 bg-surface-container',
        className,
      )}
    >
      <div className="flex items-center">
        <CollapsibleTrigger
          type="button"
          className="md-state-layer group flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-3 px-4 py-2.5 text-left"
        >
          <span className="flex min-w-0 items-center gap-2">
            <ChevronRight
              className="h-4 w-4 shrink-0 text-on-surface-variant transition-transform duration-150 ease-md-emphasized group-data-[state=open]:rotate-90"
              aria-hidden="true"
            />
            <span className="truncate text-[13px] font-medium text-on-surface">
              {title}
            </span>
          </span>

          {summary !== undefined && summary !== null && summary !== '' && (
            <span
              className={cn(
                'min-w-0 truncate text-xs tnum',
                SUMMARY_TONE_CLASSES[summaryTone] || SUMMARY_TONE_CLASSES.neutral,
              )}
            >
              {summary}
            </span>
          )}
        </CollapsibleTrigger>

        {headerExtra && (
          <div className="flex shrink-0 items-center pr-3">
            {headerExtra}
          </div>
        )}
      </div>

      <CollapsibleContent className="space-y-4 border-t border-outline-variant/50 p-4">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

export default CollapsibleRow;
