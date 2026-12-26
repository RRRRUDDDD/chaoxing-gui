import { useCallback, useSyncExternalStore } from 'react';

/**
 * MD3 Adaptive Window Size Classes & Sheet breakpoint media queries.
 * - compact:  < 600px (Mobile Bottom Nav)
 * - medium:   600px ~ 839px (Tablet Rail)
 * - expanded: 840px ~ 1279px (Tauri 900x600 / 1200x800 Rail)
 * - large:    >= 1280px (Desktop Drawer)
 * - mobileSheet: < 768px (sole ResponsiveSheet mobile threshold)
 */
export const MEDIA_QUERIES = Object.freeze({
  compact: '(max-width: 599px)',
  medium: '(min-width: 600px) and (max-width: 839px)',
  expanded: '(min-width: 840px) and (max-width: 1279px)',
  large: '(min-width: 1280px)',
  mobileSheet: '(max-width: 767px)',
  reducedMotion: '(prefers-reduced-motion: reduce)',
});

/**
 * Classify a numeric viewport width into an MD3 Window Size Class.
 *
 * @param {number} width
 * @returns {'compact' | 'medium' | 'expanded' | 'large'}
 */
export function classifyWindowWidth(width) {
  if (!Number.isFinite(width)) return 'expanded';
  if (width < 600) return 'compact';
  if (width < 840) return 'medium';
  if (width < 1280) return 'expanded';
  return 'large';
}

/**
 * Subscribe to a CSS media query via `window.matchMedia` with jsdom/SSR safe degradation.
 *
 * @param {string} query - CSS media query string (e.g. `'(max-width: 767px)'`).
 * @param {boolean} [defaultValue=false] - Fallback value when `window.matchMedia` is unavailable.
 * @returns {boolean} Whether the media query currently matches.
 */
export function useMediaQuery(query, defaultValue = false) {
  const subscribe = useCallback(
    (onStoreChange) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return () => {};
      }
      const mql = window.matchMedia(query);
      if (!mql) return () => {};

      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onStoreChange);
        return () => mql.removeEventListener('change', onStoreChange);
      }
      if (typeof mql.addListener === 'function') {
        mql.addListener(onStoreChange);
        return () => mql.removeListener(onStoreChange);
      }
      return () => {};
    },
    [query],
  );

  const getSnapshot = useCallback(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return defaultValue;
    }
    const mql = window.matchMedia(query);
    return mql ? Boolean(mql.matches) : defaultValue;
  }, [query, defaultValue]);

  return useSyncExternalStore(subscribe, getSnapshot, () => defaultValue);
}

/**
 * Return the active MD3 Window Size Class:
 * - `'compact'`  (`< 600px`)
 * - `'medium'`   (`600px ~ 839px`)
 * - `'expanded'` (`840px ~ 1279px`)
 * - `'large'`    (`>= 1280px`)
 *
 * Falls back to `window.innerWidth` classification when running under an unmocked jsdom
 * `matchMedia` stub where all media queries return `false`.
 *
 * @returns {'compact' | 'medium' | 'expanded' | 'large'}
 */
export function useWindowSizeClass() {
  const isCompact = useMediaQuery(MEDIA_QUERIES.compact, false);
  const isMedium = useMediaQuery(MEDIA_QUERIES.medium, false);
  const isExpanded = useMediaQuery(MEDIA_QUERIES.expanded, false);
  const isLarge = useMediaQuery(MEDIA_QUERIES.large, false);

  if (isLarge) return 'large';
  if (isExpanded) return 'expanded';
  if (isMedium) return 'medium';
  if (isCompact) return 'compact';

  if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth)) {
    return classifyWindowWidth(window.innerWidth);
  }
  return 'expanded';
}

/**
 * Sole `<768px` threshold hook used by `<ResponsiveSheet>` to switch between
 * Vaul MD3 Modal Bottom Sheet (`true`) and Desktop Dialog / Side Sheet (`false`).
 *
 * @returns {boolean}
 */
export function useIsMobileSheet() {
  return useMediaQuery(MEDIA_QUERIES.mobileSheet, false);
}

export default useMediaQuery;
