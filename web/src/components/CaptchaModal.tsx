import type React from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  Clock,
  Loader2,
  RefreshCw,
  Send,
  ShieldAlert,
  SkipForward,
} from 'lucide-react';
import { Button, Input, Label, ResponsiveSheet } from './ui';
import { cn } from '../lib/utils';

export interface CaptchaPrompt {
  captcha_id?: string;
  image_data_url?: string;
  image_base64?: string;
  mime_type?: string;
  reason?: string;
  course_title?: string;
  chapter_title?: string;
  attempt?: number;
  max_attempts?: number;
  created_at?: number | string;
  expires_at?: number | string;
  status?: string;
  refresh_count?: number;
  [key: string]: unknown;
}

export interface CaptchaModalProps {
  open?: boolean;
  prompt: CaptchaPrompt | null;
  submitting?: boolean;
  refreshing?: boolean;
  error?: string;
  onSubmit?: (code: string) => void;
  onRefresh?: () => void;
  onSkip?: () => void;
  onMinimize?: () => void;
}

function formatCountdown(seconds: number): string {
  if (seconds <= 0) return '验证码已超时，可点击跳过或等待任务继续';
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins > 0) {
    return `剩余 ${mins} 分 ${secs} 秒`;
  }
  return `剩余 ${secs} 秒`;
}

export function CaptchaModal({
  open = true,
  prompt,
  submitting = false,
  refreshing = false,
  error = '',
  onSubmit,
  onRefresh,
  onSkip,
  onMinimize,
}: CaptchaModalProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [validationError, setValidationError] = useState('');

  const expiresAt = Number(prompt?.expires_at);
  const hasExpiry = Number.isFinite(expiresAt) && expiresAt > 0;
  const [nowSeconds, setNowSeconds] = useState(() => Date.now() / 1000);

  useEffect(() => {
    if (!hasExpiry || !open) return undefined;
    const timer = setInterval(() => {
      setNowSeconds(Date.now() / 1000);
    }, 1000);
    return () => clearInterval(timer);
  }, [hasExpiry, open]);

  useEffect(() => {
    if (!open || !prompt) return;
    const isCoarsePointer = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
    if (!isCoarsePointer) {
      inputRef.current?.focus();
    }
  }, [open, prompt]);

  if (!prompt) return null;

  const busy = Boolean(submitting || refreshing);
  const rawImage = prompt.image_data_url || prompt.image_base64 || '';
  const mimeType = prompt.mime_type || 'image/png';
  const imageSrc = rawImage.startsWith('data:')
    ? rawImage
    : (rawImage ? `data:${mimeType};base64,${rawImage}` : '');

  const breadcrumb = [
    prompt.course_title || '',
    prompt.chapter_title || '',
  ].filter(Boolean).join(' · ') || '学习任务触发安全校验';

  const attempt = Number(prompt.attempt) || 1;
  const maxAttempts = Number(prompt.max_attempts) || 3;
  const remainingSeconds = hasExpiry ? Math.max(0, Math.ceil(expiresAt - nowSeconds)) : null;
  const displayError = validationError || error;

  const handleSubmit = (event?: React.FormEvent | React.MouseEvent) => {
    event?.preventDefault?.();
    if (busy) return;
    const trimmed = code.trim();
    if (!trimmed) {
      setValidationError('请输入图片中的验证码');
      inputRef.current?.focus();
      return;
    }
    setValidationError('');
    onSubmit?.(trimmed);
  };

  const handleRefresh = () => {
    if (busy) return;
    setCode('');
    setValidationError('');
    onRefresh?.();
    inputRef.current?.focus();
  };

  const handleSkip = () => {
    if (busy) return;
    setValidationError('');
    onSkip?.();
  };

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) {
          onMinimize?.();
        }
      }}
      title="图片验证码校验"
      description={breadcrumb}
      desktopVariant="dialog"
      desktopSize="sm"
      zIndexClass="z-[56]"
      dismissible={!busy}
      closeLabel="暂时收起验证码弹窗"
      contentClassName="data-[sheet-mode=desktop-dialog]:max-w-[440px]"
      footer={(
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {onMinimize && (
              <Button
                type="button"
                variant="text"
                size="sm"
                disabled={busy}
                onClick={onMinimize}
              >
                暂时收起
              </Button>
            )}
            <Button
              type="button"
              variant="outlined"
              size="sm"
              disabled={busy}
              onClick={handleSkip}
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              跳过转人工
            </Button>
          </div>

          <Button
            type="button"
            variant="filled"
            size="sm"
            disabled={busy}
            onClick={handleSubmit}
          >
            {submitting
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <Send className="h-3.5 w-3.5" aria-hidden="true" />}
            {submitting ? '正在提交…' : '提交验证'}
          </Button>
        </div>
      )}
    >
      <div data-testid="global-captcha-host" className="flex flex-col items-center">
        <div className="mb-3 inline-flex flex-wrap items-center justify-center gap-1.5 rounded-full bg-error-container px-3 py-1 text-xs font-medium text-on-error-container">
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>任务已暂停，请输入图片验证码</span>
          {maxAttempts > 1 && (
            <span className="tnum opacity-90">
              · 第 {attempt}/{maxAttempts} 次
            </span>
          )}
        </div>

        {prompt.reason && (
          <p className="mb-3 text-center text-xs leading-relaxed text-on-surface-variant">
            {prompt.reason}
          </p>
        )}

        {/* Pure #FFFFFF quiet zone so captcha characters stay legible in both Light & Dark themes */}
        <div className="flex w-full items-center justify-center gap-3 rounded-[16px] border border-outline-variant/60 bg-white p-3.5 shadow-md-1">
          {imageSrc ? (
            <img
              src={imageSrc}
              alt="图片验证码"
              className="h-16 max-w-[200px] select-none object-contain"
            />
          ) : (
            <div className="flex h-16 w-40 items-center justify-center text-xs text-[#444746]">
              验证码加载中…
            </div>
          )}

          <Button
            type="button"
            variant="tonal"
            size="sm"
            disabled={busy}
            onClick={handleRefresh}
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')}
              aria-hidden="true"
            />
            {refreshing ? '刷新中…' : '换一张'}
          </Button>
        </div>

        {remainingSeconds !== null && (
          <div
            role="status"
            className={cn(
              'mt-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium tnum',
              remainingSeconds <= 30
                ? 'bg-warning-container text-on-warning-container'
                : 'bg-secondary-container text-on-secondary-container',
            )}
          >
            <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{formatCountdown(remainingSeconds)}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 w-full space-y-1.5" noValidate>
          <Label htmlFor={inputId} className="text-xs font-medium text-on-surface-variant">
            验证码字符
          </Label>
          <Input
            ref={inputRef}
            id={inputId}
            name="captcha_code"
            type="text"
            value={code}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="done"
            spellCheck={false}
            placeholder="请输入上方图片中的验证码"
            invalid={Boolean(displayError)}
            aria-invalid={Boolean(displayError)}
            onChange={(event) => {
              setCode(event.target.value);
              if (validationError) setValidationError('');
            }}
          />
          <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true">
            提交验证
          </button>
        </form>

        {displayError && (
          <div
            role="alert"
            className="mt-3 w-full rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs font-medium text-on-error-container"
          >
            {displayError}
          </div>
        )}
      </div>
    </ResponsiveSheet>
  );
}

export default CaptchaModal;
