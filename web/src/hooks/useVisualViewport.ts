import { useEffect, useRef, useState } from 'react';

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

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active || !(active instanceof HTMLElement)) return false;
  if (active.isContentEditable) return true;
  const tag = active.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = ((active as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

interface BaselineTracker {
  height: number;
  width: number;
}

function createInitialBaseline(): BaselineTracker {
  if (typeof window === 'undefined') return { height: 0, width: 0 };
  const innerH = Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
  const vvH = window.visualViewport && Number.isFinite(window.visualViewport.height)
    ? window.visualViewport.height
    : innerH;
  const innerW = Number.isFinite(window.innerWidth) ? window.innerWidth : 0;
  return {
    height: Math.round(Math.max(innerH, vvH)),
    width: Math.round(innerW),
  };
}

function readViewportMetrics(
  keyboardThreshold: number,
  baseline: BaselineTracker,
): VisualViewportState {
  if (typeof window === 'undefined') {
    return {
      height: 0,
      offsetTop: 0,
      keyboardHeight: 0,
      isKeyboardOpen: false,
    };
  }

  const layoutHeight = Math.round(Number.isFinite(window.innerHeight) ? window.innerHeight : 0);
  const layoutWidth = Math.round(Number.isFinite(window.innerWidth) ? window.innerWidth : 0);
  const vv = window.visualViewport;
  const height = Math.round(vv && Number.isFinite(vv.height) ? vv.height : layoutHeight);
  const offsetTop = Math.round(vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0);
  const editableFocused = isEditableElementFocused();

  // Reset baseline on orientation / horizontal viewport resize, or whenever a taller height is observed,
  // or when no text input is focused so toolbar hide/show settles accurately.
  if (
    baseline.width === 0
    || Math.abs(layoutWidth - baseline.width) > 40
    || (!editableFocused && Math.max(layoutHeight, height) > 0)
  ) {
    baseline.width = layoutWidth;
    baseline.height = Math.max(layoutHeight, height);
  } else if (Math.max(layoutHeight, height) > baseline.height) {
    baseline.height = Math.max(layoutHeight, height);
  }

  // Handle both iOS Safari (layoutHeight stays tall while vv.height shrinks; offsetTop may be > 0 when scrolled)
  // and Android Chrome/WebView with interactive-widget=resizes-content (layoutHeight === vv.height, both shrink vs baseline).
  const deltaFromInner = Math.max(0, layoutHeight - height);
  const deltaFromBaseline = editableFocused ? Math.max(0, baseline.height - height) : 0;
  const keyboardHeight = Math.max(deltaFromInner, deltaFromBaseline);
  const isKeyboardOpen = keyboardHeight >= keyboardThreshold && (editableFocused || deltaFromInner >= keyboardThreshold);

  return {
    height,
    offsetTop,
    keyboardHeight,
    isKeyboardOpen,
  };
}

const activeCssVarRefCounts = new Map<string, number>();
let activeKeyboardAttrRefCount = 0;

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

function retainKeyboardAttr(): void {
  activeKeyboardAttrRefCount += 1;
}

function releaseKeyboardAttr(root: HTMLElement | null): void {
  activeKeyboardAttrRefCount = Math.max(0, activeKeyboardAttrRefCount - 1);
  if (activeKeyboardAttrRefCount === 0 && root) {
    delete root.dataset.keyboardOpen;
  }
}

/**
 * Track `window.visualViewport` resize/scroll and editable focus events to keep mobile layouts
 * pinned cleanly above iOS Safari and Android WebView/Chrome (`resizes-content`) virtual keyboards.
 *
 * Syncs `--vkb-viewport-height` and `data-keyboard-open="true"` on `document.documentElement`
 * with module-level reference counting so unmounting a secondary overlay never clobbers `AppShell`.
 */
export function useVisualViewport(options: UseVisualViewportOptions = {}): VisualViewportState {
  const {
    enabled = true,
    cssVarName = '--vkb-viewport-height',
    keyboardThreshold = 120,
  } = options;

  const baselineRef = useRef<BaselineTracker | null>(null);

  const [metrics, setMetrics] = useState<VisualViewportState>(() => readViewportMetrics(
    keyboardThreshold,
    createInitialBaseline(),
  ));

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;
    if (baselineRef.current === null) {
      baselineRef.current = createInitialBaseline();
    }

    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (root && cssVarName) {
      retainCssVar(cssVarName);
    }
    retainKeyboardAttr();

    const syncRootState = (state: VisualViewportState) => {
      if (!root) return;
      if (cssVarName && state.height > 0) {
        root.style.setProperty(cssVarName, `${state.height}px`);
      }
      if (state.isKeyboardOpen) {
        root.dataset.keyboardOpen = 'true';
      } else {
        delete root.dataset.keyboardOpen;
      }
    };

    const handleUpdate = () => {
      const next = readViewportMetrics(keyboardThreshold, baselineRef.current as BaselineTracker);
      syncRootState(next);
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

    handleUpdate();

    const vv = window.visualViewport;
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', handleUpdate);
      vv.addEventListener('scroll', handleUpdate);
    }
    window.addEventListener('resize', handleUpdate);
    document.addEventListener('focusin', handleUpdate);
    document.addEventListener('focusout', handleUpdate);

    return () => {
      if (vv && typeof vv.removeEventListener === 'function') {
        vv.removeEventListener('resize', handleUpdate);
        vv.removeEventListener('scroll', handleUpdate);
      }
      window.removeEventListener('resize', handleUpdate);
      document.removeEventListener('focusin', handleUpdate);
      document.removeEventListener('focusout', handleUpdate);
      if (root && cssVarName) {
        releaseCssVar(root, cssVarName);
      }
      releaseKeyboardAttr(root);
    };
  }, [enabled, cssVarName, keyboardThreshold]);

  return metrics;
}

export default useVisualViewport;
