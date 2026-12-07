import { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import Button from './Button';

function normalizeReadSeconds(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.ceil(num);
}

function ConfirmDialogModal({
  title,
  message,
  confirmLabel,
  cancelLabel,
  initialSeconds,
  variant,
  onConfirm,
  onCancel,
}) {
  const [remaining, setRemaining] = useState(initialSeconds);
  const dialogRef = useRef(null);
  const cancelBtnRef = useRef(null);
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
    cancelBtnRef.current?.focus();
    return () => {
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  const locked = remaining > 0;
  const confirmVariant = variant === 'danger' ? 'destructive' : 'default';
  const Icon = variant === 'danger' ? ShieldAlert : AlertTriangle;
  const iconCls = variant === 'danger' ? 'text-danger bg-danger/10' : 'text-warning-ink bg-warning/15';

  const handleConfirm = () => {
    if (locked) return;
    onConfirm?.();
  };

  const handleCancel = () => {
    onCancel?.();
  };

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      handleCancel();
      return;
    }
    if (event.key !== 'Tab' || !dialogRef.current) return;
    const focusable = [
      ...dialogRef.current.querySelectorAll('button, input, a[href], select, textarea, [tabindex]:not([tabindex="-1"])'),
    ].filter((node) => !node.disabled);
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4 backdrop-blur-[1px] animate-fade-in"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) handleCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onKeyDown={handleKeyDown}
        className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-lift animate-pop-in"
      >
        <div className="flex items-start gap-3">
          <div className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${iconCls}`}>
            <Icon className="h-4.5 w-4.5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-base font-semibold leading-snug text-ink">
              {title}
            </h2>
            <div id={descId} className="mt-2 whitespace-pre-line text-sm leading-relaxed text-body">
              {message}
            </div>
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2.5 border-t border-line pt-4">
          <Button
            ref={cancelBtnRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={handleCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={confirmVariant}
            size="sm"
            disabled={locked}
            onClick={handleConfirm}
            className="tnum"
          >
            {locked ? `${confirmLabel}（${remaining}s）` : confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export default function ConfirmDialog({
  open,
  title = '请确认操作',
  message,
  confirmLabel = '确认',
  cancelLabel = '取消',
  readSeconds = 0,
  variant = 'warning',
  onConfirm,
  onCancel,
}) {
  if (!open) return null;
  const initialSeconds = normalizeReadSeconds(readSeconds);
  return (
    <ConfirmDialogModal
      key={initialSeconds}
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      initialSeconds={initialSeconds}
      variant={variant}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
