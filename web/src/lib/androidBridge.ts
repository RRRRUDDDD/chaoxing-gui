export type AndroidSaveTarget = 'gallery' | 'downloads';

export interface AndroidShellInfo {
  platform: 'android';
  versionName: string;
  versionCode: number;
  defaultDownloadDir: string;
  ignoringBatteryOptimizations: boolean;
  notificationsEnabled: boolean;
  sdkInt: number;
}

export interface AndroidSaveFileResult {
  ok: boolean;
  displayPath?: string;
  error?: string;
}

export interface AndroidActionResult {
  ok: boolean;
  error?: string;
}

export interface AndroidBatteryOptimizationResult {
  ok: boolean;
  ignoring?: boolean;
  error?: string;
}

export interface AndroidNotificationPermissionResult {
  ok: boolean;
  granted?: boolean;
  error?: string;
}

export interface AndroidReauthResult {
  ok: boolean;
  reauthenticated?: boolean;
  reloading?: boolean;
  error?: string;
}

export interface AndroidShellNativeBridge {
  getShellInfo(): string;
  saveBase64File(filename: string, mimeType: string, base64Data: string, target: AndroidSaveTarget): string;
  reauthenticate?(): string;
  syncThemeBars(isDark: boolean): void;
  openDownloadsFolder(): string;
  shareFile?(filePath: string, mimeType?: string): string;
  openFile?(filePath: string, mimeType?: string): string;
  exportToDownloads?(filePath: string, filename?: string, mimeType?: string): string;
  requestIgnoreBatteryOptimizations(): string;
  requestNotificationPermission(): string;
}

type WindowWithAndroidBridge = Window & {
  cxAndroid?: Partial<AndroidShellNativeBridge>;
};

function getAndroidBridge(): Partial<AndroidShellNativeBridge> | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as WindowWithAndroidBridge).cxAndroid;
  if (!candidate || typeof candidate !== 'object') return null;
  if (
    typeof candidate.getShellInfo === 'function'
    || typeof candidate.saveBase64File === 'function'
    || typeof candidate.syncThemeBars === 'function'
    || typeof candidate.openDownloadsFolder === 'function'
    || typeof candidate.requestIgnoreBatteryOptimizations === 'function'
    || typeof candidate.requestNotificationPermission === 'function'
  ) {
    return candidate;
  }
  return null;
}

function parseBridgeJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function extractBridgeError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

export function isAndroidShell(): boolean {
  return getAndroidBridge() !== null;
}

export function getAndroidShellInfo(): AndroidShellInfo | null {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.getShellInfo !== 'function') return null;
  try {
    const parsed = parseBridgeJson(bridge.getShellInfo());
    if (!parsed || parsed.platform !== 'android') return null;
    return {
      platform: 'android',
      versionName: typeof parsed.versionName === 'string' ? parsed.versionName : '',
      versionCode: typeof parsed.versionCode === 'number' && Number.isFinite(parsed.versionCode)
        ? parsed.versionCode
        : 0,
      defaultDownloadDir: typeof parsed.defaultDownloadDir === 'string' ? parsed.defaultDownloadDir : '',
      ignoringBatteryOptimizations: parsed.ignoringBatteryOptimizations === true,
      notificationsEnabled: parsed.notificationsEnabled === true,
      sdkInt: typeof parsed.sdkInt === 'number' && Number.isFinite(parsed.sdkInt) ? parsed.sdkInt : 0,
    };
  } catch {
    return null;
  }
}

export function saveBase64FileOnAndroid(
  filename: string,
  mimeType: string,
  base64Data: string,
  target: AndroidSaveTarget,
): AndroidSaveFileResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.saveBase64File !== 'function') {
    return { ok: false, error: 'Android 原生文件保存接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.saveBase64File(filename, mimeType, base64Data, target));
    if (!parsed) {
      return { ok: false, error: 'Android 文件保存返回数据异常' };
    }
    return {
      ok: parsed.ok === true,
      displayPath: typeof parsed.displayPath === 'string' && parsed.displayPath ? parsed.displayPath : undefined,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, 'Android 文件保存失败') };
  }
}

