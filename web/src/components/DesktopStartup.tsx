import type React from 'react';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, Download, ExternalLink, Loader2, RefreshCw, X } from 'lucide-react';
import { isAndroidShell } from '../lib/androidBridge';
import {
  desktopBridge,
  isTauriDesktop,
  type UpdateCheckOptions,
  type UpdateCheckResult,
} from '../lib/desktopBridge';
import { recheckLabel, updateLabels } from '../lib/uiText';
import {
  DesktopUpdateContext,
  INITIAL_UPDATE_PROGRESS,
  deriveUpdateStage,
  formatBytes,
  normalizeUpdateProgress,
  type DesktopUpdateContextValue,
  type UpdateProgress,
} from '../lib/updateContext';
import Button from './ui/Button';

const LazyMarkdownContent = lazy(() => import('./ui/MarkdownContent'));

type RuntimeMode = 'desktop' | 'web' | 'unavailable';
type BackendPhase = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';
type StartupPhase = BackendPhase | 'checking' | 'unavailable';
type UpdateState = 'idle' | 'checking' | 'available' | 'up-to-date' | 'error' | 'installing';

interface BackendStatusPayload {
  phase: BackendPhase;
  error?: string;
  notice?: string;
}

interface CheckForUpdatesResult {
  status: 'busy' | 'unmounted' | 'available' | 'up-to-date' | 'error';
  info?: UpdateCheckResult;
  error?: string;
}

export interface DesktopStartupProps {
  children?: React.ReactNode;
  intervalMs?: number;
  readyIntervalMs?: number;
  launchExitTimeoutMs?: number;
}

const phases = new Set<string>(['starting', 'ready', 'stopping', 'stopped', 'failed']);
const messages: Record<Exclude<StartupPhase, 'ready'>, [string, string]> = {
  starting: ['正在准备学习助手', '服务正在启动，请稍候。'],
  checking: ['正在检查服务状态', '请稍候。'],
  stopping: ['服务正在关闭', '请等待服务退出后重新打开应用。'],
  stopped: ['学习服务已停止', '请关闭应用后重新打开，或稍后重新检查。'],
  failed: ['学习服务启动失败', '请关闭应用后重新打开，或稍后重新检查。'],
  unavailable: ['无法读取服务状态', '请稍后重新检查。如果问题持续，请关闭应用后重新打开。'],
};

export const LAUNCH_EXIT_TIMEOUT_MS = 15_000;

function extractErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message || fallback;
  }
  return fallback;
}

