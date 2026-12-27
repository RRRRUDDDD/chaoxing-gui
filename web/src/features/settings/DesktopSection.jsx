import { useEffect, useState } from 'react';
import { AppWindow, CheckCircle2, Cpu, RefreshCw } from 'lucide-react';
import {
  Badge, Button, Card, Label, LinearProgress, Select,
} from '../../components/ui';
import { desktopBridge } from '../../lib/desktopBridge';
import { updateLabels } from '../../lib/uiText';
import { formatBytes, isActiveUpdateStage, useDesktopUpdate } from '../../lib/updateContext';

/**
 * `/settings/desktop` (Tauri desktop only):
 * - Window close behavior (`ask` / `minimize` / `tray` / `exit`)
 * - App version, portable badge, manual update check & progress (`useDesktopUpdate`)
 * - Built-in `ddddocr` CPU ONNX captcha engine status card (explicitly retires legacy `ocr_config`)
 */
export function DesktopSection() {
  const updateContext = useDesktopUpdate();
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
        if (prefs.appVersion) setAppVersion(prefs.appVersion);
        if (prefs.installMode) setInstallMode(prefs.installMode);
      })
      .catch(() => {
        if (active) setPrefError('无法读取窗口关闭偏好设置');
      });
    return () => { active = false; };
  }, []);

  const handleCloseActionChange = async (nextAction) => {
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
      setUpdateError(typeof err === 'string' ? err : err?.message || updateLabels.error);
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
    <div className="space-y-4" data-testid="desktop-section">
      {/* 1. Window close behavior */}
      <Card variant="tonal" padding="md" className="space-y-4">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <AppWindow className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-on-surface">窗口关闭行为</h3>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              点击桌面窗口右上角关闭按钮时的默认处理方式（即时保存）。
            </p>
          </div>
        </div>

        <div className="max-w-md space-y-1.5">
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
      </Card>

      {/* 2. Version & Updates */}
      <Card variant="tonal" padding="md" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-on-surface">应用版本与更新</h3>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
              <span>
                当前版本：<span className="font-mono font-semibold text-on-surface tnum">v{appVersion}</span>
              </span>
              {installMode === 'portable' && <Badge size="sm" variant="neutral">便携版</Badge>}
            </div>
          </div>

          <Button
            type="button"
            variant="outlined"
            size="sm"
            loading={checkingUpdate}
            disabled={isDownloading}
            onClick={() => void handleCheckUpdate()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{checkingUpdate ? updateLabels.checking : updateLabels.checkManual}</span>
          </Button>
        </div>

        {isDownloading && (
          <div className="space-y-2 rounded-[12px] bg-app-canvas p-3" data-testid="desktop-update-progress">
            <div className="flex items-center justify-between text-xs text-on-surface">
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
                  {downloadProgress?.total > 0
                    ? ` · ${formatBytes(downloadProgress.downloaded)} / ${formatBytes(downloadProgress.total)}`
                    : downloadProgress?.downloaded > 0
                      ? ` · ${formatBytes(downloadProgress.downloaded)}`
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
      </Card>

      {/* 3. Built-in ddddocr CPU ONNX engine */}
      <Card variant="tonal" padding="md" className="space-y-3" data-testid="ddddocr-status-card">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-tertiary-container text-on-tertiary-container">
              <Cpu className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-on-surface">验证码本地识别引擎</h3>
                <Badge variant="success" size="sm">
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  <span>ddddocr ONNX 已内置</span>
                </Badge>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-on-surface-variant">
                已集成内置 <span className="font-mono">ddddocr</span> 本地 CPU ONNX 推理引擎，学习通验证码将在本机全自动识别，无需配置云端 OCR 接口或额外密钥。旧版自定义 OCR 配置表单已退役。
              </p>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}

export default DesktopSection;
