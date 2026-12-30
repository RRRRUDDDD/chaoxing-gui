import type React from 'react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Minimize2, PanelBottomClose, Power, type LucideIcon } from 'lucide-react';
import Button from './ui/Button';
import { isAndroidShell } from '../lib/androidBridge';
import { desktopBridge, isTauriDesktop } from '../lib/desktopBridge';
import { selectIsRunning, useTaskStore } from '../stores/useTaskStore';

export type CloseChoiceAction = 'minimize' | 'tray' | 'exit' | 'cancel';

interface CloseChoiceOption {
  action: Exclude<CloseChoiceAction, 'cancel'>;
  label: string;
  icon: LucideIcon;
}

const CHOICES: CloseChoiceOption[] = [
  { action: 'minimize', label: '最小化', icon: Minimize2 },
  { action: 'tray', label: '最小化到托盘', icon: PanelBottomClose },
  { action: 'exit', label: '退出程序', icon: Power },
];

function isFocusableEnabled(node: HTMLElement): boolean {
  return !('disabled' in node && Boolean((node as HTMLButtonElement).disabled));
}

export function CloseChoiceDialog() {
  const [promptId, setPromptId] = useState<number | null>(null);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const isRunning = useTaskStore(selectIsRunning);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    desktopBridge.onCloseRequested(async (id: number) => {
      try {
        // The host exits by itself unless the prompt is acknowledged in time.
        if (!disposed && await desktopBridge.closePromptShown(id) && !disposed) {
          previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          setRemember(false);
          setError('');
          setPromptId(id);
        }
      } catch { /* The host falls back to exiting. */ }
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    if (promptId === null) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) target.focus();
      return;
    }
    const preferredSelector = isRunning
      ? 'button[data-close-action="tray"]'
      : 'button[data-close-action="minimize"]';
    const preferred = dialogRef.current?.querySelector<HTMLButtonElement>(preferredSelector)
      || dialogRef.current?.querySelector<HTMLButtonElement>('button');
    preferred?.focus();
  }, [promptId, isRunning]);

  const choose = useCallback(async (action: CloseChoiceAction) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await desktopBridge.closeChoice(action, action === 'cancel' ? false : remember);
      setPromptId(null);
    } catch (reason) {
      setError(typeof reason === 'string' ? reason : '操作失败，请重试');
      if (action === 'cancel') setPromptId(null);
    } finally {
      setBusy(false);
    }
  }, [busy, remember]);

  useEffect(() => {
    if (promptId === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void choose('cancel');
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
  }, [promptId, choose]);

  if (promptId === null) return null;

  const primaryAction = isRunning ? 'tray' : 'minimize';

  return (
    <div
      role="presentation"
      className="fixed inset-0 z-[70] flex items-center justify-center bg-md-scrim px-4 animate-fade-in"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) void choose('cancel');
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-sm rounded-[28px] bg-surface-container-high p-6 text-on-surface shadow-md-3 animate-pop-in"
      >
        <h2 id={titleId} className="text-[18px] font-semibold leading-[1.35] tracking-[-0.01em] text-on-surface">
          关闭窗口
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-on-surface-variant">
          选择关闭窗口后的操作。
        </p>

        {isRunning && (
          <div
            role="status"
            data-testid="close-choice-running-warning"
            className="mt-3.5 flex items-start gap-2.5 rounded-[12px] bg-warning-container px-3.5 py-2.5 text-xs font-medium leading-relaxed text-on-warning-container"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>当前有学习任务正在进行，直接退出将中断任务进度</span>
          </div>
        )}

        <div className="mt-5 space-y-2.5">
          {CHOICES.map(({ action, label, icon: Icon }) => {
            const isPrimary = action === primaryAction;
            const variant = isPrimary
              ? 'filled'
              : (isRunning && action === 'exit' ? 'error-tonal' : 'outlined');
            return (
              <div key={action}>
                <Button
                  type="button"
                  data-close-action={action}
                  variant={variant}
                  disabled={busy}
                  className="w-full justify-start"
                  onClick={() => void choose(action)}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  {label}
                </Button>
              </div>
            );
          })}
        </div>

        <label className="mt-4 flex cursor-pointer items-center gap-2 text-[13px] text-on-surface-variant">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--md-sys-color-primary)]"
            checked={remember}
            disabled={busy}
            onChange={(event) => setRemember(event.target.checked)}
          />
          记住我的选择
        </label>

        {error && (
          <p role="alert" className="mt-3 rounded-[10px] bg-error-container px-3 py-2 text-xs font-medium text-on-error-container">
            {error}
          </p>
        )}

        <div className="mt-4 border-t border-outline-variant/60 pt-3">
          <Button
            type="button"
            variant="text"
            disabled={busy}
            className="w-full text-on-surface-variant"
            onClick={() => void choose('cancel')}
            aria-label="取消关闭窗口"
          >
            取消，继续使用
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface CloseChoiceProps {
  children?: React.ReactNode;
}

// Mounted outside the startup screen so a close during startup is still asked.
export default function CloseChoice({ children }: CloseChoiceProps) {
  return (
    <>
      {children}
      {isTauriDesktop() && !isAndroidShell() && <CloseChoiceDialog />}
    </>
  );
}
