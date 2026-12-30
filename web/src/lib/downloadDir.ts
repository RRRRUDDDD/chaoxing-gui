import { getAndroidShellInfo, isAndroidShell } from './androidBridge';

export const DEFAULT_DOWNLOAD_DIR = 'D:\\Download';
const STORAGE_KEY = 'chaoxing_download_dir';

export type DownloadDirStorage = Pick<Storage, 'getItem' | 'setItem'> | null;

// 下载目录是本机偏好，保存在 WebView 的 localStorage 里，与账号无关。
const getStorage = (): DownloadDirStorage => (typeof window === 'undefined' ? null : window.localStorage);

export function getDefaultDownloadDir(): string {
  if (isAndroidShell()) {
    const androidDir = getAndroidShellInfo()?.defaultDownloadDir?.trim();
    if (androidDir) return androidDir;
  }
  return DEFAULT_DOWNLOAD_DIR;
}

export function loadDownloadDir(storage: DownloadDirStorage = getStorage()): string {
  const fallback = getDefaultDownloadDir();
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    return typeof saved === 'string' && saved.trim() ? saved.trim() : fallback;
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