export default function DesktopStartup({
  children,
  intervalMs = 1000,
  readyIntervalMs = 4000,
  launchExitTimeoutMs = LAUNCH_EXIT_TIMEOUT_MS,
}: DesktopStartupProps) {
  const [runtime] = useState<RuntimeMode>(() => {
    try { return !isAndroidShell() && isTauriDesktop() ? 'desktop' : 'web'; }
    catch { return 'unavailable'; }
  });
  const [phase, setPhase] = useState<StartupPhase>(
    runtime === 'web' ? 'ready' : runtime === 'unavailable' ? 'unavailable' : 'starting',
  );
  const [checkVersion, setCheckVersion] = useState(0);
  const [hostError, setHostError] = useState('');
  const [notice, setNotice] = useState('');
  const requestRef = useRef<Promise<unknown> | null>(null);

  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>('idle');
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [installError, setInstallError] = useState('');
  const [cancelNotice, setCancelNotice] = useState('');
  const [downloadProgress, setDownloadProgress] = useState<UpdateProgress>(INITIAL_UPDATE_PROGRESS);
  const [cancellingDownload, setCancellingDownload] = useState(false);
  const updateChecked = useRef(false);
  const updateStateRef = useRef<UpdateState>('idle');
  const launchFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const clearLaunchFallbackTimer = useCallback(() => {
    if (launchFallbackTimerRef.current !== null) {
      clearTimeout(launchFallbackTimerRef.current);
      launchFallbackTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    updateStateRef.current = updateState;
  }, [updateState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearLaunchFallbackTimer();
    };
  }, [clearLaunchFallbackTimer]);

  useEffect(() => {
    if (runtime === 'web' || (runtime === 'unavailable' && checkVersion === 0)) return undefined;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    const poll = async () => {
      try {
        // StrictMode replays effects. Reuse the in-flight read so only the live
        // effect schedules the next poll, always after the preceding one settles.
        if (!requestRef.current) {
          const pending = Promise.resolve().then(() => desktopBridge.backendStatus()).finally(() => {
            if (requestRef.current === pending) requestRef.current = null;
          });
          requestRef.current = pending;
        }
        const status = (await requestRef.current) as BackendStatusPayload | null | undefined;
        if (disposed) return;
        if (!status || !phases.has(status.phase)) throw new Error('Invalid service status');
        consecutiveFailures = 0;
        setPhase(status.phase);
        setHostError(typeof status.error === 'string' ? status.error : '');
        setNotice(typeof status.notice === 'string' ? status.notice : '');
        // The business app only depends on HTTP once ready; the watch merely
        // detects service death, so it can afford a slower cadence.
        if (['starting', 'ready', 'stopping'].includes(status.phase)) {
          timer = setTimeout(poll, status.phase === 'ready' ? readyIntervalMs : intervalMs);
        }
      } catch {
        if (disposed) return;
        // A single transient read failure (IPC jitter) should not tear down the
        // entire business app. Retry once on the current interval before
        // surfacing the unavailable state.
        consecutiveFailures++;
        if (consecutiveFailures >= 2) {
          setPhase('unavailable');
          setHostError('');
        } else {
          timer = setTimeout(poll, intervalMs);
        }
      }
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [runtime, intervalMs, readyIntervalMs, checkVersion]);

  // Listen to backend download progress events during active installations.
  useEffect(() => {
    if (runtime !== 'desktop' || typeof desktopBridge.onUpdateDownloadProgress !== 'function') return undefined;
    let active = true;
    let unlisten: (() => void) | undefined;
    Promise.resolve(
      desktopBridge.onUpdateDownloadProgress((payload) => {
        if (!active || !mountedRef.current) return;
        const normalized = normalizeUpdateProgress(payload);
        if (!normalized) return;
        setDownloadProgress(normalized);
        if (normalized.phase !== 'downloading') setCancellingDownload(false);
      }),
    )
      .then((fn) => {
        if (!active) fn?.();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [runtime]);

  const checkForUpdates = useCallback(async (
    options: (UpdateCheckOptions & { manual?: boolean }) = {},
  ): Promise<CheckForUpdatesResult> => {
    const manual = Boolean(options.manual ?? options.force);
    if (runtime !== 'desktop' || updateStateRef.current === 'installing') {
      return { status: 'busy' };
    }
    if (manual) {
      setUpdateState('checking');
      setInstallError('');
      setCancelNotice('');
    }
    try {
      const info = manual
        ? await desktopBridge.checkUpdate({ force: true })
        : await desktopBridge.checkUpdate();
      if (!mountedRef.current) return { status: 'unmounted' };
      if (info) {
        setUpdateInfo(info);
        setUpdateState('available');
        setUpdateDismissed(false);
        return { status: 'available', info };
      }
      setUpdateInfo(null);
      setUpdateState('up-to-date');
      return { status: 'up-to-date' };
    } catch (error) {
      if (!mountedRef.current) return { status: 'unmounted' };
      const message = extractErrorMessage(error, updateLabels.error);
      setUpdateState('error');
      return { status: 'error', error: message };
    }
  }, [runtime]);

  // Check for updates once the backend is ready.
  useEffect(() => {
    if (phase !== 'ready' || runtime !== 'desktop' || updateChecked.current || updateState !== 'idle') return;
    updateChecked.current = true;
    // Defer state transition out of the synchronous effect body.
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled || !mountedRef.current) return;
      setUpdateState('checking');
    });
    void checkForUpdates({ manual: false });
    return () => { cancelled = true; };
  }, [phase, runtime, updateState, checkForUpdates]);

  const handleInstallUpdate = useCallback(() => {
    if (!updateInfo || updateStateRef.current === 'installing') return;
    clearLaunchFallbackTimer();
    setInstallError('');
    setCancelNotice('');

    if (updateInfo.installMode === 'portable' || updateInfo.installMode === 'manual') {
      try {
        Promise.resolve(desktopBridge.openReleasePage()).catch((error) => {
          if (!mountedRef.current) return;
          setInstallError(extractErrorMessage(error, '无法打开发布页面，请手动前往 GitHub Releases 下载'));
        });
      } catch (error) {
        setInstallError(extractErrorMessage(error, '无法打开发布页面，请手动前往 GitHub Releases 下载'));
      }
      return;
    }

    setCancellingDownload(false);
    setDownloadProgress({
      downloaded: 0,
      total: Math.max(0, Number(updateInfo.size) || 0),
      percent: 0,
      phase: 'downloading',
    });
    updateStateRef.current = 'installing';
    setUpdateState('installing');
    const onError = (error: unknown) => {
      if (!mountedRef.current) return;
      clearLaunchFallbackTimer();
      const message = extractErrorMessage(error, '下载或安装更新失败，请稍后重试');
      setCancellingDownload(false);
      setDownloadProgress(INITIAL_UPDATE_PROGRESS);
      setInstallError(message);
      setUpdateDismissed(false);
      updateStateRef.current = 'available';
      setUpdateState('available');
    };
    try {
      Promise.resolve(
        desktopBridge.installUpdate(updateInfo.downloadUrl || '', updateInfo.version || '', updateInfo.sha256 || ''),
      )
        .then((outcome) => {
          if (!mountedRef.current) return;
          const result = outcome as { status?: string } | null | undefined;
          if (result?.status === 'cancelled') {
            clearLaunchFallbackTimer();
            setCancellingDownload(false);
            setDownloadProgress(INITIAL_UPDATE_PROGRESS);
            setCancelNotice('已取消下载，可随时重新更新。');
            updateStateRef.current = 'available';
            setUpdateState('available');
            return;
          }
          if (result?.status === 'launched') {
            setCancellingDownload(false);
            setDownloadProgress((prev) => ({
              downloaded: prev.total > 0 ? prev.total : prev.downloaded,
              total: prev.total,
              percent: 100,
              phase: 'launching',
            }));
            clearLaunchFallbackTimer();
            launchFallbackTimerRef.current = setTimeout(() => {
              launchFallbackTimerRef.current = null;
              if (!mountedRef.current || updateStateRef.current !== 'installing') return;
              setCancellingDownload(false);
              setDownloadProgress(INITIAL_UPDATE_PROGRESS);
              setInstallError('安装程序已启动，但应用未能自动退出。请手动关闭本应用后继续安装，或重试更新。');
              setUpdateDismissed(false);
              updateStateRef.current = 'available';
              setUpdateState('available');
            }, launchExitTimeoutMs);
            return;
          }
          onError(new Error('更新安装状态异常，请稍后重试'));
        })
        .catch(onError);
    } catch (error) {
      onError(error);
    }
  }, [updateInfo, clearLaunchFallbackTimer, launchExitTimeoutMs]);

  const handleCancelDownload = useCallback(() => {
    if (updateStateRef.current !== 'installing' || downloadProgress.phase !== 'downloading' || cancellingDownload) return;
    setCancellingDownload(true);
    try {
      Promise.resolve<unknown>(desktopBridge.cancelUpdateDownload?.())
        .then((accepted) => {
          if (mountedRef.current && accepted === false) {
            setCancellingDownload(false);
          }
        })
        .catch(() => {
          if (mountedRef.current) setCancellingDownload(false);
        });
    } catch {
      setCancellingDownload(false);
    }
  }, [downloadProgress.phase, cancellingDownload]);

  const updateStage = deriveUpdateStage(updateState, downloadProgress);
  const exposedProgress = updateState === 'installing' ? downloadProgress : null;

  const updateContextValue = useMemo<DesktopUpdateContextValue>(
    () => ({
      updateInfo,
      updateState,
      status: updateState,
      stage: updateStage,
      progress: exposedProgress,
      installError,
      cancellingDownload,
      checkForUpdates,
      installUpdate: handleInstallUpdate,
      cancelDownload: handleCancelDownload,
    }),
    [
      updateInfo,
      updateState,
      updateStage,
      exposedProgress,
      installError,
      cancellingDownload,
      checkForUpdates,
      handleInstallUpdate,
      handleCancelDownload,
    ],
  );

  if (phase === 'ready') {
    const isPortable = updateInfo?.installMode === 'portable';
    const isManualUpdate = isPortable || updateInfo?.installMode === 'manual';
    const hasNotes = typeof updateInfo?.notes === 'string' && updateInfo.notes.trim() !== '';
    const cancelLocked = downloadProgress.phase !== 'downloading';
    const progressHeadline = downloadProgress.phase === 'verifying'
      ? `正在校验 ${updateInfo?.version} 安装包完整性（SHA256）…`
      : downloadProgress.phase === 'launching'
        ? `校验通过，正在启动 ${updateInfo?.version} 安装程序，完成后将自动重启…`
        : `正在下载并安装 ${updateInfo?.version}，完成后将自动重启…`;

    return (
      <DesktopUpdateContext.Provider value={updateContextValue}>
        <div
          data-testid="desktop-startup-shell"
          className="flex min-h-dvh flex-col bg-surface-container text-on-surface min-[840px]:h-dvh min-[840px]:overflow-hidden"
        >
          {notice && (
            <div
              role="status"
              className="shrink-0 border-b border-outline-variant/50 bg-warning-container px-4 py-2.5 text-sm text-on-warning-container sm:px-6"
            >
              {notice}
            </div>
          )}
          {updateState === 'checking' && (
            <div
              role="status"
              className="shrink-0 border-b border-outline-variant/50 bg-surface-container-high px-4 py-2 text-sm text-on-surface-variant sm:px-6"
            >
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-hidden="true" />
                {updateLabels.checking}
              </span>
            </div>
          )}
          {updateState === 'installing' && updateInfo && (
            <div
              role="status"
              className="shrink-0 border-b border-outline-variant/50 bg-secondary-container/70 px-4 py-3 text-sm text-on-secondary-container sm:px-6"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 font-medium text-on-secondary-container">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                  {progressHeadline}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outlined"
                  disabled={cancelLocked || cancellingDownload}
                  onClick={handleCancelDownload}
                >
                  {downloadProgress.phase === 'launching'
                    ? '正在启动安装程序'
                    : cancelLocked
                      ? '校验中，无法取消'
                      : cancellingDownload
                        ? '正在取消…'
                        : updateLabels.cancelDownload}
                </Button>
              </div>
              <div className="mt-2.5 flex items-center gap-3">
                <div
                  role="progressbar"
                  aria-label="更新下载进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={downloadProgress.percent}
                  className="h-2 flex-1 overflow-hidden rounded-full bg-surface-container-highest"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-150 ease-md-emphasized"
                    style={{ width: `${downloadProgress.percent}%` }}
                  />
                </div>
                <span className="shrink-0 font-mono text-xs text-on-secondary-container tnum">
                  {downloadProgress.percent}%
                  {downloadProgress.total > 0
                    ? ` · ${formatBytes(downloadProgress.downloaded)} / ${formatBytes(downloadProgress.total)}`
                    : downloadProgress.downloaded > 0
                      ? ` · ${formatBytes(downloadProgress.downloaded)}`
                      : ''}
                </span>
              </div>
            </div>
          )}
          {updateState === 'available' && updateInfo && !updateDismissed && (
            <div
              role="status"
              className="shrink-0 border-b border-outline-variant/50 bg-surface-container-high px-4 py-3 text-sm text-on-surface sm:px-6"
            >
              <div className="mb-1.5 flex items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="font-semibold text-primary">{updateLabels.title} {updateInfo.version}</div>
                  {isPortable && (
                    <span className="rounded-full bg-secondary-container px-2.5 py-0.5 text-[11px] font-medium text-on-secondary-container">
                      便携版
                    </span>
                  )}
                  {Number(updateInfo.size) > 0 && (
                    <span className="text-xs text-on-surface-variant tnum">{formatBytes(Number(updateInfo.size))}</span>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="text"
                  onClick={() => setUpdateDismissed(true)}
                  className="h-7 px-2.5 text-xs text-on-surface-variant hover:text-on-surface"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  {updateLabels.dismiss}
                </Button>
              </div>
              <p className="mb-2.5 text-xs leading-relaxed text-on-surface-variant">
                {isPortable
                  ? '当前为便携版，不支持覆盖安装；点击下方按钮在浏览器中打开发布页面手动下载新版压缩包。'
                  : isManualUpdate
                    ? '点击下方按钮在浏览器中打开发布页面，下载适用于当前系统的新版安装包。'
                    : '点击下载并安装新版本，通过 SHA256 完整性校验后自动重启。'}
              </p>
              {hasNotes && (
                <div className="mb-2.5">
                  <button
                    type="button"
                    aria-expanded={notesExpanded}
                    onClick={() => setNotesExpanded((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  >
                    <ChevronDown className={`h-3.5 w-3.5 transition-transform duration-150 ${notesExpanded ? 'rotate-180' : ''}`} aria-hidden="true" />
                    {notesExpanded ? updateLabels.hideNotes : updateLabels.showNotes}
                  </button>
                  {notesExpanded && (
                    <div className="mt-2 max-h-60 overflow-y-auto rounded-[16px] bg-app-canvas p-3.5">
                      <Suspense fallback={<p className="text-xs text-on-surface-variant">正在加载更新说明…</p>}>
                        <LazyMarkdownContent content={updateInfo.notes} compact />
                      </Suspense>
                    </div>
                  )}
                </div>
              )}
              {cancelNotice && !installError && (
                <p className="mb-2.5 rounded-[12px] bg-surface-container px-3 py-1.5 text-xs text-on-surface-variant">
                  {cancelNotice}
                </p>
              )}
              {installError && (
                <p role="alert" className="mb-2.5 rounded-[12px] bg-error-container px-3 py-2 text-xs font-medium text-on-error-container">
                  更新失败：{installError}
                </p>
              )}
              <Button type="button" variant="filled" size="sm" onClick={handleInstallUpdate}>
                {isManualUpdate
                  ? <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  : <Download className="h-3.5 w-3.5" aria-hidden="true" />}
                {isManualUpdate ? updateLabels.openReleasePage : (installError ? '重试更新' : updateLabels.action)}
              </Button>
            </div>
          )}
          <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        </div>
      </DesktopUpdateContext.Provider>
    );
  }
  const failed = ['failed', 'stopped', 'unavailable'].includes(phase);
  const [title, description] = messages[phase];
  const recheck = () => { setPhase('checking'); setCheckVersion((version) => version + 1); };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface-container px-4 py-12 text-on-surface">
      <div className="w-full max-w-[420px] text-center">
        <img src="/logo.png" alt="超星学习通" className="mx-auto mb-4 h-16 w-16 rounded-[16px]" />
        <h1 className="mb-6 text-[19px] font-semibold tracking-tight text-on-surface">
          超星学习通 · 自动化学习助手
        </h1>
        <section
          role={failed ? 'alert' : 'status'}
          aria-live={failed ? 'assertive' : 'polite'}
          className="rounded-[28px] bg-app-canvas p-8 shadow-md-1"
        >
          {failed
            ? <AlertCircle className="mx-auto mb-4 h-8 w-8 text-error" aria-hidden="true" />
            : <Loader2 className="mx-auto mb-4 h-8 w-8 animate-spin text-primary" aria-hidden="true" />}
          <h2 className="text-lg font-semibold text-on-surface">{title}</h2>
          <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">{description}</p>
          {failed && hostError && (
            <p className="mt-3 break-words rounded-[12px] bg-error-container px-3.5 py-2.5 text-left text-sm leading-relaxed text-on-error-container">
              {hostError}
            </p>
          )}
          {failed && (
            <Button type="button" variant="filled" onClick={recheck} className="mt-6">
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {recheckLabel}
            </Button>
          )}
        </section>
      </div>
    </main>
  );
}
