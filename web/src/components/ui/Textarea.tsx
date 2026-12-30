import React from 'react';
import { cn } from '../../lib/utils';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
}

/**
 * MD3 Outlined Multiline Textarea.
 * Uses `text-base sm:text-sm` to prevent iOS Safari focus zoom.
 */
const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, invalid = false, ...props }, ref) => {
    const isInvalid = Boolean(invalid || props['aria-invalid'] === true || props['aria-invalid'] === 'true');

    return (
      <textarea
        ref={ref}
        className={cn(
          'selectable-content flex w-full rounded-[8px] border border-outline bg-app-canvas px-3.5 py-2.5 text-base text-on-surface [@media(pointer:fine)]:text-sm',
          'placeholder:text-on-surface-variant/70',
          'transition-[border-color,box-shadow] duration-150 ease-md-emphasized',
          'hover:border-on-surface/70',
          'focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20',
          'disabled:cursor-not-allowed disabled:bg-surface-container-highest/60 disabled:opacity-50',
          isInvalid && 'border-error hover:border-error focus:border-error focus:ring-error/20',
          className,
        )}
        {...props}
      />
    );
  },
);

Textarea.displayName = 'Textarea';

export { Textarea };
export default Textarea;
