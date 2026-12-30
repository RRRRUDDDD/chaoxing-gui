import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import DesktopStartup, { LAUNCH_EXIT_TIMEOUT_MS, type DesktopStartupProps } from './DesktopStartup';
import { desktopBridge, isTauriDesktop } from '../lib/desktopBridge';
import { recheckLabel, updateLabels } from '../lib/uiText';
import { useDesktopUpdate } from '../lib/updateContext';

vi.mock('../lib/desktopBridge', () => ({
  isTauriDesktop: vi.fn(),
  desktopBridge: {
    backendStatus: vi.fn(),
    checkUpdate: vi.fn(),
    installUpdate: vi.fn(),
    cancelUpdateDownload: vi.fn(),
    openReleasePage: vi.fn(),
    onUpdateDownloadProgress: vi.fn(),
  },
}));

const mockedIsTauri = isTauriDesktop as unknown as Mock;
const mockedBackendStatus = desktopBridge.backendStatus as unknown as Mock;
const mockedCheckUpdate = desktopBridge.checkUpdate as unknown as Mock;
const mockedInstallUpdate = desktopBridge.installUpdate as unknown as Mock;
const mockedCancelUpdateDownload = desktopBridge.cancelUpdateDownload as unknown as Mock;
const mockedOpenReleasePage = desktopBridge.openReleasePage as unknown as Mock;
const mockedOnUpdateDownloadProgress = desktopBridge.onUpdateDownloadProgress as unknown as Mock;

const deferred = <T = unknown>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = (time = 0) => act(async () => { await vi.advanceTimersByTimeAsync(time); });
const show = (strict = false, extra: Partial<DesktopStartupProps> = {}) => {
  const content = <DesktopStartup intervalMs={100} readyIntervalMs={100} {...extra}><div>业务界面</div></DesktopStartup>;
  return render(strict ? <React.StrictMode>{content}</React.StrictMode> : content);
};

