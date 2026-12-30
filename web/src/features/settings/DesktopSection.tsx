import { useEffect, useState } from 'react';
import {
  AppWindow, CheckCircle2, Cpu, RefreshCw,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  Label,
  LinearProgress,
  Select,
} from '../../components/ui';
import { desktopBridge } from '../../lib/desktopBridge';
import { updateLabels } from '../../lib/uiText';
import { formatBytes, isActiveUpdateStage, useDesktopUpdate } from '../../lib/updateContext';
import { SettingCardFooter, SettingCardHeader } from './components';
import { DiagnosticsCard } from './DiagnosticsCard';

interface UpdateProgressSnapshot {
  downloaded?: number;
  total?: number;
  percent?: number;
  phase?: string;
}

interface DesktopUpdateLike {
  progress?: UpdateProgressSnapshot | null;
  stage?: string;
  status?: string;
  updateState?: string;
  installError?: string;
  checkForUpdates?: (opts?: { manual?: boolean }) => Promise<{
    status?: string;
    info?: { version?: string } | null;
    error?: string;
  } | null>;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err) return err;
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * `/settings/desktop` (Tauri desktop only) — Uniform 3-card tonal layout:
 * 1. Window close behavior (`ask` / `minimize` / `tray` / `exit`), app version,
 *    portable badge, manual update check & live download/verifying/launching progress
 * 2. Built-in `ddddocr` CPU ONNX captcha engine status card
 * 3. Sanitized diagnostic report preview, one-click clipboard copy & GitHub Issue feedback
 */
