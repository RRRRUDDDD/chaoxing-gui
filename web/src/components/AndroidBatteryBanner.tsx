import { useCallback, useEffect, useState } from 'react';
import { BatteryWarning, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  getAndroidShellInfo,
  isAndroidShell,
  requestAndroidIgnoreBatteryOptimizations,
} from '../lib/androidBridge';
import Button from './ui/Button';

const DISMISS_STORAGE_KEY = 'chaoxing_android_battery_banner_dismissed';

function readDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.sessionStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(DISMISS_STORAGE_KEY, '1');
  } catch {
    // Ignore storage unavailability.
  }
}

function shouldPromptBatteryOptimization(): boolean {
  if (!isAndroidShell()) return false;
  const info = getAndroidShellInfo();
  return info !== null && info.ignoringBatteryOptimizations === false;
}

export function AndroidBatteryBanner() {
  const [dismissed, setDismissed] = useState<boolean>(() => readDismissed());
  const [needsIgnore, setNeedsIgnore] = useState<boolean>(() => shouldPromptBatteryOptimization());
  const [requesting, setRequesting] = useState(false);

  const refreshStatus = useCallback((notifyWhenResolved = false) => {
    const stillNeeds = shouldPromptBatteryOptimization();
    setNeedsIgnore((prev) => {
      if (notifyWhenResolved && prev && !stillNeeds) {
        toast.success('已开启忽略电池优化，后台学习任务更稳定');
      }
      return stillNeeds;
    });
  }, []);

  useEffect(() => {
    if (!isAndroidShell()) return undefined;

    const handleFocus = () => {
      refreshStatus(true);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshStatus(true);
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshStatus]);

  if (!needsIgnore || dismissed) return null;

  const handleRequest = () => {
    if (requesting) return;
    setRequesting(true);
    try {
      const result = requestAndroidIgnoreBatteryOptimizations();
      if (result.ignoring === true) {
        setNeedsIgnore(false);
        toast.success('已开启忽略电池优化，后台学习任务更稳定');
      } else if (!result.ok) {
        toast.error(result.error || '无法打开电池优化设置，请在系统设置中手动允许后台运行');
      } else {
        // Re-check in case status updated synchronously.
        refreshStatus(true);
      }
    } finally {
      setRequesting(false);
    }
  };

  const handleDismiss = () => {
    writeDismissed();
    setDismissed(true);
  };

  return (
    <div
      role="status"
      data-testid="android-battery-banner"
      className="mx-3 mb-2 flex shrink-0 items-center justify-between gap-2.5 rounded-[14px] border border-outline-variant/40 bg-warning-container/85 px-3.5 py-2 text-xs text-on-warning-container"
    >
      <div className="flex min-w-0 items-center gap-2">
        <BatteryWarning className="h-4 w-4 shrink-0" aria-hidden="true" />
        <p className="min-w-0 leading-snug">
          为防止后台长时间学习被系统休眠中断，建议开启「忽略电池优化」。
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="tonal"
          size="sm"
          disabled={requesting}
          onClick={handleRequest}
          className="h-7 px-2.5 text-xs"
        >
          前往设置
        </Button>
        <button
          type="button"
          aria-label="暂时关闭电池优化提示"
          onClick={handleDismiss}
          className="md-state-layer inline-flex h-7 w-7 items-center justify-center rounded-full text-on-warning-container/80 hover:text-on-warning-container"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export default AndroidBatteryBanner;
