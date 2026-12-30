import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAndroidShellInfo,
  isAndroidShell,
  openAndroidDownloadsFolder,
  requestAndroidIgnoreBatteryOptimizations,
  requestAndroidNotificationPermission,
  saveBase64FileOnAndroid,
  syncAndroidThemeBars,
  type AndroidShellNativeBridge,
} from './androidBridge';

type WindowWithAndroid = Window & { cxAndroid?: Partial<AndroidShellNativeBridge> };

function setAndroidBridge(bridge?: Partial<AndroidShellNativeBridge>): void {
  const win = window as WindowWithAndroid;
  if (bridge === undefined) {
    delete win.cxAndroid;
  } else {
    win.cxAndroid = bridge;
  }
}

afterEach(() => {
  setAndroidBridge(undefined);
  vi.restoreAllMocks();
});

describe('androidBridge', () => {
  it('detects Android shell presence accurately', () => {
    expect(isAndroidShell()).toBe(false);
    expect(getAndroidShellInfo()).toBeNull();

    setAndroidBridge({} as Partial<AndroidShellNativeBridge>);
    expect(isAndroidShell()).toBe(false);

    setAndroidBridge({
      getShellInfo: vi.fn(() => JSON.stringify({
        platform: 'android',
        versionName: '1.6.0',
        versionCode: 160,
        defaultDownloadDir: '/storage/emulated/0/Android/data/com.chaoxing.gui/files/Download',
        ignoringBatteryOptimizations: false,
        notificationsEnabled: true,
        sdkInt: 34,
      })),
    });

    expect(isAndroidShell()).toBe(true);
    expect(getAndroidShellInfo()).toEqual({
      platform: 'android',
      versionName: '1.6.0',
      versionCode: 160,
      defaultDownloadDir: '/storage/emulated/0/Android/data/com.chaoxing.gui/files/Download',
      ignoringBatteryOptimizations: false,
      notificationsEnabled: true,
      sdkInt: 34,
    });
  });

  it('returns null from getAndroidShellInfo on invalid JSON, wrong platform, or exception', () => {
    setAndroidBridge({ getShellInfo: vi.fn(() => '{bad json') });
    expect(getAndroidShellInfo()).toBeNull();

    setAndroidBridge({ getShellInfo: vi.fn(() => JSON.stringify({ platform: 'ios' })) });
    expect(getAndroidShellInfo()).toBeNull();

    setAndroidBridge({
      getShellInfo: vi.fn(() => {
        throw new Error('bridge disconnected');
      }),
    });
    expect(getAndroidShellInfo()).toBeNull();
  });

  it('handles saveBase64FileOnAndroid success, error, malformed JSON, and missing bridge', () => {
    expect(saveBase64FileOnAndroid('qr.png', 'image/png', 'AAAA', 'gallery')).toEqual({
      ok: false,
      error: 'Android 原生文件保存接口不可用',
    });

    const saveBase64File = vi.fn(() => JSON.stringify({
      ok: true,
      displayPath: 'Pictures/Chaoxing/qr.png',
    }));
    setAndroidBridge({ saveBase64File });

    expect(saveBase64FileOnAndroid('qr.png', 'image/png', 'AAAA', 'gallery')).toEqual({
      ok: true,
      displayPath: 'Pictures/Chaoxing/qr.png',
      error: undefined,
    });
    expect(saveBase64File).toHaveBeenCalledWith('qr.png', 'image/png', 'AAAA', 'gallery');

    saveBase64File.mockReturnValueOnce(JSON.stringify({ ok: false, error: '存储空间不足' }));
    expect(saveBase64FileOnAndroid('logs.log', 'text/plain', 'BBBB', 'downloads')).toEqual({
      ok: false,
      displayPath: undefined,
      error: '存储空间不足',
    });

    saveBase64File.mockReturnValueOnce('not-json');
    expect(saveBase64FileOnAndroid('logs.log', 'text/plain', 'BBBB', 'downloads').ok).toBe(false);

    saveBase64File.mockImplementationOnce(() => {
      throw new Error('IPC error');
    });
    expect(saveBase64FileOnAndroid('logs.log', 'text/plain', 'BBBB', 'downloads')).toEqual({
      ok: false,
      error: 'IPC error',
    });
  });

  it('forwards syncAndroidThemeBars safely and swallows native errors', () => {
    expect(() => syncAndroidThemeBars(true)).not.toThrow();

    const syncThemeBars = vi.fn();
    setAndroidBridge({ syncThemeBars });
    syncAndroidThemeBars(true);
    syncAndroidThemeBars(false);
    expect(syncThemeBars).toHaveBeenNthCalledWith(1, true);
    expect(syncThemeBars).toHaveBeenNthCalledWith(2, false);

    syncThemeBars.mockImplementationOnce(() => {
      throw new Error('native crash');
    });
    expect(() => syncAndroidThemeBars(true)).not.toThrow();
  });

  it('parses openDownloadsFolder, battery optimization, and notification permission responses', () => {
    expect(openAndroidDownloadsFolder().ok).toBe(false);
    expect(requestAndroidIgnoreBatteryOptimizations().ok).toBe(false);
    expect(requestAndroidNotificationPermission().ok).toBe(false);

    setAndroidBridge({
      openDownloadsFolder: vi.fn(() => JSON.stringify({ ok: true })),
      requestIgnoreBatteryOptimizations: vi.fn(() => JSON.stringify({ ok: true, ignoring: true })),
      requestNotificationPermission: vi.fn(() => JSON.stringify({ ok: true, granted: false })),
    });

    expect(openAndroidDownloadsFolder()).toEqual({ ok: true, error: undefined });
    expect(requestAndroidIgnoreBatteryOptimizations()).toEqual({ ok: true, ignoring: true, error: undefined });
    expect(requestAndroidNotificationPermission()).toEqual({ ok: true, granted: false, error: undefined });
  });
});