export function DesktopSection() {
  const updateContext = useDesktopUpdate() as DesktopUpdateLike | null;
  const [closeAction, setCloseAction] = useState('');
  const [appVersion, setAppVersion] = useState(typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '');
  const [installMode, setInstallMode] = useState('nsis');
  const [prefError, setPrefError] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMessage, setUpdateMessage] = useState('');
  const [updateError, setUpdateError] = useState('');

  useEffect(() => {
    let active = true;
    desktopBridge.readPreferences()
      .then((prefs) => {
        if (!active || !prefs) return;
        setCloseAction(prefs.closeAction || 'ask');
        if (typeof prefs.appVersion === 'string' && prefs.appVersion) setAppVersion(prefs.appVersion);
        if (typeof prefs.installMode === 'string' && prefs.installMode) setInstallMode(prefs.installMode);
      })
      .catch(() => {
        if (active) setPrefError('无法读取窗口关闭偏好设置');
      });
    return () => { active = false; };
  }, []);

  const handleCloseActionChange = async (nextAction: string) => {
    const previous = closeAction;
    setCloseAction(nextAction);
    setPrefError('');
    try {
      const saved = await desktopBridge.writePreferences(nextAction);
      setCloseAction(saved?.closeAction || nextAction);
    } catch {
      setCloseAction(previous);
      setPrefError('保存窗口关闭行为失败，请重试');
    }
  };

  const handleCheckUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateMessage('');
    setUpdateError('');
    try {
      if (updateContext?.checkForUpdates) {
        const result = await updateContext.checkForUpdates({ manual: true });
        if (result?.status === 'available' && result.info) {
          setUpdateMessage(`发现新版本 v${result.info.version}，请在顶部更新条中处理`);
        } else if (result?.status === 'up-to-date') {
          setUpdateMessage(updateLabels.upToDate);
        } else if (result?.status === 'busy') {
          setUpdateMessage('更新下载正在进行中');
        } else if (result?.status === 'error') {
          setUpdateError(result.error || updateLabels.error);
        }
      } else {
        const info = await desktopBridge.checkUpdate({ force: true });
        setUpdateMessage(info ? `发现新版本 v${info.version}` : updateLabels.upToDate);
      }
    } catch (err) {
      setUpdateError(getErrorMessage(err, updateLabels.error));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const downloadProgress = updateContext?.progress ?? null;
  const updateStage = updateContext?.stage || updateContext?.status || updateContext?.updateState || 'idle';
  const isDownloading = isActiveUpdateStage(updateStage);
  const progressPercent = typeof downloadProgress?.percent === 'number'
    ? Math.max(0, Math.min(100, downloadProgress.percent))
    : null;
  const effectiveUpdateError = updateError || updateContext?.installError || '';

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12" data-testid="desktop-section">
      {/* Left 7 cols: Desktop Window/Updates + Captcha Engine */}
      <div className="min-w-0 space-y-4 xl:col-span-7">
        {/* Card 1: Desktop Window & Version Updates */}
        <Card variant="tonal" className="space-y-4 rounded-[16px] p-4 sm:p-5">
        <SettingCardHeader
          icon={AppWindow}
          tone="primary"
          title="桌面窗口与版本更新"
          badge={<Badge variant="outlined" size="sm">即时生效</Badge>}
          description="配置窗口关闭行为并检查桌面客户端更新"
        />

        <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
          <div className="space-y-1.5">
            <Label htmlFor="desktop-close-action">关闭窗口时</Label>
            <Select
              id="desktop-close-action"
              value={closeAction}
              disabled={!closeAction}
              onChange={(e) => void handleCloseActionChange(e.target.value)}
            >
              {!closeAction && <option value="">读取中…</option>}
              <option value="ask">每次询问</option>
              <option value="minimize">最小化窗口</option>
              <option value="tray">最小化到系统托盘</option>
              <option value="exit">直接退出程序</option>
            </Select>
            {prefError && <p role="alert" className="text-xs text-error">{prefError}</p>}
          </div>

          <div className="flex min-h-[40px] items-center justify-between gap-2 rounded-[12px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-xs text-on-surface-variant">
            <span>
              当前版本{' '}
              <span className="font-mono font-semibold text-on-surface tnum">v{appVersion}</span>
            </span>
            {installMode === 'portable' && <Badge size="sm" variant="neutral">便携版</Badge>}
          </div>
        </div>

        {isDownloading && (
          <div
            className="space-y-2 rounded-[14px] border border-outline-variant/60 bg-app-canvas p-3.5"
            data-testid="desktop-update-progress"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-on-surface">
              <span>
                {updateStage === 'verifying'
                  ? '正在校验安装包完整性 (SHA256)…'
                  : (updateStage === 'launching' || updateStage === 'installing')
                    ? '校验通过，正在启动安装程序，应用即将退出并重启…'
                    : '正在下载新版本安装包…'}
              </span>
              {progressPercent !== null && (
                <span className="font-mono tnum">
                  {Math.round(progressPercent)}%
                  {(downloadProgress?.total ?? 0) > 0
                    ? ` · ${formatBytes(downloadProgress?.downloaded ?? 0)} / ${formatBytes(downloadProgress?.total ?? 0)}`
                    : (downloadProgress?.downloaded ?? 0) > 0
                      ? ` · ${formatBytes(downloadProgress?.downloaded ?? 0)}`
                      : ''}
                </span>
              )}
            </div>
            <LinearProgress
              ariaLabel="更新下载进度"
              value={progressPercent ?? undefined}
              indeterminate={progressPercent === null}
            />
          </div>
        )}

        {updateMessage && (
          <p role="status" className="text-xs text-on-surface-variant">{updateMessage}</p>
        )}
        {effectiveUpdateError && (
          <p role="alert" className="text-xs text-error">{updateLabels.error}：{effectiveUpdateError}</p>
        )}

        <SettingCardFooter
          meta="支持自动校验安装包 SHA256 完整性"
          actions={(
            <Button
              type="button"
              variant="tonal"
              size="sm"
              loading={checkingUpdate}
              disabled={isDownloading}
              onClick={() => void handleCheckUpdate()}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{checkingUpdate ? updateLabels.checking : updateLabels.checkManual}</span>
            </Button>
          )}
        />
      </Card>

      {/* Card 2: Built-in ddddocr CPU ONNX Captcha Engine */}
      <Card
        variant="tonal"
        className="space-y-3 rounded-[16px] p-4 sm:p-5"
        data-testid="ddddocr-status-card"
      >
        <SettingCardHeader
          icon={Cpu}
          tone="tertiary"
          title="验证码本地识别引擎"
          badge={(
            <Badge variant="success" size="sm">
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              <span>ddddocr ONNX 已内置</span>
            </Badge>
          )}
          description="本地 CPU ONNX 推理全自动识别验证码，无需配置云端 OCR 接口或额外密钥"
        />

        <p className="rounded-[12px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-xs leading-relaxed text-on-surface-variant">
          已集成内置 <span className="font-mono text-on-surface">ddddocr</span> 本地 CPU ONNX 推理引擎，学习通验证码将在本机全自动识别，无需配置云端 OCR 接口或额外密钥。旧版自定义 OCR 配置表单已退役。
        </p>
      </Card>

      </div>

      {/* Right 5 cols: Sanitized Diagnostics & GitHub Feedback */}
      <div className="min-w-0 space-y-4 xl:col-span-5">
        <DiagnosticsCard />
      </div>
    </div>
  );
}

export default DesktopSection;
