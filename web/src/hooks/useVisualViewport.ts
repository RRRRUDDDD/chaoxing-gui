import { useEffect, useState } from 'react';

export interface VisualViewportState {
  /** Current visible viewport height in pixels. */
  height: number;
  /** Current visual viewport top offset in pixels. */
  offsetTop: number;
  /** Estimated virtual keyboard height in pixels. */
  keyboardHeight: number;
  /** Whether a virtual keyboard is likely open. */
  isKeyboardOpen: boolean;
}

export interface UseVisualViewportOptions {
  /** Whether listeners and CSS variable sync are active. */
  enabled?: boolean;
  /** Root CSS variable updated with visible height; pass `null` or `''` to disable. */
  cssVarName?: string | null;
  /** Minimum height delta (px) to treat the virtual keyboard as open. */
  keyboardThreshold?: number;
}

function readViewportMetrics(keyboardThreshold: number): VisualViewportState {
  if (typeof window === 'undefined') {
    return {
      height: 0,
      offsetTop: 0,
      keyboardHeight: 0,
      isKeyboardOpen: false,
    };
  }

  const layoutHeight = Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
  const vv = window.visualViewport;
  if (!vv) {
    return {
      height: layoutHeight,
      offsetTop: 0,
      keyboardHeight: 0,
      isKeyboardOpen: false,
    };
  }

  const height = Math.round(Number.isFinite(vv.height) ? vv.height : layoutHeight);
  const offsetTop = Math.round(Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0);
  const keyboardHeight = Math.max(0, Math.round(layoutHeight - height - offsetTop));
  const isKeyboardOpen = keyboardHeight >= keyboardThreshold;

  return {
    height,
    offsetTop,
    keyboardHeight,
    isKeyboardOpen,
  };
}

const activeCssVarRefCounts = new Map<string, number>();

function retainCssVar(cssVarName: string): void {
  if (!cssVarName) return;
  activeCssVarRefCounts.set(cssVarName, (activeCssVarRefCounts.get(cssVarName) || 0) + 1);
}

function releaseCssVar(root: HTMLElement | null, cssVarName: string): void {
  if (!cssVarName) return;
  const next = (activeCssVarRefCounts.get(cssVarName) || 0) - 1;
  if (next > 0) {
    activeCssVarRefCounts.set(cssVarName, next);
    return;
  }
  activeCssVarRefCounts.delete(cssVarName);
  if (root) {
    root.style.removeProperty(cssVarName);
  }
}

/**
 * Track `window.visualViewport` resize/scroll events to keep mobile chat and graph layouts
 * pinned cleanly above iOS/Android virtual keyboards.
 *
 * Optionally writes the current height to `--vkb-viewport-height` on `document.documentElement`,
 * using module-level reference counting so unmounting a secondary overlay (e.g. `QuickTutorPanel`)
 * never clears the CSS variable while another consumer (e.g. `AppShell`) still relies on it.
 */
export function useVisualViewport(options: UseVisualViewportOptions = {}): VisualViewportState {
  const {
    enabled = true,
    cssVarName = '--vkb-viewport-height',
    keyboardThreshold = 120,
  } = options;

  const [metrics, setMetrics] = useState<VisualViewportState>(() => readViewportMetrics(keyboardThreshold));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;

    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root && cssVarName) {
      retainCssVar(cssVarName);
    }

    const syncCssVar = (height: number) => {
      if (root && cssVarName && height > 0) {
        root.style.setProperty(cssVarName, `${height}px`);
      }
    };

    const initial = readViewportMetrics(keyboardThreshold);
    syncCssVar(initial.height);

    const handleUpdate = () => {
      const next = readViewportMetrics(keyboardThreshold);
      syncCssVar(next.height);
      setMetrics((prev) => {
        if (
          prev.height === next.height
          && prev.offsetTop === next.offsetTop
          && prev.keyboardHeight === next.keyboardHeight
          && prev.isKeyboardOpen === next.isKeyboardOpen
        ) {
          return prev;
        }
        return next;
      });
    };

    const vv = window.visualViewport;
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', handleUpdate);
      vv.addEventListener('scroll', handleUpdate);
    }
    window.addEventListener('resize', handleUpdate);

    return () => {
      if (vv && typeof vv.removeEventListener === 'function') {
        vv.removeEventListener('resize', handleUpdate);
        vv.removeEventListener('scroll', handleUpdate);
      }
      window.removeEventListener('resize', handleUpdate);
      if (root && cssVarName) {
        releaseCssVar(root, cssVarName);
      }
    };
  }, [enabled, cssVarName, keyboardThreshold]);

  return metrics;
}

export default useVisualViewport;
