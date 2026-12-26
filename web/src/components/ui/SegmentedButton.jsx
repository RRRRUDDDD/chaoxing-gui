import React from 'react';
import { Check } from 'lucide-react';
import { cn } from '../../lib/utils';

/**
 * MD3 Full-Pill Segmented Button supporting single-select (`radiogroup`) and multi-select (`group`).
 * Selected segment fills with `secondary-container` and reveals a leading checkmark icon.
 */
const SegmentedButton = React.forwardRef(
  (
    {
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
      ...props
    },
    ref,
  ) => {
    const emitChange = (next) => {
      onChange?.(next);
      onValueChange?.(next);
    };

    const isSelected = (optValue) => {
      if (multiple) {
        return Array.isArray(value) && value.includes(optValue);
      }
      return value === optValue;
    };

    const handleSelect = (optValue) => {
      if (disabled) return;
      if (multiple) {
        const current = Array.isArray(value) ? value : [];
        const exists = current.includes(optValue);
        const next = exists ? current.filter((v) => v !== optValue) : [...current, optValue];
        emitChange(next);
        return;
      }
      if (value !== optValue) {
        emitChange(optValue);
      }
    };

    return (
      <div
        ref={ref}
        role={multiple ? 'group' : 'radiogroup'}
        aria-label={ariaLabel}
        className={cn(
          'inline-flex overflow-hidden rounded-full border border-outline bg-transparent divide-x divide-outline',
          fullWidth && 'flex w-full',
          className,
        )}
        {...props}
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
                fullWidth ? 'flex-1' : 'shrink-0',
                size === 'sm' ? 'h-8 px-3 text-xs' : 'h-10 px-4 text-[13px]',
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
  },
);

SegmentedButton.displayName = 'SegmentedButton';

export { SegmentedButton };
export default SegmentedButton;
