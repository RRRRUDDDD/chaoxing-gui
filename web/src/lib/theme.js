export const THEME_STORAGE_KEY = 'chaoxing_theme_preference';
export const THEME_PREFERENCES = ['light', 'dark', 'system'];
export const DEFAULT_THEME_PREFERENCE = 'system';
export const THEME_COLORS = {
  light: '#F0F4F9',
  dark: '#131314',
};

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export function normalizeThemePreference(value) {
  return value === 'light' || value === 'dark' || value === 'system'
    ? value
    : DEFAULT_THEME_PREFERENCE;
}

export function readStoredThemePreference(storage = globalThis?.localStorage) {
  if (!storage || typeof storage.getItem !== 'function') return DEFAULT_THEME_PREFERENCE;
  try {
    return normalizeThemePreference(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_THEME_PREFERENCE;
  }
}

export function writeStoredThemePreference(preference, storage = globalThis?.localStorage) {
  const normalized = normalizeThemePreference(preference);
  if (!storage || typeof storage.setItem !== 'function') return normalized;
  try {
    storage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore quota or private-mode storage failures; in-memory preference still applies.
  }
  return normalized;
}

export function getSystemTheme(matchMediaFn = globalThis?.window?.matchMedia) {
  if (typeof matchMediaFn !== 'function') return 'light';
  try {
    return matchMediaFn.call(globalThis.window, DARK_MEDIA_QUERY)?.matches === true ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function prefersReducedMotion(matchMediaFn = globalThis?.window?.matchMedia) {
  if (typeof matchMediaFn !== 'function') return false;
  try {
    return matchMediaFn.call(globalThis.window, REDUCED_MOTION_QUERY)?.matches === true;
  } catch {
    return false;
  }
}

export function resolveTheme(preference, systemTheme = getSystemTheme()) {
  const normalized = normalizeThemePreference(preference);
  if (normalized === 'light' || normalized === 'dark') return normalized;
  return systemTheme === 'dark' ? 'dark' : 'light';
}

let activeViewTransition = null;
let transitionFallbackTimer = null;

function clearActiveTransition() {
  if (transitionFallbackTimer) {
    clearTimeout(transitionFallbackTimer);
    transitionFallbackTimer = null;
  }
  activeViewTransition = null;
}

export function applyThemeToDocument(
  resolvedTheme,
  { doc = globalThis?.document, animate = false } = {},
) {
  const root = doc?.documentElement;
  if (!root) return;
  const next = resolvedTheme === 'dark' ? 'dark' : 'light';
  const changed = Boolean(root.dataset.theme && root.dataset.theme !== next);

  const commitTheme = () => {
    root.dataset.theme = next;
    root.style.colorScheme = next;
    const meta = doc.querySelector?.('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', THEME_COLORS[next]);
    }
  };

  if (
    animate
    && changed
    && !prefersReducedMotion()
    && typeof doc.startViewTransition === 'function'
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
      const transition = doc.startViewTransition(() => {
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

export function subscribeSystemTheme(listener, matchMediaFn = globalThis?.window?.matchMedia) {
  if (typeof listener !== 'function' || typeof matchMediaFn !== 'function') {
    return () => {};
  }
  let mql;
  try {
    mql = matchMediaFn.call(globalThis.window, DARK_MEDIA_QUERY);
  } catch {
    return () => {};
  }
  if (!mql) return () => {};

  const handleChange = (event) => {
    const matches = typeof event?.matches === 'boolean' ? event.matches : Boolean(mql.matches);
    listener(matches ? 'dark' : 'light');
  };

  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handleChange);
    return () => {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', handleChange);
      }
    };
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(handleChange);
    return () => {
      if (typeof mql.removeListener === 'function') {
        mql.removeListener(handleChange);
      }
    };
  }
  return () => {};
}

export function initializeTheme() {
  const preference = readStoredThemePreference();
  const systemTheme = getSystemTheme();
  const resolvedTheme = resolveTheme(preference, systemTheme);
  applyThemeToDocument(resolvedTheme, { animate: false });
  return { preference, systemTheme, resolvedTheme };
}

// Lightweight reactive store so ThemeProvider and standalone consumers stay synced.
const storeListeners = new Set();
let storeUnsubscribeMedia = null;
let storeSnapshot = null;

function computeSnapshot(preference, systemTheme) {
  const normalized = normalizeThemePreference(preference);
  const sys = systemTheme === 'dark' ? 'dark' : 'light';
  return {
    preference: normalized,
    systemTheme: sys,
    resolvedTheme: resolveTheme(normalized, sys),
  };
}

function ensureStoreSnapshot() {
  if (!storeSnapshot) {
    storeSnapshot = computeSnapshot(readStoredThemePreference(), getSystemTheme());
  }
  return storeSnapshot;
}

function emitStoreChange() {
  for (const listener of storeListeners) {
    listener();
  }
}

export function getThemeSnapshot() {
  return ensureStoreSnapshot();
}

export function syncThemeStore({ animate = false } = {}) {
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

export function setThemePreference(preference) {
  const normalized = writeStoredThemePreference(preference);
  const systemTheme = getSystemTheme();
  storeSnapshot = computeSnapshot(normalized, systemTheme);
  applyThemeToDocument(storeSnapshot.resolvedTheme, { animate: true });
  emitStoreChange();
  return storeSnapshot;
}

export function subscribeThemeStore(listener) {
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

export function resetThemeStore() {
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
