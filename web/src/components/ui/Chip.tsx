import React from 'react';
import { Check, X } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface FilterChipProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  selected?: boolean;
  icon?: React.ReactNode;
}

/**
 * MD3 Filter Chip with smooth checkmark reveal on selection and `.md-state-layer`.
 */
const FilterChip = React.forwardRef<HTMLButtonElement, FilterChipProps>(
  (
    {
      className,
      selected = false,
      disabled = false,
      icon = null,
      children,
      onClick,
      ...props
    },
    ref,
  ) => (
    <button
      ref={ref}
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'md-state-layer inline-flex h-8 select-none items-center justify-center gap-1.5 rounded-[8px] px-3 text-[13px] font-medium leading-none [@media(pointer:coarse)]:min-h-[40px]',
        'transition-[background-color,color,border-color,padding] duration-150 ease-md-emphasized',
        'disabled:pointer-events-none disabled:opacity-38',
        selected
          ? 'border border-transparent bg-secondary-container pl-2.5 text-on-secondary-container'
          : 'border border-outline bg-transparent text-on-surface-variant hover:text-on-surface',
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex items-center justify-center overflow-hidden transition-[width,opacity,transform] duration-150 ease-md-emphasized',
          selected ? 'w-3.5 scale-100 opacity-100' : 'w-0 scale-75 opacity-0',
        )}
      >
        <Check className="h-3.5 w-3.5 shrink-0 stroke-[2.25]" />
      </span>
      {!selected && icon && (
        <span aria-hidden="true" className="inline-flex shrink-0 items-center text-current">
          {icon}
        </span>
      )}
      <span>{children}</span>
    </button>
  ),
);
FilterChip.displayName = 'FilterChip';

export interface SourceChipProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'onClick'> {
  icon?: React.ReactNode;
  onRemove?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  removeLabel?: string;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
}

/**
 * NotebookLM / MD3 Source (Input) Chip displaying attached context with optional remove action.
 */
const SourceChip = React.forwardRef<HTMLSpanElement, SourceChipProps>(
  (
    {
      className,
      icon = null,
      children,
      onRemove,
      removeLabel = '移除来源',
      onClick,
      disabled = false,
      ...props
    },
    ref,
  ) => {
    const isClickable = typeof onClick === 'function' && !disabled;

    return (
      <span
        ref={ref}
        className={cn(
          'inline-flex h-8 max-w-full items-center gap-1.5 rounded-[8px] bg-surface-container-high px-2.5 text-xs font-medium text-on-surface',
          disabled && 'opacity-38',
          className,
        )}
        {...props}
      >
        {icon && (
          <span aria-hidden="true" className="inline-flex shrink-0 items-center text-on-surface-variant">
            {icon}
          </span>
        )}

        {isClickable ? (
          <button
            type="button"
            disabled={disabled}
            onClick={onClick}
            className="md-state-layer min-w-0 truncate rounded-[4px] px-0.5 text-left text-current focus-visible:outline-none"
          >
            {children}
          </button>
        ) : (
          <span className="min-w-0 truncate">{children}</span>
        )}

        {typeof onRemove === 'function' && (
          <button
            type="button"
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              onRemove(event);
            }}
            aria-label={removeLabel}
            className={cn(
              'md-state-layer -mr-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
              'text-on-surface-variant hover:text-on-surface',
              'disabled:pointer-events-none',
            )}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </span>
    );
  },
);
SourceChip.displayName = 'SourceChip';

export type ChipProps =
  | ({ variant?: 'filter' } & FilterChipProps)
  | ({ variant: 'source' } & SourceChipProps);

/**
 * Unified Chip alias: renders `SourceChip` when `variant="source"`, otherwise `FilterChip`.
 */
const Chip = React.forwardRef<HTMLButtonElement | HTMLSpanElement, ChipProps>((props, ref) => {
  if (props.variant === 'source') {
    const { variant: _variant, ...sourceProps } = props;
    void _variant;
    return <SourceChip ref={ref as React.Ref<HTMLSpanElement>} {...sourceProps} />;
  }
  const { variant: _variant, ...filterProps } = props;
  void _variant;
  return <FilterChip ref={ref as React.Ref<HTMLButtonElement>} {...filterProps} />;
});
Chip.displayName = 'Chip';

export { Chip, FilterChip, SourceChip };
export default Chip;
