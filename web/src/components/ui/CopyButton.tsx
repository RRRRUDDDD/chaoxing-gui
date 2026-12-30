import React from 'react';
import { Check, Copy, X } from 'lucide-react';
import { useClipboard } from '../../hooks/useClipboard';
import { cn } from '../../lib/utils';

export type CopyButtonVariant = 'ghost' | 'tonal' | 'outlined' | 'terminal';
export type CopyButtonSize = 'xs' | 'sm' | 'md';

const VARIANT_CLASSES: Record<CopyButtonVariant, string> = {
  ghost: 'bg-transparent text-on-surface-variant hover:text-on-surface',
  tonal: 'bg-surface-container-high text-on-surface',
  outlined: 'border border-outline-variant bg-transparent text-on-surface-variant hover:text-on-surface',
  terminal: 'bg-transparent text-log-muted hover:text-log-fg',
};

const SIZE_CLASSES: Record<CopyButtonSize, string> = {
  xs: 'h-7 px-2 text-xs gap-1 [@media(pointer:coarse)]:min-h-[38px]',
  sm: 'h-8 px-2.5 text-xs gap-1.5 [@media(pointer:coarse)]:min-h-[40px]',
  md: 'h-9 px-3.5 text-[13px] gap-1.5 [@media(pointer:coarse)]:min-h-[42px]',
};

export interface CopyButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onCopy'> {
  text: string | number | null | undefined;
  label?: string;
  copiedLabel?: string;
  iconOnly?: boolean;
  variant?: CopyButtonVariant;
  size?: CopyButtonSize;
  timeout?: number;
  onCopied?: (copiedText: string) => void;
}

/**
 * Explicit one-click copy button with copied feedback and manual fallback UI
 * for non-secure HTTP contexts where clipboard APIs are blocked.
 */
const CopyButton = React.forwardRef<HTMLButtonElement, CopyButtonProps>(
  (
    {
      text,
      label = '复制',
      copiedLabel = '已复制',
      iconOnly = false,
      variant = 'ghost',
      size = 'sm',
      timeout = 1600,
      onCopied,
      className,
      disabled = false,
      ...props
    },
    ref,
  ) => {
    const { copied, copy, fallbackText, clearFallback } = useClipboard({ timeout });
    const hasText = text !== null && text !== undefined && String(text).length > 0;

    const handleClick = async (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (!hasText || disabled) return;
      const ok = await copy(String(text));
      if (ok) onCopied?.(String(text));
    };

    return (
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <button
          ref={ref}
          type="button"
          onClick={handleClick}
          disabled={disabled || !hasText}
          aria-label={copied ? copiedLabel : label}
          className={cn(
            'md-state-layer inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-full font-medium',
            'transition-colors duration-150 ease-md-emphasized',
            'disabled:pointer-events-none disabled:opacity-38',
            VARIANT_CLASSES[variant] || VARIANT_CLASSES.ghost,
            SIZE_CLASSES[size] || SIZE_CLASSES.sm,
            iconOnly && (size === 'xs' ? 'w-7 px-0' : size === 'md' ? 'w-9 px-0' : 'w-8 px-0'),
            className,
          )}
          {...props}
        >
          {copied ? (
            <Check
              className={cn(
                'h-3.5 w-3.5 shrink-0',
                variant === 'terminal' ? 'text-log-success' : 'text-tertiary',
              )}
              aria-hidden="true"
            />
          ) : (
            <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          )}
          {!iconOnly && <span>{copied ? copiedLabel : label}</span>}
        </button>

        {fallbackText !== null && (
          <span
            role="status"
            className="inline-flex items-center gap-1 rounded-[8px] border border-outline-variant bg-surface-container-high px-2 py-0.5 text-xs text-on-surface"
          >
            <input
              type="text"
              readOnly
              value={fallbackText}
              aria-label="请手动复制以下内容"
              onFocus={(e) => e.target.select()}
              className="selectable-content w-28 bg-transparent font-mono text-base text-on-surface focus:outline-none [@media(pointer:fine)]:text-xs"
            />
            <button
              type="button"
              onClick={clearFallback}
              aria-label="关闭手动复制框"
              className="inline-flex h-5 w-5 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        )}
      </span>
    );
  },
);

CopyButton.displayName = 'CopyButton';

export { CopyButton };
export default CopyButton;
