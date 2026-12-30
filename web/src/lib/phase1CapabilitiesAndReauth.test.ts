import { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../api/axios';
import { invokeBackHandler, registerBackHandler } from './backHandler';
import {
  fetchCapabilities,
  getCapabilitiesSnapshot,
  resetCapabilitiesStore,
} from './capabilities';
import type { AndroidShellNativeBridge } from './androidBridge';

type WindowWithAndroid = Window & {
  cxAndroid?: Partial<AndroidShellNativeBridge>;
  __cxHandleBack?: () => boolean;
};

describe('Phase 1: capabilities, backHandler & Android 401 reauth', () => {
  let originalAdapter: AxiosAdapter | typeof api.defaults.adapter;

  beforeEach(() => {
    originalAdapter = api.defaults.adapter;
    delete (window as WindowWithAndroid).cxAndroid;
    resetCapabilitiesStore();
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    delete (window as WindowWithAndroid).cxAndroid;
    resetCapabilitiesStore();
    vi.restoreAllMocks();
  });

  it('invokes registered back handlers in LIFO order via window.__cxHandleBack', () => {
    const calls: string[] = [];
    const unreg1 = registerBackHandler(() => {
      calls.push('first');
      return true;
    });
    const unreg2 = registerBackHandler(() => {
      calls.push('second');
      return true;
    });

    expect(typeof (window as WindowWithAndroid).__cxHandleBack).toBe('function');
    expect((window as WindowWithAndroid).__cxHandleBack?.()).toBe(true);
    expect(calls).toEqual(['second']);

    unreg2();
    expect(invokeBackHandler()).toBe(true);
    expect(calls).toEqual(['second', 'first']);

    unreg1();
    expect(invokeBackHandler()).toBe(false);
  });

  it('hydrates capabilities from /api/capabilities and enforces Android capability gating', async () => {
    api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      data: {
        status: true,
        data: {
          platform: 'android',
          is_android: true,
          default_download_dir: '/storage/emulated/0/Download/ChaoxingGUI',
          capabilities: {
            shutdown: false,
            open_downloads: false,
            local_captcha_ocr: false,
            local_paddle_ocr: false,
            local_ocs_server: false,
            windows_toast: false,
            http_file_downloads: true,
          },
        },
      },
      status: 200,
      statusText: 'OK',
      headers: new AxiosHeaders(),
      config,
    }));

    const caps = await fetchCapabilities();
    expect(caps.loaded).toBe(true);
    expect(caps.is_android).toBe(true);
    expect(caps.capabilities.shutdown).toBe(false);
    expect(caps.capabilities.local_ocs_server).toBe(false);
    expect(caps.capabilities.windows_toast).toBe(false);
    expect(caps.capabilities.http_file_downloads).toBe(true);
    expect(getCapabilitiesSnapshot().default_download_dir).toBe('/storage/emulated/0/Download/ChaoxingGUI');
  });

  it('auto-reauthenticates and retries once on Android 401 ANDROID_AUTH_REQUIRED', async () => {
    const reauthMock = vi.fn(() => JSON.stringify({ ok: true, reauthenticated: true }));
    (window as WindowWithAndroid).cxAndroid = {
      getShellInfo: () => JSON.stringify({ platform: 'android' }),
      reauthenticate: reauthMock,
    };

    let attempt = 0;
    api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      attempt += 1;
      if (attempt === 1) {
        throw new AxiosError(
          'Unauthorized',
          AxiosError.ERR_BAD_REQUEST,
          config,
          {},
          {
            data: { status: false, msg: 'unauthorized', code: 'ANDROID_AUTH_REQUIRED' },
            status: 401,
            statusText: 'Unauthorized',
            headers: new AxiosHeaders(),
            config,
          },
        );
      }
      return {
        data: { status: true, msg: 'OK' },
        status: 200,
        statusText: 'OK',
        headers: new AxiosHeaders(),
        config,
      };
    });

    const res = await api.get('/health');
    expect(res.status).toBe(200);
    expect(reauthMock).toHaveBeenCalledTimes(1);
    expect(attempt).toBe(2);
  });

  it('does NOT trigger Android reauth on ordinary Chaoxing login 401 errors', async () => {
    const reauthMock = vi.fn(() => JSON.stringify({ ok: true, reauthenticated: true }));
    (window as WindowWithAndroid).cxAndroid = {
      getShellInfo: () => JSON.stringify({ platform: 'android' }),
      reauthenticate: reauthMock,
    };

    api.defaults.adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError(
        'Unauthorized',
        AxiosError.ERR_BAD_REQUEST,
        config,
        {},
        {
          data: { status: false, msg: '账号或密码错误' },
          status: 401,
          statusText: 'Unauthorized',
          headers: new AxiosHeaders(),
          config,
        },
      );
    });

    await expect(api.post('/login', { username: 'a', password: 'b' })).rejects.toThrow();
    expect(reauthMock).not.toHaveBeenCalled();
  });
});
