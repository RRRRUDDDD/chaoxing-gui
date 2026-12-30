import {
  getErrorMessage,
  type AttachedImage,
  type PrepareAttachedImagesOptions,
  type PrepareAttachedImagesResult,
} from './types';

export type {
  AttachedImage,
  PrepareAttachedImagesOptions,
  PrepareAttachedImagesResult,
} from './types';

export const MAX_ATTACHED_IMAGES = 3;
export const MAX_IMAGE_EDGE = 1600;
export const MAX_SINGLE_IMAGE_BYTES = 800 * 1024; // 800 KB
export const MAX_TOTAL_IMAGES_BASE64_BYTES = Math.floor(2.4 * 1024 * 1024); // ~2.4 MiB (< 4 MiB Tauri proxy cap)

const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
]);

const ALLOWED_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif)$/i;

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片文件失败'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片解码失败'));
    img.src = dataUrl;
  });
}

function normalizeMime(rawMime: string | undefined): string {
  const low = String(rawMime || '').trim().toLowerCase();
  if (low === 'image/jpg') return 'image/jpeg';
  return low;
}

export function estimateDataUrlBytes(dataUrl: string | null | undefined): number {
  return new Blob([String(dataUrl || '')]).size;
}

/**
 * Compress an image file strictly into a `data:` URL (never `blob:`)
 * to comply with Tauri CSP `img-src 'self' data:`.
 */
export async function compressImageFile(file: File | null | undefined): Promise<AttachedImage> {
  if (!file) throw new Error('未选择图片文件');
  const mime = normalizeMime(file.type);
  const fileName = String(file.name || '');
  const hasAllowedExt = ALLOWED_IMAGE_EXT_RE.test(fileName);
  if (mime && !ALLOWED_MIME_TYPES.has(mime) && !hasAllowedExt) {
    throw new Error('仅支持 PNG、JPEG、WebP、GIF 或 HEIC/HEIF 格式的图片');
  }

  let dataUrl = await readFileAsDataUrl(file);
  const isStandardDataUrl = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(dataUrl);
  const isDecodableCandidate = isStandardDataUrl
    || /^data:image\/(heic|heif);base64,/i.test(dataUrl)
    || /^data:(application\/octet-stream)?;base64,/i.test(dataUrl);
  if (!isDecodableCandidate) {
    throw new Error('图片格式无效，请重新粘贴或选择图片');
  }
  if (isStandardDataUrl) {
    dataUrl = dataUrl.replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,');
  }

  const isJsdom = typeof navigator !== 'undefined' && /jsdom/i.test(String(navigator.userAgent || ''));
  let reencoded = false;
  try {
    if (!isJsdom && typeof document !== 'undefined' && typeof Image !== 'undefined') {
      const canvas = document.createElement('canvas');
      const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      if (ctx) {
        const img = await loadImageElement(dataUrl);
        if (img.width > 0 && img.height > 0) {
          const maxDim = Math.max(img.width, img.height);
          const scale = maxDim > MAX_IMAGE_EDGE ? MAX_IMAGE_EDGE / maxDim : 1;
          const targetW = Math.max(1, Math.round(img.width * scale));
          const targetH = Math.max(1, Math.round(img.height * scale));
          canvas.width = targetW;
          canvas.height = targetH;
          ctx.drawImage(img, 0, 0, targetW, targetH);

          const outMime = mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
          let candidate = canvas.toDataURL(outMime, 0.82);
          for (const q of [0.68, 0.55, 0.42]) {
            if (estimateDataUrlBytes(candidate) <= MAX_SINGLE_IMAGE_BYTES) break;
            candidate = canvas.toDataURL(outMime, q);
          }
          if (candidate && candidate.startsWith('data:image/')) {
            dataUrl = candidate;
            reencoded = true;
          }
        }
      }
    }
  } catch {
    if (!isStandardDataUrl) {
      throw new Error('当前浏览器无法解码该图片格式（如 HEIC），请先在相册中转换为 JPG/PNG 后再上传');
    }
    // Graceful fallback keeps validated original data URL
  }
  if (!isStandardDataUrl && !reencoded && !isJsdom) {
    throw new Error('当前浏览器无法解码该图片格式，请重新选择 JPG/PNG/WebP 图片');
  }

  const sizeBytes = estimateDataUrlBytes(dataUrl);
  if (sizeBytes > Math.ceil(MAX_SINGLE_IMAGE_BYTES * 1.45)) {
    throw new Error(`图片「${file.name || '未命名'}」体积过大（>${Math.round(MAX_SINGLE_IMAGE_BYTES / 1024)}KB），请裁剪后再发送`);
  }

  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: file.name || '截图.png',
    dataUrl,
    sizeBytes,
  };
}

export async function prepareAttachedImages(
  files: FileList | File[] | Iterable<File> | null | undefined,
  existing: AttachedImage[] = [],
  { maxImages = MAX_ATTACHED_IMAGES }: PrepareAttachedImagesOptions = {},
): Promise<PrepareAttachedImagesResult> {
  const fileList = Array.from(files || []).filter((file): file is File => Boolean(file));
  if (!fileList.length) return { added: [], error: '' };

  const availableSlots = maxImages - existing.length;
  if (availableSlots <= 0) {
    return { added: [], error: `单次最多附带 ${maxImages} 张图片` };
  }

  let runningTotal = existing.reduce((sum, item) => sum + (item.sizeBytes || estimateDataUrlBytes(item.dataUrl)), 0);
  const added: AttachedImage[] = [];
  let error = fileList.length > availableSlots
    ? `单次最多附带 ${maxImages} 张图片，已截取前 ${availableSlots} 张`
    : '';

  for (const file of fileList.slice(0, availableSlots)) {
    try {
      const compressed = await compressImageFile(file);
      if (runningTotal + compressed.sizeBytes > MAX_TOTAL_IMAGES_BASE64_BYTES) {
        error = '图片总大小超过 2.4 MiB 上限，请减少图片数量或先裁剪图片';
        break;
      }
      runningTotal += compressed.sizeBytes;
      added.push(compressed);
    } catch (err) {
      error = getErrorMessage(err, '处理图片失败');
    }
  }

  return { added, error };
}

export function extractClipboardImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const imgFiles: File[] = [];
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
      const f = item.getAsFile();
      if (f) imgFiles.push(f);
    }
  }
  if (!imgFiles.length) {
    for (const f of Array.from(clipboardData.files || [])) {
      if (String(f.type || '').startsWith('image/')) imgFiles.push(f);
    }
  }
  return imgFiles;
}
