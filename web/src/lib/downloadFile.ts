import {
  isAndroidShell,
  saveBase64FileOnAndroid,
  type AndroidSaveTarget,
} from './androidBridge';

export type DownloadTarget = AndroidSaveTarget;

export interface DownloadFileOptions {
  target?: DownloadTarget;
  mimeType?: string;
  revokeDelayMs?: number;
}

export interface DownloadFileResult {
  ok: boolean;
  displayPath?: string;
  error?: string;
  via: 'android' | 'browser';
}

interface ParsedDataUrl {
  mimeType: string;
  isBase64: boolean;
  body: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function parseDataUrl(dataUrl: string): ParsedDataUrl | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/^([^;]+)/);
  const mimeType = mimeMatch?.[1]?.trim() || 'application/octet-stream';
  const isBase64 = /;base64(?:$|;)/i.test(header);
  return { mimeType, isBase64, body };
}

export async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== 'string') {
          reject(new Error('无法读取文件内容'));
          return;
        }
        const commaIdx = reader.result.indexOf(',');
        resolve(commaIdx >= 0 ? reader.result.slice(commaIdx + 1) : reader.result);
      };
      reader.onerror = () => {
        reject(reader.error || new Error('读取文件内容失败'));
      };
      reader.readAsDataURL(blob);
    });
  }
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

export const DEFAULT_BLOB_REVOKE_DELAY_MS = 60_000;

function triggerBrowserBlobDownload(
  blob: Blob,
  filename: string,
  revokeDelayMs = DEFAULT_BLOB_REVOKE_DELAY_MS,
): DownloadFileResult {
  if (
    typeof document === 'undefined'
    || typeof URL === 'undefined'
    || typeof URL.createObjectURL !== 'function'
  ) {
    return {
      ok: false,
      error: '当前浏览器不支持自动下载',
      via: 'browser',
    };
  }
  try {
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors.
      }
    }, revokeDelayMs);
    return { ok: true, via: 'browser' };
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : '下载触发失败';
    return { ok: false, error: message, via: 'browser' };
  }
}

export async function downloadBlobFile(
  blob: Blob,
  filename: string,
  options: DownloadFileOptions = {},
): Promise<DownloadFileResult> {
  const target: DownloadTarget = options.target ?? 'downloads';
  const mimeType = options.mimeType || blob.type || 'application/octet-stream';

  if (isAndroidShell()) {
    try {
      const base64Data = await blobToBase64(blob);
      const saved = saveBase64FileOnAndroid(filename, mimeType, base64Data, target);
      return {
        ok: saved.ok,
        displayPath: saved.displayPath,
        error: saved.error,
        via: 'android',
      };
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : '文件编码失败';
      return { ok: false, error: message, via: 'android' };
    }
  }

  return triggerBrowserBlobDownload(blob, filename, options.revokeDelayMs);
}

export function triggerHttpDownload(
  url: string,
  filename?: string,
): DownloadFileResult {
  const via: 'android' | 'browser' = isAndroidShell() ? 'android' : 'browser';
  if (typeof document === 'undefined' || !url) {
    return { ok: false, error: '当前环境不支持直接下载', via };
  }
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    if (filename) anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return { ok: true, via };
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : '触发下载失败';
    return { ok: false, error: message, via };
  }
}

export async function downloadDataUrlFile(
  dataUrl: string,
  filename: string,
  options: DownloadFileOptions = {},
): Promise<DownloadFileResult> {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) {
    return {
      ok: false,
      error: '无效的数据链接',
      via: isAndroidShell() ? 'android' : 'browser',
    };
  }

  const mimeType = options.mimeType || parsed.mimeType;
  const target: DownloadTarget = options.target ?? 'downloads';

  if (isAndroidShell() && parsed.isBase64) {
    const cleanBase64 = parsed.body.replace(/\s+/g, '');
    const saved = saveBase64FileOnAndroid(filename, mimeType, cleanBase64, target);
    return {
      ok: saved.ok,
      displayPath: saved.displayPath,
      error: saved.error,
      via: 'android',
    };
  }

  try {
    let bytes: Uint8Array<ArrayBuffer>;
    if (parsed.isBase64) {
      bytes = base64ToBytes(parsed.body.replace(/\s+/g, ''));
    } else {
      const decoded = decodeURIComponent(parsed.body);
      const encoded = new TextEncoder().encode(decoded);
      const buffer = new ArrayBuffer(encoded.byteLength);
      bytes = new Uint8Array(buffer);
      bytes.set(encoded);
    }
    const blob = new Blob([bytes], { type: mimeType });
    return await downloadBlobFile(blob, filename, { ...options, mimeType });
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : '解析文件数据失败';
    return {
      ok: false,
      error: message,
      via: isAndroidShell() ? 'android' : 'browser',
    };
  }
}

export async function downloadTextFile(
  content: string,
  filename: string,
  mimeType = 'text/plain;charset=utf-8',
  options: Omit<DownloadFileOptions, 'mimeType'> = {},
): Promise<DownloadFileResult> {
  const blob = new Blob([content], { type: mimeType });
  return downloadBlobFile(blob, filename, { ...options, mimeType });
}
