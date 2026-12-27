import { useEffect, useState } from 'react';

/**
 * @typedef {Object} VisualViewportState
 * @property {number} height - Current visible viewport height in pixels.
 * @property {number} offsetTop - Current visual viewport top offset in pixels.
 * @property {number} keyboardHeight - Estimated virtual keyboard height in pixels.
 * @property {boolean} isKeyboardOpen - Whether a virtual keyboard is likely open.
 */

/**
 * @typedef {Object} UseVisualViewportOptions
 * @property {boolean} [enabled=true] - Whether listeners and CSS variable sync are active.
 * @property {string | null} [cssVarName='--vkb-viewport-height'] - Root CSS variable updated with visible height; pass `null` or `''` to disable.
 * @property {number} [keyboardThreshold=120] - Minimum height delta (px) to treat the virtual keyboard as open.
 */

function readViewportMetrics(keyboardThreshold) {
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

const activeCssVarRefCounts = new Map();

function retainCssVar(cssVarName) {
  if (!cssVarName) return;
  activeCssVarRefCounts.set(cssVarName, (activeCssVarRefCounts.get(cssVarName) || 0) + 1);
}

function releaseCssVar(root, cssVarName) {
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
 *
 * @param {UseVisualViewportOptions} [options]
 * @returns {VisualViewportState}
 */
export function useVisualViewport(options = {}) {
  const {
    enabled = true,
    cssVarName = '--vkb-viewport-height',
    keyboardThreshold = 120,
  } = options;

  const [metrics, setMetrics] = useState(() => readViewportMetrics(keyboardThreshold));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;

    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root && cssVarName) {
      retainCssVar(cssVarName);
    }

    const syncCssVar = (height) => {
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
