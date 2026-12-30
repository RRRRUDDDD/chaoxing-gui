import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AndroidShellNativeBridge } from './androidBridge';
import {
  downloadBlobFile,
  downloadDataUrlFile,
  downloadTextFile,
} from './downloadFile';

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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('downloadFile', () => {
  it('uses browser URL.createObjectURL + anchor download outside Android', async () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });

    const clickedDownloads: Array<{ href: string; download: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          clickedDownloads.push({
            href: (el as HTMLAnchorElement).href,
            download: (el as HTMLAnchorElement).download,
          });
        });
      }
      return el;
    });

    const result = await downloadTextFile('hello world', 'notes.md', 'text/markdown;charset=utf-8', {
      target: 'downloads',
    });

    expect(result).toEqual({ ok: true, via: 'browser' });
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(clickedDownloads).toEqual([{ href: 'blob:mock-url', download: 'notes.md' }]);

    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(59_000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
  });

  it('preserves UTF-8 Chinese characters in non-base64 data URLs', async () => {
    const saveBase64File = vi.fn(() => JSON.stringify({
      ok: true,
      displayPath: 'Download/utf8.txt',
    }));
    setAndroidBridge({ saveBase64File });

    const utf8Text = '超星学习通移动端测试 🎉';
    const dataUrl = `data:text/plain;charset=utf-8,${encodeURIComponent(utf8Text)}`;
    const result = await downloadDataUrlFile(dataUrl, 'utf8.txt', { target: 'downloads' });

    expect(result.ok).toBe(true);
    expect(saveBase64File).toHaveBeenCalledTimes(1);
    const [, , base64Data] = saveBase64File.mock.calls[0] as unknown as [string, string, string, string];
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0)));
    expect(decoded).toBe(utf8Text);
  });

  it('routes downloadBlobFile and downloadTextFile through cxAndroid.saveBase64File on Android', async () => {
    const saveBase64File = vi.fn(() => JSON.stringify({
      ok: true,
      displayPath: 'Download/chaoxing-task-logs.log',
    }));
    setAndroidBridge({ saveBase64File });

    const createObjectURL = vi.fn(() => 'blob:should-not-be-called');
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });

    const result = await downloadTextFile('任务完成', 'chaoxing-task-logs.log', 'text/plain;charset=utf-8', {
      target: 'downloads',
    });

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      displayPath: 'Download/chaoxing-task-logs.log',
      error: undefined,
      via: 'android',
    });
    expect(saveBase64File).toHaveBeenCalledTimes(1);
    const [filename, mimeType, base64Data, target] = saveBase64File.mock.calls[0] as unknown as [string, string, string, string];
    expect(filename).toBe('chaoxing-task-logs.log');
    expect(mimeType).toBe('text/plain;charset=utf-8');
    expect(target).toBe('downloads');
    // Verify UTF-8 round-trip of encoded base64
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0)));
    expect(decoded).toBe('任务完成');
  });

  it('passes base64 directly for downloadDataUrlFile on Android and preserves error feedback', async () => {
    const saveBase64File = vi.fn(() => JSON.stringify({
      ok: true,
      displayPath: 'Pictures/Chaoxing/chaoxing-login-qr.png',
    }));
    setAndroidBridge({ saveBase64File });

    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const okResult = await downloadDataUrlFile(dataUrl, 'chaoxing-login-qr.png', { target: 'gallery' });
    expect(okResult).toEqual({
      ok: true,
      displayPath: 'Pictures/Chaoxing/chaoxing-login-qr.png',
      error: undefined,
      via: 'android',
    });
    expect(saveBase64File).toHaveBeenCalledWith(
      'chaoxing-login-qr.png',
      'image/png',
      'iVBORw0KGgo=',
      'gallery',
    );

    saveBase64File.mockReturnValueOnce(JSON.stringify({ ok: false, error: '权限被拒绝' }));
    const errResult = await downloadBlobFile(new Blob(['abc'], { type: 'application/json' }), 'ai-questions.json', {
      target: 'downloads',
    });
    expect(errResult).toEqual({
      ok: false,
      displayPath: undefined,
      error: '权限被拒绝',
      via: 'android',
    });
  });

  it('rejects malformed data URLs gracefully', async () => {
    const result = await downloadDataUrlFile('not-a-data-url', 'qr.png', { target: 'gallery' });
    expect(result).toEqual({
      ok: false,
      error: '无效的数据链接',
      via: 'browser',
    });
  });
});
