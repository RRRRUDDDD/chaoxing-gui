import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  THEME_COLORS,
  THEME_STORAGE_KEY,
  applyThemeToDocument,
  normalizeThemePreference,
  readStoredThemePreference,
  resetThemeStore,
  resolveTheme,
  writeStoredThemePreference,
} from './theme';
import { ThemeProvider } from './themeContext';
import ThemeToggle from '../components/ThemeToggle';

type MediaChangeListener = (event: { matches: boolean }) => void;

type DocumentWithOptionalViewTransition = Omit<Document, 'startViewTransition'> & {
  startViewTransition?: (cb: () => void) => { finished: Promise<void>; skipTransition: () => void };
};

function createMatchMediaController(initialMatches = false) {
  let matches = initialMatches;
  const listeners = new Set<MediaChangeListener>();
  const matchMedia = vi.fn((query: string) => ({
    media: query,
    get matches() {
      return query === '(prefers-color-scheme: dark)' ? matches : false;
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
      matches = next;
      for (const cb of [...listeners]) {
        cb({ matches: next });
      }
    },
    listenerCount: () => listeners.size,
  };
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeTransition;
  document.documentElement.style.colorScheme = '';
  resetThemeStore();
});

afterEach(() => {
  cleanup();
  resetThemeStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('theme utilities', () => {
  it('normalizes and persists theme preference safely', () => {
    expect(normalizeThemePreference('light')).toBe('light');
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('system')).toBe('system');
    expect(normalizeThemePreference('invalid')).toBe('system');
    expect(normalizeThemePreference(null)).toBe('system');

    expect(readStoredThemePreference()).toBe('system');
    writeStoredThemePreference('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(readStoredThemePreference()).toBe('dark');
  });

  it('resolves explicit and system themes and applies them to documentElement', () => {
    expect(resolveTheme('light', 'dark')).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('system', 'dark')).toBe('dark');
    expect(resolveTheme('system', 'light')).toBe('light');

    applyThemeToDocument('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');

    applyThemeToDocument('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it('syncs meta theme-color and guards view transition re-entry safely', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = THEME_COLORS.light;
    document.head.appendChild(meta);
    const doc = document as DocumentWithOptionalViewTransition;

    try {
      applyThemeToDocument('dark');
      expect(meta.getAttribute('content')).toBe('#131314');

      const skipFirst = vi.fn();
      const skipSecond = vi.fn();
      let callCount = 0;
      doc.startViewTransition = vi.fn((cb: () => void) => {
        callCount += 1;
        cb();
        return {
          finished: new Promise<void>(() => {}),
          skipTransition: callCount === 1 ? skipFirst : skipSecond,
        };
      });

      applyThemeToDocument('light', { animate: true });
      expect(meta.getAttribute('content')).toBe('#F0F4F9');
      expect(skipFirst).not.toHaveBeenCalled();

      applyThemeToDocument('dark', { animate: true });
      expect(skipFirst).toHaveBeenCalledTimes(1);
      expect(meta.getAttribute('content')).toBe('#131314');
    } finally {
      delete doc.startViewTransition;
      meta.remove();
    }
  });
});

describe('ThemeProvider and ThemeToggle', () => {
  it('follows system color scheme dynamically when preference is system', () => {
    const controller = createMatchMediaController(false);
    window.matchMedia = controller.matchMedia;

    const { unmount } = render(
      <ThemeProvider>
        <ThemeToggle compact={false} />
      </ThemeProvider>,
    );

    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByText(/当前显示：浅色（跟随系统偏好）/)).toBeTruthy();
    expect(controller.listenerCount()).toBe(1);

    act(() => {
      controller.setDark(true);
    });
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(screen.getByText(/当前显示：暗色（跟随系统偏好）/)).toBeTruthy();

    act(() => {
      controller.setDark(false);
    });
    expect(document.documentElement.dataset.theme).toBe('light');

    unmount();
    expect(controller.listenerCount()).toBe(0);
  });

  it('switches between light, dark, and system and persists preference to localStorage', () => {
    const controller = createMatchMediaController(true);
    window.matchMedia = controller.matchMedia;

    render(
      <ThemeProvider>
        <ThemeToggle compact />
      </ThemeProvider>,
    );

    expect(document.documentElement.dataset.theme).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: '切换到浅色主题' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByRole('button', { name: '切换到浅色主题' }).getAttribute('aria-pressed')).toBe('true');

    // System changes must not override explicit light preference.
    act(() => {
      controller.setDark(true);
    });
    expect(document.documentElement.dataset.theme).toBe('light');

    fireEvent.click(screen.getByRole('button', { name: '切换到暗色主题' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    fireEvent.click(screen.getByRole('button', { name: '切换到跟随系统主题' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('handles matchMedia mocks without addEventListener gracefully', () => {
    window.matchMedia = vi.fn(() => ({ matches: true }) as unknown as MediaQueryList);

    render(
      <ThemeProvider>
        <ThemeToggle compact />
      </ThemeProvider>,
    );

    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
