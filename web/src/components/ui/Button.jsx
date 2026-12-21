import React from 'react';
import { cn } from '../../lib/utils';

/** 标准按钮：品牌蓝主按钮、语义表面次按钮、柔和辅助按钮 */
const Button = React.forwardRef(({ className, variant = 'default', size = 'default', children, ...props }, ref) => {
  const variantStyles = {
    default: 'bg-brand text-white hover:bg-brand-dark shadow-xs',
    primary: 'bg-brand text-white hover:bg-brand-dark shadow-xs',
    destructive: 'bg-danger text-white hover:bg-danger/90 shadow-xs',
    danger: 'bg-danger text-white hover:bg-danger/90 shadow-xs',
    outline: 'border border-line bg-surface text-ink hover:bg-soft hover:border-faint/40 shadow-xs',
    soft: 'bg-soft text-ink hover:bg-line/70',
    ghost: 'text-body hover:bg-soft hover:text-ink',
  };

  const sizeStyles = {
    default: 'h-10 px-4',
    sm: 'h-8 px-3 text-[13px]',
    lg: 'h-11 px-6 text-[15px]',
    icon: 'h-9 w-9',
  };

  return (
    <button
      className={cn(
        'inline-flex select-none items-center justify-center gap-2 rounded-lg text-sm font-medium',
        'transition-colors duration-150 ease-out',
        'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20',
        'disabled:pointer-events-none disabled:opacity-45',
        variantStyles[variant],
        sizeStyles[size],
        className
      )}
      ref={ref}
      {...props}
    >
      {children}
    </button>
  );
});

Button.displayName = 'Button';

export default Button;
