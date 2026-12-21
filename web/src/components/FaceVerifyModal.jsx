import { useEffect, useId, useRef } from 'react';
import {
  CheckCircle2,
  Loader2,
  ScanFace,
  SkipForward,
  Smartphone,
  X,
} from 'lucide-react';
import Button from './ui/Button';

const FaceVerifyModal = ({
  challenge,
  skipping = false,
  error = '',
  onSkip,
  onMinimize,
}) => {
  const dialogRef = useRef(null);
  const closeBtnRef = useRef(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  const handleKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!skipping) onMinimize?.();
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

  const isVerified = challenge?.state === 'verified';
  const rawQr = challenge?.qr_base64 || '';
  const qrSrc = rawQr.startsWith('data:') ? rawQr : (rawQr ? `data:image/png;base64,${rawQr}` : '');
  const pollCount = Number(challenge?.poll_count) || 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/55 px-4 backdrop-blur-[2px] animate-fade-in"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !skipping) onMinimize?.();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        onKeyDown={handleKeyDown}
        className="w-full max-w-md overscroll-contain rounded-2xl border border-line bg-surface p-6 shadow-lift animate-pop-in"
      >
        {/* 顶栏 */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning-soft text-warning-ink">
              <ScanFace className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="text-base font-semibold leading-snug text-ink">
                视频人脸识别验证
              </h2>
              <p className="mt-0.5 truncate text-xs text-faint">
                {challenge?.course_name || '当前课程'}
                {challenge?.chapter_name ? ` · ${challenge.chapter_name}` : ''}
              </p>
              {challenge?.job_name && (
                <p className="mt-0.5 truncate text-xs text-body" title={challenge.job_name}>
                  {challenge.job_name}
                </p>
              )}
            </div>
          </div>
          {onMinimize && (
            <Button
              ref={closeBtnRef}
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              disabled={skipping}
              onClick={onMinimize}
              aria-label="暂时收起人脸验证弹窗"
              title="暂时收起（后台仍继续等待扫码）"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        </div>

        {/* 二维码区（固定白色静区，确保深色模式下手机扫码可识别） */}
        <div className="mt-5 flex flex-col items-center">
          <div className="rounded-xl border border-line bg-white p-3 shadow-xs">
            {qrSrc ? (
              <img
                src={qrSrc}
                alt="人脸识别验证二维码"
                className="h-52 w-52 object-contain"
              />
            ) : (
              <div className="flex h-52 w-52 items-center justify-center text-xs text-faint">
                二维码加载中…
              </div>
            )}
          </div>

          <p id={descId} className="mt-3.5 flex items-center gap-1.5 text-center text-xs leading-relaxed text-body">
            <Smartphone className="h-3.5 w-3.5 shrink-0 text-brand" aria-hidden="true" />
            <span>{challenge?.message || '请使用登录当前账号的学习通 App 扫描二维码完成人脸识别'}</span>
          </p>

          {/* 轮询状态 */}
          <div
            role="status"
            className={`mt-3 inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium ${
              isVerified
                ? 'bg-success-soft text-success-ink'
                : 'bg-brand-soft text-brand'
            }`}
          >
            {isVerified ? (
              <>
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>人脸验证已通过，正在自动恢复任务…</span>
              </>
            ) : (
              <>
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                <span>
                  等待扫码验证中（每 3 秒自动检测）
                  {pollCount > 0 && <span className="ml-1 tnum">· 已检测 {pollCount} 次</span>}
                </span>
              </>
            )}
          </div>
        </div>

        {error && (
          <div role="alert" className="mt-4 rounded-lg bg-danger/5 px-3 py-2 text-xs text-danger">
            {error}
          </div>
        )}

        {/* 底部操作 */}
        <div className="mt-5 flex items-center justify-between gap-2.5 border-t border-line pt-4">
          {onMinimize ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={skipping}
              onClick={onMinimize}
            >
              暂时收起
            </Button>
          ) : (
            <span />
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={skipping || isVerified}
            onClick={onSkip}
          >
            {skipping
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />}
            {skipping ? '正在跳过…' : '跳过此视频'}
          </Button>
        </div>
      </div>
    </div>
  );
};

export default FaceVerifyModal;