export function reauthenticateAndroidShell(): AndroidReauthResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.reauthenticate !== 'function') {
    return { ok: false, error: 'Android 重认证接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.reauthenticate());
    if (!parsed) {
      return { ok: false, error: 'Android 重认证返回数据异常' };
    }
    return {
      ok: parsed.ok === true,
      reauthenticated: parsed.reauthenticated === true,
      reloading: parsed.reloading === true,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, 'Android 重认证失败') };
  }
}

export function syncAndroidThemeBars(isDark: boolean): void {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.syncThemeBars !== 'function') return;
  try {
    bridge.syncThemeBars(Boolean(isDark));
  } catch {
    // Ignore native theme bar sync errors so theme switching never breaks.
  }
}

export function openAndroidDownloadsFolder(): AndroidActionResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.openDownloadsFolder !== 'function') {
    return { ok: false, error: 'Android 下载目录接口不可用' };
  }
  try {
    const raw: unknown = bridge.openDownloadsFolder();
    if (typeof raw === 'boolean') {
      return { ok: raw, error: raw ? undefined : '无法打开下载目录' };
    }
    const parsed = parseBridgeJson(raw);
    if (!parsed) {
      return { ok: false, error: '打开下载目录返回数据异常' };
    }
    return {
      ok: parsed.ok === true,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '打开下载目录失败') };
  }
}

export function shareAndroidFile(filePath: string, mimeType = ''): AndroidActionResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.shareFile !== 'function') {
    return { ok: false, error: 'Android 文件分享接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.shareFile(filePath, mimeType));
    if (!parsed) return { ok: false, error: '分享文件返回数据异常' };
    return {
      ok: parsed.ok === true,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '分享文件失败') };
  }
}

export function openAndroidFile(filePath: string, mimeType = ''): AndroidActionResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.openFile !== 'function') {
    return { ok: false, error: 'Android 打开文件接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.openFile(filePath, mimeType));
    if (!parsed) return { ok: false, error: '打开文件返回数据异常' };
    return {
      ok: parsed.ok === true,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '打开文件失败') };
  }
}

export function exportAndroidFileToDownloads(
  filePath: string,
  filename = '',
  mimeType = '',
): AndroidSaveFileResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.exportToDownloads !== 'function') {
    return { ok: false, error: 'Android 导出下载接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.exportToDownloads(filePath, filename, mimeType));
    if (!parsed) return { ok: false, error: '导出文件返回数据异常' };
    return {
      ok: parsed.ok === true,
      displayPath: typeof parsed.displayPath === 'string' && parsed.displayPath ? parsed.displayPath : undefined,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '导出文件失败') };
  }
}

export function requestAndroidIgnoreBatteryOptimizations(): AndroidBatteryOptimizationResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.requestIgnoreBatteryOptimizations !== 'function') {
    return { ok: false, error: 'Android 电池优化接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.requestIgnoreBatteryOptimizations());
    if (!parsed) {
      return { ok: false, error: '电池优化设置返回数据异常' };
    }
    return {
      ok: parsed.ok === true,
      ignoring: typeof parsed.ignoring === 'boolean' ? parsed.ignoring : undefined,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '打开电池优化设置失败') };
  }
}

export function requestAndroidNotificationPermission(): AndroidNotificationPermissionResult {
  const bridge = getAndroidBridge();
  if (!bridge || typeof bridge.requestNotificationPermission !== 'function') {
    return { ok: false, error: 'Android 通知权限接口不可用' };
  }
  try {
    const parsed = parseBridgeJson(bridge.requestNotificationPermission());
    if (!parsed) {
      return { ok: false, error: '通知权限请求返回数据异常' };
    }
    return {
      ok: parsed.ok === true,
      granted: typeof parsed.granted === 'boolean' ? parsed.granted : undefined,
      error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
    };
  } catch (err) {
    return { ok: false, error: extractBridgeError(err, '请求通知权限失败') };
  }
}
