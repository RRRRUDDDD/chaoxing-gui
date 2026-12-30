import type React from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import { useRegisterBackHandler } from '../../lib/backHandler';
import Button from './Button';

export type ConfirmDialogVariant = 'warning' | 'danger';

export interface ConfirmDialogProps {
  open: boolean;
  title?: React.ReactNode;
  message?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  readSeconds?: number;
  countdownSeconds?: number;
  variant?: ConfirmDialogVariant;
  loading?: boolean;
  extraOption?: React.ReactNode;
  onConfirm?: () => void;
  onCancel?: () => void;
}

interface ConfirmDialogModalProps {
  title: React.ReactNode;
  message?: React.ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  initialSeconds: number;
  variant: ConfirmDialogVariant;
  loading: boolean;
  extraOption: React.ReactNode;
  onConfirm?: () => void;
  onCancel?: () => void;
}

function normalizeReadSeconds(value: number | undefined): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.ceil(num);
}

function isFocusableEnabled(node: HTMLElement): boolean {
  return !('disabled' in node && Boolean((node as HTMLButtonElement).disabled));
}

function ConfirmDialogModal({
  title,
  message,
  confirmLabel,
  cancelLabel,
  initialSeconds,
  variant,
  loading,
  extraOption,
  onConfirm,
  onCancel,
}: ConfirmDialogModalProps) {
  const [remaining, setRemaining] = useState(initialSeconds);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (initialSeconds <= 0) return undefined;

    const deadline = Date.now() + initialSeconds * 1000;
    const timer = setInterval(() => {
      const next = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(next);
      if (next <= 0) {
        clearInterval(timer);
      }
    }, 250);

    return () => {
      clearInterval(timer);
    };
  }, [initialSeconds]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    cancelBtnRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  const locked = remaining > 0;
  const confirmVariant = variant === 'danger' ? 'error' : 'filled';
  const Icon = variant === 'danger' ? ShieldAlert : AlertTriangle;
  const iconCls = variant === 'danger'
    ? 'bg-error-container text-on-error-container'
    : 'bg-warning-container text-on-warning-container';

  const handleConfirm = () => {
    if (locked || loading) return;
    onConfirm?.();
  };

  const handleCancel = useCallback(() => {
    if (loading) return;
    onCancel?.();
  }, [loading, onCancel]);

  useRegisterBackHandler(true, () => {
    handleCancel();
    return true;
  });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCancel();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button, input, a[href], select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(isFocusableEnabled);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialogRef.current.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleCancel]);

  const modalNode = (
    <div
      role="presentation"
      className="fixed inset-0 z-[68] flex items-center justify-center bg-md-scrim px-4 py-4 animate-fade-in"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={message ? descId : undefined}
        className="max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-[28px] bg-surface-container-high p-6 text-on-surface shadow-md-3 animate-pop-in"
      >
        <div className="flex items-start gap-3.5">
          <div className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-[16px] ${iconCls}`}>
            <Icon className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[18px] font-semibold leading-snug text-on-surface">
              {title}
            </h2>
            {message && (
              <div id={descId} className="mt-2 whitespace-pre-line text-sm leading-relaxed text-on-surface-variant">
                {message}
              </div>
            )}
            {extraOption && <div className="mt-3">{extraOption}</div>}
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2 pt-2">
          <Button
            ref={cancelBtnRef}
            type="button"
            variant="text"
            size="sm"
            disabled={loading}
            onClick={handleCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={confirmVariant}
            size="sm"
            disabled={locked || loading}
            onClick={handleConfirm}
            className="tnum"
          >
            {loading ? '处理中...' : locked ? `${confirmLabel}（${remaining}s）` : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}

/**
 * MD3 Confirmation Dialog with optional read-lock countdown (`readSeconds` / `countdownSeconds`),
 * danger/warning semantic tiers, and focus-trap management.
 */
export function ConfirmDialog({
  open,
  title = '请确认操作',
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  readSeconds = 0,
  countdownSeconds,
  variant = 'warning',
  loading = false,
  extraOption = null,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  if (!open) return null;
  const initialSeconds = normalizeReadSeconds(countdownSeconds ?? readSeconds);
  return (
    <ConfirmDialogModal
      key={initialSeconds}
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      initialSeconds={initialSeconds}
      variant={variant}
      loading={loading}
      extraOption={extraOption}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export default ConfirmDialog;