let progressHandler: ((payload: Record<string, unknown>) => void) | null = null;
beforeEach(() => {
  vi.useFakeTimers();
  progressHandler = null;
  mockedIsTauri.mockReset().mockReturnValue(true);
  mockedBackendStatus.mockReset();
  mockedCheckUpdate.mockReset().mockResolvedValue(null);
  mockedInstallUpdate.mockReset().mockResolvedValue({ status: 'launched' });
  mockedCancelUpdateDownload.mockReset().mockResolvedValue(true);
  mockedOpenReleasePage.mockReset().mockResolvedValue(undefined);
  mockedOnUpdateDownloadProgress.mockReset().mockImplementation((handler: (payload: Record<string, unknown>) => void) => {
    progressHandler = handler;
    return Promise.resolve(() => {});
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('desktop startup', () => {
  it('renders the browser app immediately without querying desktop status', async () => {
    mockedIsTauri.mockReturnValue(false);
    show();
    expect(screen.getByText('业务界面')).toBeTruthy();
    await tick(1000);
    expect(mockedBackendStatus).not.toHaveBeenCalled();
  });

  it('mounts the app only after readiness and continues watching for service death', async () => {
    mockedBackendStatus.mockResolvedValueOnce({ phase: 'starting' }).mockResolvedValueOnce({ phase: 'ready' }).mockResolvedValue({ phase: 'failed', error: 'exit code fixture' });
    show();
    expect(screen.queryByText('业务界面')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('正在');
    await tick();
    expect(screen.queryByText('业务界面')).toBeNull();
    await tick(100);
    expect(screen.getByText('业务界面')).toBeTruthy();
    await tick(100);
    expect(screen.queryByText('业务界面')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('服务');
    expect(screen.getByRole('alert').textContent).toContain('exit code fixture');
    expect(screen.getByRole('button', { name: recheckLabel })).toBeTruthy();
  });

  it('slows the readiness watch down once the service is ready', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    show(false, { readyIntervalMs: 1000 });
    await tick();
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    await tick(100);
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    await tick(900);
    expect(mockedBackendStatus).toHaveBeenCalledTimes(2);
  });

  it('serializes slow status queries, including StrictMode effect replay', async () => {
    const pending = deferred();
    mockedBackendStatus.mockReturnValueOnce(pending.promise).mockResolvedValue({ phase: 'ready' });
    show(true);
    await tick(1000);
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    expect(screen.queryByText('业务界面')).toBeNull();
    await act(async () => pending.resolve({ phase: 'starting' }));
    await tick(99);
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    await tick(1);
    expect(mockedBackendStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText('业务界面')).toBeTruthy();
  });

  it.each(['failed', 'stopped'])('shows an actionable Chinese %s state and only rereads on recheck', async (phase) => {
    mockedBackendStatus.mockResolvedValueOnce({ phase, error: 'raw runtime diagnostics' }).mockResolvedValue({ phase: 'ready' });
    show();
    await tick();
    expect(screen.getByRole('alert').textContent).toContain(phase === 'failed' ? '失败' : '停止');
    expect(screen.queryByText('业务界面')).toBeNull();
    await tick(1000);
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: recheckLabel }));
    await tick();
    expect(mockedBackendStatus).toHaveBeenCalledTimes(2);
    expect(screen.getByText('业务界面')).toBeTruthy();
  });

  it.each([new Error('invoke error'), { phase: 'unknown' }, undefined])('retries on a transient status read failure instead of tearing down the app (%s)', async (value) => {
    if (value instanceof Error) mockedBackendStatus.mockRejectedValue(value);
    else mockedBackendStatus.mockResolvedValue(value);
    show();
    await tick();
    // First failure: a retry is scheduled, not the unavailable state.
    expect(screen.queryByText('业务界面')).toBeNull();
    expect(screen.queryByRole('button', { name: recheckLabel })).toBeNull();
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each([new Error('invoke error'), { phase: 'unknown' }, undefined])('goes unavailable only after two consecutive failures (%s)', async (value) => {
    if (value instanceof Error) mockedBackendStatus.mockRejectedValue(value);
    else mockedBackendStatus.mockResolvedValue(value);
    show();
    await tick();
    expect(vi.getTimerCount()).toBe(1);
    await tick(100);
    expect(screen.getByRole('alert').textContent).toContain('无法读取服务状态');
    expect(screen.queryByText('业务界面')).toBeNull();
    expect(screen.getByRole('button', { name: recheckLabel })).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never opens the app when runtime initialization throws', async () => {
    mockedIsTauri.mockImplementation(() => { throw new Error('initialization'); });
    show();
    await tick();
    expect(screen.queryByText('业务界面')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(mockedBackendStatus).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)('ignores a late status %s after unmount and cancels timers', async (completion) => {
    const pending = deferred();
    mockedBackendStatus.mockReturnValue(pending.promise);
    const view = show();
    await tick();
    view.unmount();
    await act(async () => {
      if (completion === 'resolve') pending.resolve({ phase: 'ready' });
      else pending.reject(new Error('late'));
    });
    await tick(1000);
    expect(mockedBackendStatus).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.queryByText('业务界面')).toBeNull();
  });

  it('unmounts the app while the service stops, then reports the stopped state', async () => {
    mockedBackendStatus.mockResolvedValueOnce({ phase: 'ready' }).mockResolvedValueOnce({ phase: 'stopping' }).mockResolvedValue({ phase: 'stopped' });
    const view = show();
    await tick();
    expect(screen.getByText('业务界面')).toBeTruthy();
    await tick(100);
    expect(screen.queryByText('业务界面')).toBeNull();
    await tick(100);
    expect(screen.getByRole('alert').textContent).toContain('停止');
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows a host failure reason as text, including a host failure instruction', async () => {
    const error = '请先关闭旧版桌面应用，再重新打开。<img src=x onerror=alert(1)>';
    mockedBackendStatus.mockResolvedValue({ phase: 'failed', error });
    show();
    await tick();
    expect(screen.getByRole('alert').textContent).toContain(error);
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it('keeps an import warning visible after the business app becomes ready', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready', notice: '旧账号记录无法导入，请重新登录。' });
    show();
    await tick();
    expect(screen.getByText('业务界面')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('旧账号记录无法导入');
  });

  it('checks for updates once the backend is ready', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    show();
    await tick();
    await tick(10);
    expect(mockedCheckUpdate).toHaveBeenCalledOnce();
    expect(mockedCheckUpdate).toHaveResolvedWith(null);
  });

  it('does not check for updates in the browser runtime', async () => {
    mockedIsTauri.mockReturnValue(false);
    show();
    await tick(1000);
    expect(mockedCheckUpdate).not.toHaveBeenCalled();
  });

  it('shows an update banner when a newer version is available', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.4.0',
      notes: '## 更新内容',
      downloadUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.4.0/chaoxing-gui-setup-1.4.0-windows-x64.exe',
      size: 44977885,
    });
    show();
    await tick();
    await tick(10);
    expect(screen.getByText((_content, element) => element?.textContent === `${updateLabels.title} 1.4.0`)).toBeTruthy();
    expect(screen.getByRole('button', { name: updateLabels.action })).toBeTruthy();
    expect(screen.getByText('业务界面')).toBeTruthy();
  });

  it('hides the update banner when the current version is up-to-date', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue(null);
    show();
    await tick();
    await tick(10);
    expect(screen.queryByText(updateLabels.title)).toBeNull();
    expect(screen.getByText('业务界面')).toBeTruthy();
  });

  it('shows a checking state while the update check is in flight', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    const pending = deferred();
    mockedCheckUpdate.mockReturnValue(pending.promise);
    show();
    await tick();
    expect(screen.getByText(updateLabels.checking)).toBeTruthy();
    await act(async () => pending.resolve(null));
    await tick(10);
    expect(screen.queryByText(updateLabels.checking)).toBeNull();
  });

  it('shows installing feedback and allows retry when installUpdate fails', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.4.0',
      downloadUrl: 'https://example.com/setup.exe',
    });
    const pending = deferred();
    mockedInstallUpdate.mockReturnValueOnce(pending.promise);
    show();
    await tick();
    await tick(10);

    fireEvent.click(screen.getByRole('button', { name: updateLabels.action }));
    expect(screen.getByText(/正在下载并安装 1\.4\.0/)).toBeTruthy();

    await act(async () => pending.reject(new Error('校验失败')));
    await tick(10);
    expect(screen.getByRole('alert').textContent).toContain('校验失败');
    expect(screen.getByRole('button', { name: '重试更新' })).toBeTruthy();
  });

  it('expands release notes and dismisses the update banner on demand', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.5.0',
      notes: '## 1.5.0\n- 强制 SHA256 校验',
      downloadUrl: 'https://example.com/setup.exe',
      size: 1024 * 1024,
      sha256: 'a'.repeat(64),
      installMode: 'nsis',
      releasePageUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.5.0',
    });
    show();
    await tick();
    await tick(10);

    expect(screen.queryByText(/强制 SHA256 校验/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: updateLabels.showNotes }));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByRole('heading', { level: 2, name: '1.5.0' })).toBeTruthy();
    expect(screen.getByText(/强制 SHA256 校验/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: updateLabels.hideNotes }));
    expect(screen.queryByText(/强制 SHA256 校验/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: updateLabels.dismiss }));
    expect(screen.queryByText(/发现新版本/)).toBeNull();
  });

  it('renders GitHub release notes with Markdown formatting and blocks unsafe links', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.6.0',
      notes: [
        '## 新特性',
        '- 支持 **Markdown** 语法与 `ETag` 缓存',
        '- [x] 修复 `403` 限流问题',
        '- 详见 [发布说明](https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.6.0)',
        '- 忽略 [危险链接](javascript:alert(1)) 和 <script>alert(1)</script>',
        '',
        '> **Full Changelog**: https://github.com/RRRRUDDDD/chaoxing-gui/compare/v1.5.0...v1.6.0',
      ].join('\n'),
      downloadUrl: 'https://example.com/setup.exe',
      size: 1024 * 1024,
      sha256: 'a'.repeat(64),
      installMode: 'nsis',
      releasePageUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.6.0',
    });
    show();
    await tick();
    await tick(10);

    fireEvent.click(screen.getByRole('button', { name: updateLabels.showNotes }));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.getByRole('heading', { level: 2, name: '新特性' })).toBeTruthy();
    expect(screen.getByText('Markdown').tagName).toBe('STRONG');
    expect(screen.getByText('ETag').tagName).toBe('CODE');
    expect(screen.getByRole('link', { name: '发布说明' }).getAttribute('href'))
      .toBe('https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.6.0');
    expect(screen.getByRole('link', { name: 'https://github.com/RRRRUDDDD/chaoxing-gui/compare/v1.5.0...v1.6.0' }))
      .toBeTruthy();
    expect(screen.queryByRole('link', { name: '危险链接' })).toBeNull();
    expect(document.querySelector('script')).toBeNull();
  });

  it('renders download progress, cancels during download, and locks cancel while verifying', async () => {
    const sha = 'b'.repeat(64);
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.5.0',
      notes: '',
      downloadUrl: 'https://example.com/setup.exe',
      size: 10 * 1024 * 1024,
      sha256: sha,
      installMode: 'nsis',
      releasePageUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.5.0',
    });
    const firstInstall = deferred();
    const secondInstall = deferred();
    mockedInstallUpdate
      .mockReturnValueOnce(firstInstall.promise)
      .mockReturnValueOnce(secondInstall.promise);
    show();
    await tick();
    await tick(10);

    fireEvent.click(screen.getByRole('button', { name: updateLabels.action }));
    expect(mockedInstallUpdate).toHaveBeenCalledWith('https://example.com/setup.exe', '1.5.0', sha);

    await act(async () => {
      progressHandler!({ downloaded: 5 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 50, phase: 'downloading' });
    });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText(/50% · 5\.0 MB \/ 10\.0 MB/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: updateLabels.cancelDownload }));
    expect(mockedCancelUpdateDownload).toHaveBeenCalledOnce();

    await act(async () => firstInstall.resolve({ status: 'cancelled' }));
    await tick(10);
    expect(screen.getByText(/已取消下载/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    // Retry and verify cancel button locks during verifying phase
    fireEvent.click(screen.getByRole('button', { name: updateLabels.action }));
    await act(async () => {
      progressHandler!({ downloaded: 10 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 100, phase: 'verifying' });
    });
    const lockedButton = screen.getByRole<HTMLButtonElement>('button', { name: '校验中，无法取消' });
    expect(lockedButton.disabled).toBe(true);
    expect(screen.getByText(/正在校验 1\.5\.0 安装包完整性/)).toBeTruthy();
  });

  it('opens the release page instead of running NSIS installer for portable builds', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.5.0',
      notes: 'portable release',
      downloadUrl: 'https://example.com/setup.exe',
      size: 0,
      sha256: '',
      installMode: 'portable',
      releasePageUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.5.0',
    });
    show();
    await tick();
    await tick(10);

    expect(screen.getByText('便携版')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: updateLabels.openReleasePage }));
    expect(mockedOpenReleasePage).toHaveBeenCalledOnce();
    expect(mockedInstallUpdate).not.toHaveBeenCalled();
  });

  it('opens the release page without a portable badge for Linux/macOS manual builds', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.6.1',
      notes: 'linux and macos release',
      downloadUrl: '',
      size: 0,
      sha256: '',
      installMode: 'manual',
      releasePageUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/tag/v1.6.1',
    });
    show();
    await tick();
    await tick(10);

    expect(screen.queryByText('便携版')).toBeNull();
    expect(screen.getByText(/下载适用于当前系统的新版安装包/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: updateLabels.openReleasePage }));
    expect(mockedOpenReleasePage).toHaveBeenCalledOnce();
    expect(mockedInstallUpdate).not.toHaveBeenCalled();
  });

  it('handles Launched installer handoff and recovers via fallback timeout if host fails to exit', async () => {
    const sha = 'c'.repeat(64);
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.7.0',
      notes: '',
      downloadUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.7.0/setup.exe',
      size: 8 * 1024 * 1024,
      sha256: sha,
      installMode: 'nsis',
    });
    const pendingInstall = deferred();
    mockedInstallUpdate.mockReturnValueOnce(pendingInstall.promise);

    function UpdateContextProbe() {
      const ctx = useDesktopUpdate();
      return (
        <div data-testid="update-ctx-probe">
          {JSON.stringify({
            status: ctx?.status,
            stage: ctx?.stage,
            progress: ctx?.progress,
            installError: ctx?.installError,
          })}
        </div>
      );
    }

    render(
      <DesktopStartup intervalMs={100} readyIntervalMs={60_000}>
        <UpdateContextProbe />
      </DesktopStartup>,
    );
    await tick();
    await tick(10);

    fireEvent.click(screen.getByRole('button', { name: updateLabels.action }));

    await act(async () => {
      progressHandler!({ downloaded: 4 * 1024 * 1024, total: 8 * 1024 * 1024, percent: 50, phase: 'downloading' });
    });
    expect(JSON.parse(screen.getByTestId('update-ctx-probe').textContent || '{}')).toEqual({
      status: 'installing',
      stage: 'downloading',
      progress: { downloaded: 4 * 1024 * 1024, total: 8 * 1024 * 1024, percent: 50, phase: 'downloading' },
      installError: '',
    });

    await act(async () => {
      pendingInstall.resolve({ status: 'launched' });
    });
    await tick(10);

    expect(screen.getByText(/校验通过，正在启动 1\.7\.0 安装程序/)).toBeTruthy();
    const launchBtn = screen.getByRole<HTMLButtonElement>('button', { name: '正在启动安装程序' });
    expect(launchBtn.disabled).toBe(true);
    expect(JSON.parse(screen.getByTestId('update-ctx-probe').textContent || '{}')).toEqual({
      status: 'installing',
      stage: 'launching',
      progress: { downloaded: 8 * 1024 * 1024, total: 8 * 1024 * 1024, percent: 100, phase: 'launching' },
      installError: '',
    });

    // Advance past LAUNCH_EXIT_TIMEOUT_MS -> UI must recover out of installing with actionable fallback
    await tick(LAUNCH_EXIT_TIMEOUT_MS);
    expect(screen.getByRole('alert').textContent).toContain('安装程序已启动，但应用未能自动退出');
    expect(screen.getByRole('button', { name: '重试更新' })).toBeTruthy();
    expect(JSON.parse(screen.getByTestId('update-ctx-probe').textContent || '{}')).toEqual({
      status: 'available',
      stage: 'available',
      progress: null,
      installError: '安装程序已启动，但应用未能自动退出。请手动关闭本应用后继续安装，或重试更新。',
    });
  });

  it('recovers out of installing state if installUpdate resolves with an unexpected outcome', async () => {
    mockedBackendStatus.mockResolvedValue({ phase: 'ready' });
    mockedCheckUpdate.mockResolvedValue({
      version: '1.7.0',
      downloadUrl: 'https://github.com/RRRRUDDDD/chaoxing-gui/releases/download/v1.7.0/setup.exe',
      sha256: 'd'.repeat(64),
      installMode: 'nsis',
    });
    mockedInstallUpdate.mockResolvedValueOnce({});

    show();
    await tick();
    await tick(10);

    fireEvent.click(screen.getByRole('button', { name: updateLabels.action }));
    await tick(10);

    expect(screen.getByRole('alert').textContent).toContain('更新安装状态异常');
    expect(screen.getByRole('button', { name: '重试更新' })).toBeTruthy();
  });
});
