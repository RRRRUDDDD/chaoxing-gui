import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  ScanFace,
  SkipForward,
  Smartphone,
} from 'lucide-react';
import { Button, ResponsiveSheet } from '../../components/ui';
import { useIsMobileSheet } from '../../hooks';
import { cn } from '../../lib/utils';

export interface FaceVerifyChallenge {
  verify_id?: string;
  state?: string;
  status?: string;
  qr_base64?: string;
  poll_count?: number;
  course_name?: string;
  chapter_name?: string;
  job_name?: string;
  message?: string;
}

export interface FaceVerifyModalProps {
  open?: boolean;
  challenge?: FaceVerifyChallenge | null;
  skipping?: boolean;
  error?: string;
  onSkip?: () => void;
  onMinimize?: () => void;
}

function downloadQrBlob(dataUrl: string, filename = 'face-verify-qr.png'): boolean {
  if (!dataUrl || typeof document === 'undefined') return false;
  try {
    const [header = '', base64 = ''] = dataUrl.split(',');
    const mimeMatch = header.match(/data:([^;]+);base64/i);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mime });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return true;
  } catch {
    return false;
  }
}

export function FaceVerifyModal({
  open = true,
  challenge,
  skipping = false,
  error = '',
  onSkip,
  onMinimize,
}: FaceVerifyModalProps) {
  const isMobileSheet = useIsMobileSheet();
  const [confirmSkip, setConfirmSkip] = useState(false);
  const [downloadHint, setDownloadHint] = useState('');

  if (!challenge) return null;

  const isVerified = challenge.state === 'verified';
  const rawQr = challenge.qr_base64 || '';
  const qrSrc = rawQr.startsWith('data:')
    ? rawQr
    : (rawQr ? `data:image/png;base64,${rawQr}` : '');
  const pollCount = Number(challenge.poll_count) || 0;

  const breadcrumb = [
    challenge.course_name || '当前课程',
    challenge.chapter_name,
    challenge.job_name,
  ].filter(Boolean).join(' · ');

  const handleDownloadQr = () => {
    if (!qrSrc) return;
    const ok = downloadQrBlob(qrSrc, `face-verify-${challenge.verify_id || 'qr'}.png`);
    setDownloadHint(
      ok
        ? '已触发二维码图片保存；若未弹出下载，请长按上方二维码保存至相册。'
        : '当前浏览器不支持直接下载，请长按上方二维码保存至相册。',
    );
  };

  const handleConfirmSkip = () => {
    setConfirmSkip(false);
    onSkip?.();
  };

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !skipping) {
          setConfirmSkip(false);
          onMinimize?.();
        }
      }}
      title="视频人脸识别验证"
      description={breadcrumb}
      desktopVariant="dialog"
      desktopSize="sm"
      zIndexClass="z-[55]"
      dismissible={!skipping}
      closeLabel="暂时收起人脸验证弹窗"
      contentClassName="data-[sheet-mode=desktop-dialog]:max-w-[420px]"
      footer={(
        <div className="space-y-3">
          {confirmSkip ? (
            <div
              role="alert"
              className="flex flex-col gap-2.5 rounded-[14px] bg-warning-container p-3 text-xs text-on-warning-container"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <p className="leading-relaxed">
                  跳过此视频后，该视频任务点可能无法完成并被记为跳过。确定要跳过吗？
                </p>
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="text"
                  size="sm"
                  disabled={skipping}
                  onClick={() => setConfirmSkip(false)}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="error"
                  size="sm"
                  disabled={skipping}
                  onClick={handleConfirmSkip}
                >
                  {skipping && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  确认跳过
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2.5">
              {onMinimize ? (
                <Button
                  type="button"
                  variant="text"
                  size="sm"
                  disabled={skipping}
                  onClick={onMinimize}
                >
                  暂时收起
                </Button>
              ) : <span />}

              <Button
                type="button"
                variant="outlined"
                size="sm"
                disabled={skipping || isVerified}
                onClick={() => setConfirmSkip(true)}
              >
                {skipping
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  : <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />}
                {skipping ? '正在跳过…' : '跳过此视频'}
              </Button>
            </div>
          )}
        </div>
      )}
    >
      <div data-testid="global-face-verify-host" className="flex flex-col items-center">
        <div className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-error-container px-3 py-1 text-xs font-medium text-on-error-container">
          <ScanFace className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>任务已暂停，请扫码完成人脸验证</span>
        </div>

        {/* Forced pure #FFFFFF quiet zone in both Light & Dark themes; strictly allow long-press via .qr-safe-img */}
        <div className="rounded-[16px] border border-outline-variant/60 bg-white p-3.5 shadow-md-1">
          {qrSrc ? (
            <img
              src={qrSrc}
              alt="人脸识别验证二维码"
              className="qr-safe-img h-52 w-52 object-contain"
            />
          ) : (
            <div className="flex h-52 w-52 items-center justify-center text-xs text-[#444746]">
              二维码加载中…
            </div>
          )}
        </div>

        <p className="mt-3.5 flex items-center justify-center gap-1.5 text-center text-xs leading-relaxed text-on-surface-variant">
          <Smartphone className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{challenge.message || '请使用登录当前账号的学习通 APP 扫描二维码完成人脸识别'}</span>
        </p>

        <div
          role="status"
          className={cn(
            'mt-3 inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-medium',
            isVerified
              ? 'bg-tertiary-container text-on-tertiary-container'
              : 'bg-secondary-container text-on-secondary-container',
          )}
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

        {qrSrc && !isVerified && (
          <div className="mt-3.5 flex w-full flex-col items-center gap-1.5">
            <Button
              type="button"
              variant="tonal"
              size="sm"
              className={isMobileSheet ? 'w-full' : 'w-full sm:w-auto'}
              onClick={handleDownloadQr}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              保存二维码图片
            </Button>
            <p className="text-center text-xs leading-relaxed text-on-surface-variant">
              {downloadHint || (isMobileSheet
                ? '也可长按上方二维码保存至相册，再打开学习通 APP → 扫一扫 → 选择相册图片'
                : '手机端可直接长按二维码保存至相册，再打开学习通 APP 扫一扫')}
            </p>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-4 w-full rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs font-medium text-on-error-container"
          >
            {error}
          </div>
        )}
      </div>
    </ResponsiveSheet>
  );
}

export default FaceVerifyModal;
