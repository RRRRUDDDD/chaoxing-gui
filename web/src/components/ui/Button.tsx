import React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '../../lib/utils';

const buttonVariants = cva(
  [
    'md-state-layer inline-flex select-none items-center justify-center gap-2',
    'rounded-full font-medium leading-none tracking-[0.01em]',
    'transition-[background-color,color,border-color,box-shadow,opacity] duration-150 ease-md-emphasized',
    'disabled:pointer-events-none disabled:opacity-38',
    'aria-disabled:pointer-events-none aria-disabled:opacity-38',
  ].join(' '),
  {
    variants: {
      variant: {
        // MD3 5 core variants + error tonal/filled
        filled: 'bg-primary text-on-primary',
        tonal: 'bg-secondary-container text-on-secondary-container',
        outlined: 'border border-outline bg-transparent text-primary',
        text: 'bg-transparent text-primary',
        fab: 'rounded-[16px] bg-primary-container text-on-primary-container shadow-md-1',
        error: 'bg-error text-on-error',
        'error-tonal': 'bg-error-container text-on-error-container',

        // Backward-compatible legacy aliases
        default: 'bg-primary text-on-primary',
        primary: 'bg-primary text-on-primary',
        secondary: 'bg-secondary-container text-on-secondary-container',
        subtle: 'bg-secondary-container text-on-secondary-container',
        soft: 'bg-surface-container-high text-on-surface',
        outline: 'border border-outline bg-transparent text-on-surface',
        ghost: 'bg-transparent text-on-surface-variant',
        danger: 'bg-error text-on-error',
        destructive: 'bg-error text-on-error',
      },
      size: {
        default: 'h-10 px-5 text-[13.5px] sm:text-[13px] [@media(pointer:coarse)]:min-h-[42px]',
        md: 'h-10 px-5 text-[13.5px] sm:text-[13px] [@media(pointer:coarse)]:min-h-[42px]',
        sm: 'h-8 px-3.5 text-[13px] [@media(pointer:coarse)]:min-h-[40px]',
        lg: 'h-11 px-6 text-sm [@media(pointer:coarse)]:min-h-[44px]',
        icon: 'h-9 w-9 p-0 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10',
        'icon-sm': 'h-8 w-8 p-0 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10',
        fab: 'h-14 px-5 text-sm',
      },
    },
    defaultVariants: {
      variant: 'filled',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

/**
 * MD3 Button primitive supporting 5 MD3 tiers (`filled`, `tonal`, `outlined`, `text`, `fab`),
 * error variants, legacy variant aliases, `asChild` Slot composition, and width-preserving `loading` state.
 */
const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = 'default',
      size = 'default',
      asChild = false,
      loading = false,
      disabled,
      children,
      ...props
    },
    ref,
  ) => {
    const resolvedSize = variant === 'fab' && size === 'default' ? 'fab' : size;
    const isDisabled = Boolean(disabled || loading);

    if (asChild) {
      return (
        <Slot
          ref={ref}
          aria-disabled={isDisabled || undefined}
          aria-busy={loading || undefined}
          className={cn(buttonVariants({ variant, size: resolvedSize }), className)}
          {...props}
        >
          {children}
        </Slot>
      );
    }

    return (
      <button
        ref={ref}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        className={cn(buttonVariants({ variant, size: resolvedSize }), className)}
        {...props}
      >
        {loading ? (
          <>
            <span className="invisible inline-flex items-center justify-center gap-2">
              {children}
            </span>
            <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            </span>
          </>
        ) : (
          children
        )}
      </button>
    );
  },
);

Button.displayName = 'Button';

export { Button, buttonVariants };
export default Button;
