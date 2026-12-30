import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AndroidBatteryBanner from '../components/AndroidBatteryBanner';
import { QrLoginPanel } from '../features/auth/QrLoginPanel';
import { StudyConfigPanel } from '../features/courses/StudyConfigPanel';
import { defaultToolOptions } from '../features/courses/courseToolHelpers';
import { CourseToolMonitor } from '../features/monitor/CourseToolMonitor';
import { FaceVerifyModal } from '../features/monitor/FaceVerifyModal';
import { EngineSection } from '../features/settings/EngineSection';
import type { AndroidShellNativeBridge } from './androidBridge';
import { defaultSettings } from './courseSelection';
import { DEFAULT_DOWNLOAD_DIR, getDefaultDownloadDir, loadDownloadDir, saveDownloadDir } from './downloadDir';
import { applyThemeToDocument, resetThemeStore } from './theme';
import { ThemeProvider } from './themeContext';
import api from '../api/axios';

vi.mock('../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

type WindowWithAndroid = Window & { cxAndroid?: Partial<AndroidShellNativeBridge> };
type MediaChangeListener = (event: { matches: boolean }) => void;

function setAndroidBridge(bridge?: Partial<AndroidShellNativeBridge>): void {
  const win = window as WindowWithAndroid;
  if (bridge === undefined) {
    delete win.cxAndroid;
  } else {
    win.cxAndroid = bridge;
  }
}

function createFullAndroidBridge(overrides: Partial<{
  defaultDownloadDir: string;
  ignoringBatteryOptimizations: boolean;
  notificationsEnabled: boolean;
  sdkInt: number;
  saveBase64File: AndroidShellNativeBridge['saveBase64File'];
  syncThemeBars: AndroidShellNativeBridge['syncThemeBars'];
  openDownloadsFolder: AndroidShellNativeBridge['openDownloadsFolder'];
  requestIgnoreBatteryOptimizations: AndroidShellNativeBridge['requestIgnoreBatteryOptimizations'];
  requestNotificationPermission: AndroidShellNativeBridge['requestNotificationPermission'];
}> = {}) {
  let ignoring = overrides.ignoringBatteryOptimizations ?? false;
  const bridge: AndroidShellNativeBridge = {
    getShellInfo: vi.fn(() => JSON.stringify({
      platform: 'android',
      versionName: '1.6.0',
      versionCode: 160,
      defaultDownloadDir: overrides.defaultDownloadDir ?? '/storage/emulated/0/Android/data/com.chaoxing.gui/files/Download',
      ignoringBatteryOptimizations: ignoring,
      notificationsEnabled: overrides.notificationsEnabled ?? true,
      sdkInt: overrides.sdkInt ?? 34,
    })),
    saveBase64File: overrides.saveBase64File ?? vi.fn(() => JSON.stringify({
      ok: true,
      displayPath: 'Pictures/Chaoxing/test.png',
    })),
    syncThemeBars: overrides.syncThemeBars ?? vi.fn(),
    openDownloadsFolder: overrides.openDownloadsFolder ?? vi.fn(() => JSON.stringify({ ok: true })),
    requestIgnoreBatteryOptimizations: overrides.requestIgnoreBatteryOptimizations ?? vi.fn(() => JSON.stringify({
      ok: true,
      ignoring: false,
    })),
    requestNotificationPermission: overrides.requestNotificationPermission ?? vi.fn(() => JSON.stringify({
      ok: true,
      granted: true,
    })),
  };

  return {
    bridge,
    setIgnoringBatteryOptimizations(next: boolean) {
      ignoring = next;
    },
  };
}

function createMatchMediaController(initialDark = false) {
  let dark = initialDark;
  const listeners = new Set<MediaChangeListener>();
  const matchMedia = vi.fn((query: string) => ({
    media: query,
    get matches() {
      if (query === '(prefers-color-scheme: dark)') return dark;
      if (query === '(max-width: 599px)') return true;
      return false;
    },
    addEventListener: vi.fn((event: string, cb: MediaChangeListener) => {
      if (event === 'change') listeners.add(cb);
    }),
    removeEventListener: vi.fn((event: string, cb: MediaChangeListener) => {
      if (event === 'change') listeners.delete(cb);
    }),
  }) as unknown as MediaQueryList);

  return {
    matchMedia,
    setDark(next: boolean) {
      dark = next;
      for (const cb of [...listeners]) cb({ matches: next });
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setAndroidBridge(undefined);
  resetThemeStore();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  setAndroidBridge(undefined);
  resetThemeStore();
  vi.restoreAllMocks();
});

describe('Android shell integrations', () => {
  it('syncs Android system bars on theme initialization and system dark-mode changes', () => {
    const { bridge } = createFullAndroidBridge();
    setAndroidBridge(bridge);
    const media = createMatchMediaController(false);
    window.matchMedia = media.matchMedia;

    render(
      <ThemeProvider>
        <div>themed</div>
      </ThemeProvider>,
    );

    expect(bridge.syncThemeBars).toHaveBeenCalledWith(false);

    act(() => {
      media.setDark(true);
    });
    expect(bridge.syncThemeBars).toHaveBeenLastCalledWith(true);

    applyThemeToDocument('light');
    expect(bridge.syncThemeBars).toHaveBeenLastCalledWith(false);
  });

  it('defaults download directory to Android shell defaultDownloadDir when unset and preserves custom values', () => {
    expect(getDefaultDownloadDir()).toBe(DEFAULT_DOWNLOAD_DIR);
    expect(loadDownloadDir()).toBe(DEFAULT_DOWNLOAD_DIR);

    const androidDir = '/storage/emulated/0/Android/data/com.chaoxing.gui/files/Download';
    const { bridge } = createFullAndroidBridge({ defaultDownloadDir: androidDir });
    setAndroidBridge(bridge);

    expect(getDefaultDownloadDir()).toBe(androidDir);
    expect(loadDownloadDir()).toBe(androidDir);

    saveDownloadDir('/storage/emulated/0/Download/Chaoxing');
    expect(loadDownloadDir()).toBe('/storage/emulated/0/Download/Chaoxing');
  });

  it('renders AndroidBatteryBanner only when battery optimizations are not ignored, supports request and dismiss', () => {
    // Hidden outside Android
    const { unmount } = render(<AndroidBatteryBanner />);
    expect(screen.queryByTestId('android-battery-banner')).toBeNull();
    unmount();

    // Hidden when already ignoring
    const alreadyIgnoring = createFullAndroidBridge({ ignoringBatteryOptimizations: true });
    setAndroidBridge(alreadyIgnoring.bridge);
    const { unmount: unmount2 } = render(<AndroidBatteryBanner />);
    expect(screen.queryByTestId('android-battery-banner')).toBeNull();
    unmount2();

    // Shown when not ignoring; clicking CTA invokes native request; focus refresh hides banner when granted
    const needsIgnore = createFullAndroidBridge({ ignoringBatteryOptimizations: false });
    setAndroidBridge(needsIgnore.bridge);
    const { unmount: unmount3 } = render(<AndroidBatteryBanner />);
    expect(screen.getByTestId('android-battery-banner')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '前往设置' }));
    expect(needsIgnore.bridge.requestIgnoreBatteryOptimizations).toHaveBeenCalledTimes(1);

    needsIgnore.setIgnoringBatteryOptimizations(true);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.queryByTestId('android-battery-banner')).toBeNull();
    unmount3();

    // Dismiss persists across remount in same session
    needsIgnore.setIgnoringBatteryOptimizations(false);
    const { unmount: unmount4 } = render(<AndroidBatteryBanner />);
    expect(screen.getByTestId('android-battery-banner')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '暂时关闭电池优化提示' }));
    expect(screen.queryByTestId('android-battery-banner')).toBeNull();
    unmount4();

    render(<AndroidBatteryBanner />);
    expect(screen.queryByTestId('android-battery-banner')).toBeNull();
  });

  it('hides desktop-only auto-shutdown toggle and LocalOcsServerCard on Android shell', () => {
    const { bridge } = createFullAndroidBridge();
    setAndroidBridge(bridge);

    const { unmount } = render(
      <StudyConfigPanel
        taskType="study"
        settings={{ ...defaultSettings(), speed: 1, jobs: 4, shutdown_on_complete: false }}
        onSettingsChange={vi.fn()}
        toolOptions={defaultToolOptions()}
        onToolOptionsChange={vi.fn()}
        onOpenEngineSettings={vi.fn()}
        onOpenNotificationSettings={vi.fn()}
        onStart={vi.fn()}
        startLabel="开始学习"
        targetSummary="已选 1 门课程"
        canStart
      />,
    );
    expect(screen.queryByLabelText('完成后自动关机')).toBeNull();
    unmount();

    render(
      <MemoryRouter>
        <EngineSection
          chaoxingDraft={{ tiku_config: {} }}
          aiDraft={{ engine: {}, search: {} }}
          isCompact
          onUpdateTiku={vi.fn()}
          onUpdateAi={vi.fn()}
          onSyncCooperation={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('local-ocs-server-card')).toBeNull();
  });

  it('routes CourseToolMonitor open-downloads button to cxAndroid.openDownloadsFolder on compact Android', async () => {
    const { bridge } = createFullAndroidBridge();
    setAndroidBridge(bridge);
    const media = createMatchMediaController(false);
    window.matchMedia = media.matchMedia;

    render(
      <CourseToolMonitor
        taskId="download-1"
        username="alice"
        taskStatus={{ status: 'completed', task_type: 'download', task_label: '资源下载' }}
        tool={{
          purpose: 'download',
          output_dir: '/storage/emulated/0/Download',
          completed_units: 1,
          total_units: 1,
          unit: '个',
          results: [{ id: 'r1', name: '讲义.pdf', status: 'completed', path: '/storage/emulated/0/Download/讲义.pdf' }],
        }}
      />,
    );

    const openBtn = screen.getByRole('button', { name: '打开下载目录' });
    fireEvent.click(openBtn);

    expect(bridge.openDownloadsFolder).toHaveBeenCalledTimes(1);
    expect(api.post).not.toHaveBeenCalled();
    expect(await screen.findByText('已打开下载目录')).toBeTruthy();
  });

  it('saves QR login and face-verify images to Android gallery with displayPath feedback', async () => {
    const { bridge } = createFullAndroidBridge({
      saveBase64File: vi.fn(() => JSON.stringify({
        ok: true,
        displayPath: 'Pictures/Chaoxing/qr-saved.png',
      })),
    });
    setAndroidBridge(bridge);
    const media = createMatchMediaController(false);
    window.matchMedia = media.matchMedia;

    const { unmount } = render(
      <QrLoginPanel
        qrState="waiting"
        qrImage="data:image/png;base64,iVBORw0KGgo="
        qrNickname=""
        qrError=""
        qrNotice=""
        onRefresh={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '保存二维码图片' }));
    await waitFor(() => {
      expect(bridge.saveBase64File).toHaveBeenCalledWith(
        'chaoxing-login-qr.png',
        'image/png',
        'iVBORw0KGgo=',
        'gallery',
      );
    });
    expect(await screen.findByText(/Pictures\/Chaoxing\/qr-saved\.png/)).toBeTruthy();
    unmount();

    render(
      <FaceVerifyModal
        open
        challenge={{
          verify_id: 'v123',
          state: 'pending',
          qr_base64: 'iVBORw0KGgo=',
          course_name: '高等数学',
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '保存二维码图片' }));
    await waitFor(() => {
      expect(bridge.saveBase64File).toHaveBeenCalledWith(
        'face-verify-v123.png',
        'image/png',
        'iVBORw0KGgo=',
        'gallery',
      );
    });
    expect(await screen.findByText(/Pictures\/Chaoxing\/qr-saved\.png/)).toBeTruthy();
  });
});
