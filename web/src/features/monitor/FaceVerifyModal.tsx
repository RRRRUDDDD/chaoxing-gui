import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  ScanFace,
  Share2,
  SkipForward,
  Smartphone,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button, ResponsiveSheet } from '../../components/ui';
import { useIsMobileSheet, useMediaQuery } from '../../hooks';
import { isAndroidShell } from '../../lib/androidBridge';
import { downloadDataUrlFile } from '../../lib/downloadFile';
import { cn } from '../../lib/utils';

export interface FaceVerifyChallenge {
  verify_id?: string;
  state?: string;
  status?: string;
  qr_base64?: string;
  qr_content_url?: string;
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

export function FaceVerifyModal({
  open = true,
  challenge,
  skipping = false,
  error = '',
  onSkip,
  onMinimize,
}: FaceVerifyModalProps) {
  const isMobileSheet = useIsMobileSheet();
  const isTouch = useMediaQuery('(pointer: coarse)', false);
  const androidShell = isAndroidShell();
  const challengeVerifyId = challenge?.verify_id || '';
  const challengeRawQr = challenge?.qr_base64 || '';
  const challengeKey = `${challengeVerifyId}::${challengeRawQr}`;

  const [confirmSkipState, setConfirmSkipState] = useState<{ key: string; active: boolean }>({
    key: '',
    active: false,
  });
  const [downloadHintState, setDownloadHintState] = useState<{ key: string; text: string }>({
    key: '',
    text: '',
  });
  const confirmSkip = confirmSkipState.key === challengeKey && confirmSkipState.active;
  const setConfirmSkip = (active: boolean) => setConfirmSkipState({ key: challengeKey, active });
  const downloadHint = downloadHintState.key === challengeKey ? downloadHintState.text : '';
  const setDownloadHint = (text: string) => setDownloadHintState({ key: challengeKey, text });

  if (!challenge) return null;

  const isVerified = challenge.state === 'verified';
  const rawQr = challengeRawQr;
  const qrSrc = rawQr.startsWith('data:')
    ? rawQr
    : (rawQr ? `data:image/png;base64,${rawQr}` : '');
  const canWebShare = !androidShell
    && typeof navigator !== 'undefined'
    && typeof navigator.share === 'function';
  const pollCount = Number(challenge.poll_count) || 0;

  const breadcrumb = [
    challenge.course_name || '当前课程',
    challenge.chapter_name,
    challenge.job_name,
  ].filter(Boolean).join(' · ');

  const handleDownloadQr = async () => {
    if (!qrSrc) return;
    const result = await downloadDataUrlFile(
      qrSrc,
      `face-verify-${challenge.verify_id || 'qr'}.png`,
      { target: 'gallery' },
    );
    if (result.via === 'android') {
      if (result.ok) {
        const msg = result.displayPath
          ? `二维码已保存至相册（${result.displayPath}）`
          : '二维码已保存至相册';
        setDownloadHint(msg);
        toast.success(msg);
      } else {
        const msg = result.error
          ? `保存失败：${result.error}`
          : '保存二维码失败，请重试或长按上方二维码保存至相册。';
        setDownloadHint(msg);
        toast.error(msg);
      }
      return;
    }
    setDownloadHint(
      result.ok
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
              className="qr-safe-img h-52 w-52 object-contain [@media(max-height:500px)]:h-40 [@media(max-height:500px)]:w-40"
            />
          ) : (
            <div className="flex h-52 w-52 items-center justify-center text-xs text-[#444746] [@media(max-height:500px)]:h-40 [@media(max-height:500px)]:w-40">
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
            <div className="flex w-full flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="tonal"
                size="sm"
                className={isMobileSheet || isTouch ? 'flex-1 sm:flex-none' : 'w-full sm:w-auto'}
                onClick={() => void handleDownloadQr()}
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                保存二维码图片
              </Button>
              {canWebShare && (
                <Button
                  type="button"
                  variant="outlined"
                  size="sm"
                  onClick={async () => {
                    try {
                      const res = await fetch(qrSrc);
                      const blob = await res.blob();
                      const file = new File([blob], `face-verify-${challenge.verify_id || 'qr'}.png`, {
                        type: blob.type || 'image/png',
                      });
                      if (typeof navigator.canShare !== 'function' || navigator.canShare({ files: [file] })) {
                        await navigator.share({ files: [file], title: '人脸验证二维码' });
                        setDownloadHint('已呼起系统分享，可选择「存储图像」至相册。');
                      }
                    } catch {
                      // User cancelled or share unavailable
                    }
                  }}
                >
                  <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
                  分享存图
                </Button>
              )}
            </div>
            <p className="text-center text-xs leading-relaxed text-on-surface-variant">
              {downloadHint || (isMobileSheet || isTouch || androidShell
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
