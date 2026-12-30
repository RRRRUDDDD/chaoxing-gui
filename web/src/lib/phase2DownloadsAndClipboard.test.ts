import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useClipboard } from '../hooks/useClipboard';
import { resetCapabilitiesStore, useCapabilitiesStore } from './capabilities';
import { defaultSettings } from './courseSelection';
import { DEFAULT_DOWNLOAD_DIR, getDefaultDownloadDir, loadDownloadDir } from './downloadDir';
import { triggerHttpDownload } from './downloadFile';

describe('Phase 2: downloadDir, platform defaults, HTTP download & clipboard', () => {
  const origIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');

  beforeEach(() => {
    localStorage.clear();
    resetCapabilitiesStore();
  });

  afterEach(() => {
    resetCapabilitiesStore();
    if (origIsSecureContext) {
      Object.defineProperty(window, 'isSecureContext', origIsSecureContext);
    }
    vi.restoreAllMocks();
  });

  it('never leaks Windows D:\\Download or Windows notification provider on non-Windows/Linux backends', () => {
    useCapabilitiesStore.setState({
      loaded: true,
      loading: false,
      remote: {
        platform: 'linux',
        is_android: false,
        default_download_dir: '',
        capabilities: {
          shutdown: true,
          open_downloads: true,
          local_captcha_ocr: true,
          local_paddle_ocr: true,
          local_ocs_server: true,
          windows_toast: false,
          http_file_downloads: true,
        },
      },
    });

    expect(getDefaultDownloadDir()).toBe('');
    localStorage.setItem('chaoxing_download_dir', DEFAULT_DOWNLOAD_DIR);
    expect(loadDownloadDir()).toBe('');
    expect(defaultSettings().notification_config.provider).toBe('');
  });

  it('triggers anchor HTTP download cleanly', () => {
    const clicked: Array<{ href: string; download: string }> = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag.toLowerCase() === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          clicked.push({
            href: (el as HTMLAnchorElement).getAttribute('href') || '',
            download: (el as HTMLAnchorElement).download,
          });
        });
      }
      return el;
    });

    const res = triggerHttpDownload('/api/task/t1/downloads/f1', '讲义.pdf');
    expect(res).toEqual({ ok: true, via: 'browser' });
    expect(clicked).toEqual([{ href: '/api/task/t1/downloads/f1', download: '讲义.pdf' }]);
  });

  it('bypasses navigator.clipboard in insecure LAN HTTP contexts and uses execCommand with 16px offscreen textarea', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    const writeText = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let capturedFontSize = '';
    let capturedInputMode = '';
    const origAppend = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, 'appendChild').mockImplementation(<T extends Node>(node: T): T => {
      if (node instanceof HTMLTextAreaElement) {
        capturedFontSize = node.style.fontSize;
        capturedInputMode = node.getAttribute('inputmode') || '';
      }
      return origAppend(node);
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

    const { result } = renderHook(() => useClipboard());
    let ok = false;
    await act(async () => {
      ok = await result.current.copy('lan-copy-text');
    });

    expect(ok).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(capturedFontSize).toBe('16px');
    expect(capturedInputMode).toBe('none');
  });
});
