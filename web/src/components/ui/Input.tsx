import React from 'react';
import { cn } from '../../lib/utils';

export type InputVariant = 'outlined' | 'pill';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  variant?: InputVariant;
  invalid?: boolean;
}

/**
 * MD3 Outlined / Pill Text Input.
 * Uses `text-base sm:text-sm` to prevent iOS Safari focus zoom.
 */
const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = 'text', variant = 'outlined', invalid = false, ...props }, ref) => {
    const isInvalid = Boolean(invalid || props['aria-invalid'] === true || props['aria-invalid'] === 'true');

    return (
      <input
        type={type}
        className={cn(
          'flex h-10 w-full px-3.5 py-2 text-base text-on-surface [@media(pointer:fine)]:text-sm',
          'placeholder:text-on-surface-variant/70',
          'transition-[border-color,background-color,box-shadow] duration-150 ease-md-emphasized',
          'focus:outline-none',
          'disabled:cursor-not-allowed disabled:bg-surface-container-highest/60 disabled:opacity-50',
          variant === 'pill'
            ? [
                'h-11 rounded-full border border-transparent bg-surface-container-high px-4',
                'focus:border-primary focus:bg-app-canvas focus:ring-2 focus:ring-primary/20',
              ]
            : [
                'rounded-[8px] border border-outline bg-app-canvas',
                'hover:border-on-surface/70',
                'focus:border-primary focus:ring-2 focus:ring-primary/20',
              ],
          isInvalid && 'border-error hover:border-error focus:border-error focus:ring-error/20',
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);

Input.displayName = 'Input';

export { Input };
export default Input;
