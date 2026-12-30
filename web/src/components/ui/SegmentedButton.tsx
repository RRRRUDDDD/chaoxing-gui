import React from 'react';
import { Check } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface SegmentedButtonOption<T extends string | number = string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

interface SegmentedButtonBaseProps<T extends string | number>
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'onChange'> {
  options?: SegmentedButtonOption<T>[];
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  disabled?: boolean;
  showCheckIcon?: boolean;
  ariaLabel?: string;
}

export interface SingleSegmentedButtonProps<T extends string | number = string>
  extends SegmentedButtonBaseProps<T> {
  multiple?: false;
  value?: T | null;
  onChange?: (value: T) => void;
  onValueChange?: (value: T) => void;
}

export interface MultiSegmentedButtonProps<T extends string | number = string>
  extends SegmentedButtonBaseProps<T> {
  multiple: true;
  value?: T[];
  onChange?: (value: T[]) => void;
  onValueChange?: (value: T[]) => void;
}

export type SegmentedButtonProps<T extends string | number = string> =
  | SingleSegmentedButtonProps<T>
  | MultiSegmentedButtonProps<T>;

/**
 * MD3 Full-Pill Segmented Button supporting single-select (`radiogroup`) and multi-select (`group`).
 * Selected segment fills with `secondary-container` and reveals a leading checkmark icon.
 */
function SegmentedButtonInner<T extends string | number = string>(
  props: SegmentedButtonProps<T>,
  ref: React.ForwardedRef<HTMLDivElement>,
) {
  const {
    options = [],
    value,
    onChange,
    onValueChange,
    multiple = false,
    size = 'md',
    fullWidth = false,
    disabled = false,
    showCheckIcon = true,
    ariaLabel,
    className,
    ...restProps
  } = props;

  const isSelected = (optValue: T): boolean => {
    if (multiple) {
      return Array.isArray(value) && value.includes(optValue);
    }
    return value === optValue;
  };

  const handleSelect = (optValue: T) => {
    if (disabled) return;
    if (props.multiple) {
      const current = Array.isArray(props.value) ? props.value : [];
      const exists = current.includes(optValue);
      const next = exists ? current.filter((v) => v !== optValue) : [...current, optValue];
      props.onChange?.(next);
      props.onValueChange?.(next);
      return;
    }
    if (props.value !== optValue) {
      props.onChange?.(optValue);
      props.onValueChange?.(optValue);
    }
  };

  // Mark destructured callbacks as used when accessed via narrowed `props`
  void onChange;
  void onValueChange;

  return (
    <div
      ref={ref}
      role={multiple ? 'group' : 'radiogroup'}
      aria-label={ariaLabel}
      className={cn(
        'no-scrollbar inline-flex max-w-full overflow-x-auto rounded-full border border-outline bg-transparent divide-x divide-outline',
        fullWidth && 'flex w-full',
        className,
      )}
      {...restProps}
    >
      {options.map((opt) => {
        const selected = isSelected(opt.value);
        const itemDisabled = Boolean(disabled || opt.disabled);

        return (
          <button
            key={String(opt.value)}
            type="button"
            role={multiple ? undefined : 'radio'}
            aria-checked={multiple ? undefined : selected}
            aria-pressed={multiple ? selected : undefined}
            disabled={itemDisabled}
            onClick={() => handleSelect(opt.value)}
            className={cn(
              'md-state-layer inline-flex select-none items-center justify-center gap-1.5 font-medium leading-none',
              'transition-[background-color,color] duration-150 ease-md-emphasized',
              'disabled:pointer-events-none disabled:opacity-38',
              fullWidth ? 'min-w-fit flex-1' : 'shrink-0',
              size === 'sm'
                ? 'h-8 px-3 text-xs [@media(pointer:coarse)]:min-h-[40px]'
                : 'h-10 px-4 text-[13px] [@media(pointer:coarse)]:min-h-[42px]',
              selected
                ? 'bg-secondary-container text-on-secondary-container'
                : 'bg-transparent text-on-surface-variant hover:text-on-surface',
            )}
          >
            {showCheckIcon && selected && (
              <Check className="h-3.5 w-3.5 shrink-0 stroke-[2.25]" aria-hidden="true" />
            )}
            {opt.icon && (!showCheckIcon || !selected) && (
              <span aria-hidden="true" className="inline-flex shrink-0 items-center">
                {opt.icon}
              </span>
            )}
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

const SegmentedButton = React.forwardRef(SegmentedButtonInner) as (<
  T extends string | number = string,
>(
  props: SegmentedButtonProps<T> & { ref?: React.ForwardedRef<HTMLDivElement> },
) => React.ReactElement | null) & { displayName?: string };

SegmentedButton.displayName = 'SegmentedButton';

export { SegmentedButton };
export default SegmentedButton;
