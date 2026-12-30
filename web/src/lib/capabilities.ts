import { useEffect } from 'react';
import { create } from 'zustand';
import api from '../api/axios';
import { getAndroidShellInfo, isAndroidShell } from './androidBridge';
import { isTauriDesktop } from './desktopBridge';

export type RuntimePlatform = 'android' | 'windows' | 'macos' | 'linux';

export interface BackendCapabilitiesFlags {
  shutdown: boolean;
  open_downloads: boolean;
  local_captcha_ocr: boolean;
  local_paddle_ocr: boolean;
  local_ocs_server: boolean;
  windows_toast: boolean;
  http_file_downloads: boolean;
}

export interface RuntimeCapabilities {
  platform: RuntimePlatform;
  is_android: boolean;
  default_download_dir: string;
  capabilities: BackendCapabilitiesFlags;
  loaded: boolean;
}

interface CapabilitiesStoreState {
  remote: Omit<RuntimeCapabilities, 'loaded'> | null;
  loaded: boolean;
  loading: boolean;
  fetchCapabilities: () => Promise<RuntimeCapabilities>;
  reset: () => void;
}

function detectLocalPlatform(): RuntimePlatform {
  if (isAndroidShell()) return 'android';
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.userAgent || ''} ${navigator.platform || ''}`.toLowerCase();
    if (ua.includes('android')) return 'android';
    if (ua.includes('win')) return 'windows';
    if (ua.includes('mac') || ua.includes('iphone') || ua.includes('ipad')) return 'macos';
    if (ua.includes('linux')) return 'linux';
  }
  return isTauriDesktop() ? 'windows' : 'windows';
}

function buildFallbackCapabilities(): RuntimeCapabilities {
  const androidShell = isAndroidShell();
  const platform = androidShell ? 'android' : detectLocalPlatform();
  const isAndroid = androidShell || platform === 'android';
  const androidDir = androidShell ? (getAndroidShellInfo()?.defaultDownloadDir?.trim() || '') : '';
  return {
    platform,
    is_android: isAndroid,
    default_download_dir: androidDir,
    capabilities: {
      shutdown: !isAndroid,
      open_downloads: !isAndroid,
      local_captcha_ocr: !isAndroid,
      local_paddle_ocr: !isAndroid,
      local_ocs_server: !isAndroid,
      windows_toast: !isAndroid && platform === 'windows',
      http_file_downloads: true,
    },
    loaded: false,
  };
}

function resolveEffectiveCapabilities(
  remote: Omit<RuntimeCapabilities, 'loaded'> | null,
  loaded: boolean,
): RuntimeCapabilities {
  const fallback = buildFallbackCapabilities();
  if (!remote) return fallback;

  // If the Android native bridge is injected (e.g. live WebView or test harness),
  // never let stale cached desktop flags re-enable desktop-only actions.
  const isAndroid = isAndroidShell() || remote.is_android === true;
  if (isAndroid && !remote.is_android) {
    return { ...fallback, loaded };
  }

  return {
    platform: isAndroid ? 'android' : remote.platform,
    is_android: isAndroid,
    default_download_dir: remote.default_download_dir || fallback.default_download_dir,
    capabilities: {
      shutdown: !isAndroid && Boolean(remote.capabilities.shutdown),
      open_downloads: !isAndroid && Boolean(remote.capabilities.open_downloads),
      local_captcha_ocr: !isAndroid && Boolean(remote.capabilities.local_captcha_ocr),
      local_paddle_ocr: !isAndroid && Boolean(remote.capabilities.local_paddle_ocr),
      local_ocs_server: !isAndroid && Boolean(remote.capabilities.local_ocs_server),
      windows_toast: !isAndroid && Boolean(remote.capabilities.windows_toast),
      http_file_downloads: remote.capabilities.http_file_downloads !== false,
    },
    loaded,
  };
}

let inFlightFetch: Promise<RuntimeCapabilities> | null = null;

export const useCapabilitiesStore = create<CapabilitiesStoreState>((set, get) => ({
  remote: null,
  loaded: false,
  loading: false,
  async fetchCapabilities() {
    if (get().loaded && get().remote) {
      return resolveEffectiveCapabilities(get().remote, true);
    }
    if (inFlightFetch) return inFlightFetch;

    set({ loading: true });
    inFlightFetch = (async () => {
      try {
        const res = await api.get<{
          status?: boolean;
          data?: Partial<Omit<RuntimeCapabilities, 'loaded'>>;
        }>('/capabilities', { timeout: 8000 });
        const data = res?.data?.data;
        if (data && typeof data === 'object' && data.capabilities && typeof data.capabilities === 'object') {
          const normalized: Omit<RuntimeCapabilities, 'loaded'> = {
            platform: (data.platform as RuntimePlatform) || detectLocalPlatform(),
            is_android: data.is_android === true || isAndroidShell(),
            default_download_dir: typeof data.default_download_dir === 'string' ? data.default_download_dir : '',
            capabilities: {
              shutdown: Boolean(data.capabilities.shutdown),
              open_downloads: Boolean(data.capabilities.open_downloads),
              local_captcha_ocr: Boolean(data.capabilities.local_captcha_ocr),
              local_paddle_ocr: Boolean(data.capabilities.local_paddle_ocr),
              local_ocs_server: Boolean(data.capabilities.local_ocs_server),
              windows_toast: Boolean(data.capabilities.windows_toast),
              http_file_downloads: data.capabilities.http_file_downloads !== false,
            },
          };
          set({ remote: normalized, loaded: true, loading: false });
          return resolveEffectiveCapabilities(normalized, true);
        }
      } catch {
        // Fallback to local environment heuristics when offline or mocked in tests
      } finally {
        inFlightFetch = null;
        set({ loading: false });
      }
      return resolveEffectiveCapabilities(get().remote, get().loaded);
    })();
    return inFlightFetch;
  },
  reset() {
    inFlightFetch = null;
    set({ remote: null, loaded: false, loading: false });
  },
}));

export function getCapabilitiesSnapshot(): RuntimeCapabilities {
  const { remote, loaded } = useCapabilitiesStore.getState();
  return resolveEffectiveCapabilities(remote, loaded);
}

export function fetchCapabilities(): Promise<RuntimeCapabilities> {
  return useCapabilitiesStore.getState().fetchCapabilities();
}

export function resetCapabilitiesStore(): void {
  useCapabilitiesStore.getState().reset();
}

export function useCapabilities(options: { autoFetch?: boolean } = {}): RuntimeCapabilities {
  const remote = useCapabilitiesStore((s) => s.remote);
  const loaded = useCapabilitiesStore((s) => s.loaded);
  const autoFetch = options.autoFetch === true;

  useEffect(() => {
    if (autoFetch && !loaded) {
      void fetchCapabilities();
    }
  }, [autoFetch, loaded]);

  return resolveEffectiveCapabilities(remote, loaded);
}
