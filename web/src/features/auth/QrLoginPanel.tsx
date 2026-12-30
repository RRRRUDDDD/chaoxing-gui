import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  QrCode,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import { Button, LinearProgress } from '../../components/ui';
import { useIsMobileSheet } from '../../hooks';
import { loginLabels } from '../../lib/uiText';
import type { QrState } from './useQrLogin';

export interface QrLoginPanelProps {
  qrState: QrState;
  qrImage: string;
  qrNickname: string;
  qrError: string;
  qrTransient?: boolean;
  qrNotice: string;
  onRefresh: () => void;
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/^([^;]+)/);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const isBase64 = header.includes(';base64');
  const binary = isBase64 ? window.atob(body) : decodeURIComponent(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export function QrLoginPanel({
  qrState,
  qrImage,
  qrNickname,
  qrError,
  qrTransient = false,
  qrNotice,
  onRefresh,
}: QrLoginPanelProps) {
  const isMobile = useIsMobileSheet();
  const [downloadHint, setDownloadHint] = useState('');

  const qrErrId = 'qr-login-error';
  const showOverlay = qrState === 'expired' || qrState === 'cancelled';

  const handleSaveQrImage = () => {
    if (!qrImage) return;
    try {
      const blob = dataUrlToBlob(qrImage);
      if (!blob || typeof URL.createObjectURL !== 'function') {
        setDownloadHint('当前浏览器不支持自动下载，请直接长按上方二维码保存至相册');
        return;
      }
      const objectUrl = URL.createObjectURL(blob);
      const ext = blob.type === 'image/jpeg' ? 'jpg' : 'png';
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = `chaoxing-login-qr.${ext}`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
      setDownloadHint('已触发保存；若未弹出下载，请长按上方二维码保存至相册');
    } catch {
      setDownloadHint('请直接长按上方二维码保存至相册');
    }
  };

  return (
    <div
      className="flex flex-col items-center space-y-4 py-1"
      aria-describedby={qrError ? qrErrId : undefined}
    >
      {qrNotice && (
        <div
          role="status"
          className="flex w-full items-start gap-2.5 rounded-[12px] bg-secondary-container/70 px-3.5 py-2.5 text-[13px] leading-relaxed text-on-secondary-container"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{qrNotice}</span>
        </div>
      )}

      {/* 纯 #FFFFFF 静区容器：无论浅色还是暗色主题强锁纯白背景与 12px 静区 */}
      <div className="relative flex h-52 w-52 items-center justify-center overflow-hidden rounded-[16px] border border-outline-variant/60 bg-[#FFFFFF] p-3">
        {qrState === 'loading' && (
          <div className="flex w-full flex-col items-center gap-3 px-4 text-center text-[#444746]">
            <LinearProgress indeterminate ariaLabel="正在获取二维码" />
            <span className="text-xs font-medium">正在获取二维码</span>
          </div>
        )}

        {qrState === 'scanned' && (
          <div className="flex flex-col items-center gap-2 px-3 text-center">
            <CheckCircle2 className="h-10 w-10 text-[#146C2E]" aria-hidden="true" />
            <p className="text-sm font-semibold text-[#1F1F1F]">已扫描</p>
            {qrNickname && (
              <p className="max-w-full truncate rounded-full bg-[#E9EEF6] px-2.5 py-0.5 text-xs font-medium text-[#1F1F1F]">
                {qrNickname}
              </p>
            )}
            <p className="text-xs leading-relaxed text-[#444746]">
              请在学习通 APP 上点击确认登录
            </p>
          </div>
        )}

        {qrState === 'confirmed' && (
          <div className="flex w-full flex-col items-center gap-2.5 px-4 text-center">
            <CheckCircle2 className="h-9 w-9 text-[#146C2E]" aria-hidden="true" />
            <p className="text-sm font-semibold text-[#1F1F1F]">
              {qrNickname ? `欢迎回来，${qrNickname}` : '登录成功'}
            </p>
            <LinearProgress indeterminate variant="success" ariaLabel="正在加载课程" />
            <p className="text-xs text-[#444746]">正在加载课程…</p>
          </div>
        )}

        {qrImage && (qrState === 'waiting' || showOverlay) && (
          <img
            src={qrImage}
            alt="学习通扫码登录二维码"
            className={`qr-safe-img h-full w-full object-contain transition-opacity ${
              showOverlay ? 'opacity-20' : 'opacity-100'
            }`}
          />
        )}

        {showOverlay && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#FFFFFF]/85 px-4 text-center">
            <p className="text-xs font-medium text-[#1F1F1F]">
              {qrState === 'cancelled' ? '已在手机端取消' : '二维码已失效'}
            </p>
            <Button type="button" variant="tonal" size="sm" onClick={onRefresh}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{loginLabels.qrRefresh}</span>
            </Button>
          </div>
        )}

        {qrState === 'error' && (
          <div className="flex flex-col items-center gap-2 text-center text-[#444746]">
            <QrCode className="h-10 w-10 opacity-35" aria-hidden="true" />
            <span className="text-xs">二维码暂不可用</span>
          </div>
        )}
      </div>

      {qrState === 'waiting' && (
        <p className="flex items-center gap-1.5 text-center text-sm text-on-surface-variant">
          <Smartphone className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <span>使用学习通 APP 扫一扫登录</span>
        </p>
      )}

      {isMobile && qrImage && qrState === 'waiting' && (
        <div className="flex w-full flex-col items-center gap-2 rounded-[16px] bg-surface-container-low px-3.5 py-3 text-center">
          <Button type="button" variant="tonal" size="sm" onClick={handleSaveQrImage}>
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>保存二维码图片</span>
          </Button>
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {downloadHint || '也可长按上方二维码保存至相册，再打开学习通 APP → 扫一扫 → 选择相册图片'}
          </p>
        </div>
      )}

      {qrError && (
        <div
          id={qrErrId}
          role="alert"
          className="flex w-full items-start gap-2.5 rounded-[12px] bg-error-container px-3.5 py-2.5 text-[13px] leading-relaxed text-on-error-container"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{qrError}</span>
        </div>
      )}

      {(qrState === 'waiting' || qrState === 'error') && (
        <Button
          type="button"
          variant={qrState === 'error' ? 'tonal' : 'text'}
          size="sm"
          onClick={onRefresh}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {qrState === 'error'
              ? (qrTransient ? '重试' : '重新获取二维码')
              : loginLabels.qrRefresh}
          </span>
        </Button>
      )}
    </div>
  );
}

export default QrLoginPanel;
