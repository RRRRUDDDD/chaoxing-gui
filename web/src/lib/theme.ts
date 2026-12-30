import { syncAndroidThemeBars } from './androidBridge';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeSnapshot {
  preference: ThemePreference;
  systemTheme: ResolvedTheme;
  resolvedTheme: ResolvedTheme;
}

export interface ApplyThemeOptions {
  doc?: Document | null;
  animate?: boolean;
}

export interface SyncThemeStoreOptions {
  animate?: boolean;
}

interface ViewTransitionLike {
  finished?: Promise<unknown>;
  skipTransition?: () => void;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

type MatchMediaLike = (query: string) => MediaQueryList | null | undefined;
type ThemeStorageLike = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

export const THEME_STORAGE_KEY = 'chaoxing_theme_preference';
export const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system'];
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';
export const THEME_COLORS: Readonly<Record<ResolvedTheme, string>> = {
  light: '#F0F4F9',
  dark: '#131314',
};

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system'
    ? value
    : DEFAULT_THEME_PREFERENCE;
}

export function readStoredThemePreference(storage: ThemeStorageLike = globalThis?.localStorage): ThemePreference {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_THEME_PREFERENCE;
  try {
    return normalizeThemePreference(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

export function writeStoredThemePreference(
  preference: unknown,
  storage: ThemeStorageLike = globalThis?.localStorage,
): ThemePreference {
  const normalized = normalizeThemePreference(preference);
  if (!storage || typeof storage.setItem !== 'function') return normalized;
  try {
    storage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore quota or private-mode storage failures; in-memory preference still applies.
  }
  return normalized;
}

export function getSystemTheme(matchMediaFn: MatchMediaLike | undefined = globalThis?.window?.matchMedia): ResolvedTheme {
  if (typeof matchMediaFn !== 'function') return 'light';
  try {
    return matchMediaFn.call(globalThis.window, DARK_MEDIA_QUERY)?.matches === true ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function prefersReducedMotion(matchMediaFn: MatchMediaLike | undefined = globalThis?.window?.matchMedia): boolean {
  if (typeof matchMediaFn !== 'function') return false;
  try {
    return matchMediaFn.call(globalThis.window, REDUCED_MOTION_QUERY)?.matches === true;
  } catch {
    return false;
  }
}

export function resolveTheme(preference: unknown, systemTheme: ResolvedTheme = getSystemTheme()): ResolvedTheme {
  const normalized = normalizeThemePreference(preference);
  if (normalized === 'light' || normalized === 'dark') return normalized;
  return systemTheme === 'dark' ? 'dark' : 'light';
}

let activeViewTransition: ViewTransitionLike | null = null;
let transitionFallbackTimer: ReturnType<typeof setTimeout> | null = null;

function clearActiveTransition(): void {
  if (transitionFallbackTimer) {
    clearTimeout(transitionFallbackTimer);
    transitionFallbackTimer = null;
  }
  activeViewTransition = null;
}

export function applyThemeToDocument(
  resolvedTheme: ResolvedTheme | string,
  { doc = globalThis?.document, animate = false }: ApplyThemeOptions = {},
): void {
  const root = doc?.documentElement;
  if (!root || !doc) return;
  const next: ResolvedTheme = resolvedTheme === 'dark' ? 'dark' : 'light';
  const changed = Boolean(root.dataset.theme && root.dataset.theme !== next);

  const commitTheme = () => {
    root.dataset.theme = next;
    root.style.colorScheme = next;
    const meta = doc.querySelector?.('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', THEME_COLORS[next]);
    }
    if (doc === globalThis?.document) {
      syncAndroidThemeBars(next === 'dark');
    }
  };

  const transitionDoc = doc as DocumentWithViewTransition;
  if (
    animate
    && changed
    && !prefersReducedMotion()
    && typeof transitionDoc.startViewTransition === 'function'
  ) {
    if (activeViewTransition) {
      try {
        activeViewTransition.skipTransition?.();
      } catch {
        // Ignore skipTransition errors on settled transitions.
      }
      clearActiveTransition();
    }
    try {
      const transition = transitionDoc.startViewTransition(() => {
        commitTheme();
      });
      activeViewTransition = transition;
      transitionFallbackTimer = setTimeout(() => {
        if (activeViewTransition === transition) {
          clearActiveTransition();
        }
      }, 400);
      Promise.resolve(transition?.finished)
        .catch(() => {})
        .finally(() => {
          if (activeViewTransition === transition) {
            clearActiveTransition();
          }
        });
      return;
    } catch {
      clearActiveTransition();
    }
  }

  commitTheme();
}

export function subscribeSystemTheme(
  listener: (theme: ResolvedTheme) => void,
  matchMediaFn: MatchMediaLike | undefined = globalThis?.window?.matchMedia,
): () => void {
  if (typeof listener !== 'function' || typeof matchMediaFn !== 'function') {
    return () => {};
  }
  let mql: MediaQueryList | null | undefined;
  try {
    mql = matchMediaFn.call(globalThis.window, DARK_MEDIA_QUERY);
  } catch {
    return () => {};
  }
  if (!mql) return () => {};

  const handleChange = (event?: Partial<MediaQueryListEvent>) => {
    const matches = typeof event?.matches === 'boolean' ? event.matches : Boolean(mql?.matches);
    listener(matches ? 'dark' : 'light');
  };

  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handleChange);
    return () => {
      if (typeof mql?.removeEventListener === 'function') {
        mql.removeEventListener('change', handleChange);
      }
    };
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(handleChange);
    return () => {
      if (typeof mql?.removeListener === 'function') {
        mql.removeListener(handleChange);
      }
    };
  }
  return () => {};
}

export function initializeTheme(): ThemeSnapshot {
  const preference = readStoredThemePreference();
  const systemTheme = getSystemTheme();
  const resolvedTheme = resolveTheme(preference, systemTheme);
  applyThemeToDocument(resolvedTheme, { animate: false });
  return { preference, systemTheme, resolvedTheme };
}

// Lightweight reactive store so ThemeProvider and standalone consumers stay synced.
const storeListeners = new Set<() => void>();
let storeUnsubscribeMedia: (() => void) | null = null;
let storeSnapshot: ThemeSnapshot | null = null;

function computeSnapshot(preference: unknown, systemTheme: ResolvedTheme): ThemeSnapshot {
  const normalized = normalizeThemePreference(preference);
  const sys: ResolvedTheme = systemTheme === 'dark' ? 'dark' : 'light';
  return {
    preference: normalized,
    systemTheme: sys,
    resolvedTheme: resolveTheme(normalized, sys),
  };
}

function ensureStoreSnapshot(): ThemeSnapshot {
  if (!storeSnapshot) {
    storeSnapshot = computeSnapshot(readStoredThemePreference(), getSystemTheme());
  }
  return storeSnapshot;
}

function emitStoreChange(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

export function getThemeSnapshot(): ThemeSnapshot {
  return ensureStoreSnapshot();
}

export function syncThemeStore({ animate = false }: SyncThemeStoreOptions = {}): ThemeSnapshot {
  const next = computeSnapshot(readStoredThemePreference(), getSystemTheme());
  const prev = storeSnapshot;
  const changed = !prev
    || prev.preference !== next.preference
    || prev.systemTheme !== next.systemTheme
    || prev.resolvedTheme !== next.resolvedTheme;
  storeSnapshot = next;
  applyThemeToDocument(next.resolvedTheme, { animate });
  if (changed) emitStoreChange();
  return next;
}

export function setThemePreference(preference: ThemePreference | string): ThemeSnapshot {
  const normalized = writeStoredThemePreference(preference);
  const systemTheme = getSystemTheme();
  storeSnapshot = computeSnapshot(normalized, systemTheme);
  applyThemeToDocument(storeSnapshot.resolvedTheme, { animate: true });
  emitStoreChange();
  return storeSnapshot;
}

export function subscribeThemeStore(listener: () => void): () => void {
  storeListeners.add(listener);
  if (!storeUnsubscribeMedia) {
    storeUnsubscribeMedia = subscribeSystemTheme((nextSystem) => {
      const current = ensureStoreSnapshot();
      if (current.systemTheme === nextSystem) return;
      storeSnapshot = computeSnapshot(current.preference, nextSystem);
      applyThemeToDocument(storeSnapshot.resolvedTheme, { animate: current.preference === 'system' });
      emitStoreChange();
    });
  }
  return () => {
    storeListeners.delete(listener);
    if (storeListeners.size === 0 && storeUnsubscribeMedia) {
      storeUnsubscribeMedia();
      storeUnsubscribeMedia = null;
    }
  };
}

export function resetThemeStore(): void {
  if (activeViewTransition) {
    try {
      activeViewTransition.skipTransition?.();
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActiveTransition();
  if (storeUnsubscribeMedia) {
    storeUnsubscribeMedia();
    storeUnsubscribeMedia = null;
  }
  storeSnapshot = null;
}
