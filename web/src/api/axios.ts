import axios, { AxiosError, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import { isAndroidShell, reauthenticateAndroidShell, type AndroidReauthResult } from '../lib/androidBridge';
import { isTauriDesktop } from '../lib/desktopBridge';
import { createTauriAdapter } from './tauriAdapter';

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
  _androidAuthRetried?: boolean;
}

const api: AxiosInstance = axios.create({
  baseURL: '/api',
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

try {
  if (isTauriDesktop()) api.defaults.adapter = createTauriAdapter();
} catch (error) {
  // A desktop initialization failure must not silently send requests via HTTP.
  api.defaults.adapter = (config) => Promise.reject(AxiosError.from(error, AxiosError.ERR_NETWORK, config));
}

let inFlightAndroidReauth: Promise<AndroidReauthResult> | null = null;

function isAndroidLocalAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.response?.status !== 401) return false;
  const data = error.response.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') return false;
  if (data.code === 'ANDROID_AUTH_REQUIRED') return true;
  return data.msg === 'unauthorized' || data.msg === 'bad host' || data.msg === 'bad origin';
}

function isLanAuthError(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  if (error.response?.status !== 401) return false;
  const data = error.response.data as Record<string, unknown> | undefined;
  return Boolean(data && typeof data === 'object' && data.code === 'LAN_AUTH_REQUIRED');
}

api.interceptors.response.use(
  (response) => response,
  async (error: unknown) => {
    if (!isTauriDesktop() && !isAndroidShell() && isLanAuthError(error)) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cx-lan-auth-required'));
      }
      return Promise.reject(error);
    }
    if (!isAndroidShell() || !isAndroidLocalAuthError(error)) {
      return Promise.reject(error);
    }
    const axiosErr = error as AxiosError;
    const config = axiosErr.config as RetryableRequestConfig | undefined;
    if (!config || config._androidAuthRetried) {
      return Promise.reject(error);
    }
    config._androidAuthRetried = true;

    if (!inFlightAndroidReauth) {
      inFlightAndroidReauth = Promise.resolve().then(() => reauthenticateAndroidShell()).finally(() => {
        inFlightAndroidReauth = null;
      });
    }
    const result = await inFlightAndroidReauth;
    if (result.ok && result.reauthenticated) {
      return api.request(config);
    }
    return Promise.reject(error);
  },
);

export default api;
