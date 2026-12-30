import { getAndroidShellInfo, isAndroidShell } from './androidBridge';
import { getCapabilitiesSnapshot } from './capabilities';

export const DEFAULT_DOWNLOAD_DIR = 'D:\\Download';
const STORAGE_KEY = 'chaoxing_download_dir';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

export type DownloadDirStorage = Pick<Storage, 'getItem' | 'setItem'> | null;

// 下载目录是本机偏好，保存在 WebView 的 localStorage 里，与账号无关。
const getStorage = (): DownloadDirStorage => (typeof window === 'undefined' ? null : window.localStorage);

export function getDefaultDownloadDir(): string {
  if (isAndroidShell()) {
    const androidDir = getAndroidShellInfo()?.defaultDownloadDir?.trim();
    if (androidDir) return androidDir;
  }
  const caps = getCapabilitiesSnapshot();
  if (caps.default_download_dir?.trim()) {
    return caps.default_download_dir.trim();
  }
  if (caps.platform === 'windows') {
    return DEFAULT_DOWNLOAD_DIR;
  }
  return '';
}

export function loadDownloadDir(storage: DownloadDirStorage = getStorage()): string {
  const fallback = getDefaultDownloadDir();
  const caps = getCapabilitiesSnapshot();
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (typeof saved === 'string' && saved.trim()) {
      const trimmed = saved.trim();
      // Prevent stale Windows drive paths (e.g. D:\Download) from causing HTTP 400 on Android/POSIX backends.
      if (caps.platform !== 'windows' && WINDOWS_DRIVE_RE.test(trimmed)) {
        return fallback;
      }
      return trimmed;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function saveDownloadDir(value: string, storage: DownloadDirStorage = getStorage()): string {
  const trimmed = value.trim();
  try {
    storage?.setItem(STORAGE_KEY, trimmed);
  } catch {
    // 存储不可用时仅保留本次会话内的输入。
  }
  return trimmed;
}
