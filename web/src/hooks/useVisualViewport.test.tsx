import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppProviders } from '../app/providers';
import { AppShell } from '../shell/AppShell';
import { useVisualViewport } from './useVisualViewport';

interface MockVisualViewport {
  height: number;
  offsetTop: number;
  listeners: Record<string, Set<() => void>>;
  addEventListener: (event: string, fn: () => void) => void;
  removeEventListener: (event: string, fn: () => void) => void;
  emit: (event: string) => void;
}

function createMockVisualViewport(height: number, offsetTop = 0): MockVisualViewport {
  const listeners: Record<string, Set<() => void>> = {};
  return {
    height,
    offsetTop,
    listeners,
    addEventListener(event, fn) {
      if (!listeners[event]) listeners[event] = new Set();
      listeners[event].add(fn);
    },
    removeEventListener(event, fn) {
      listeners[event]?.delete(fn);
    },
    emit(event) {
      for (const fn of [...(listeners[event] || [])]) fn();
    },
  };
}

describe('Phase 3: useVisualViewport & AppShell keyboard/bottom-dock behavior', () => {
  const origInnerHeight = window.innerHeight;
  const origInnerWidth = window.innerWidth;
  const origVisualViewport = window.visualViewport;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });
    delete document.documentElement.dataset.keyboardOpen;
    document.documentElement.style.removeProperty('--vkb-viewport-height');
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: origInnerHeight });
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: origVisualViewport });
    window.matchMedia = origMatchMedia;
    delete document.documentElement.dataset.keyboardOpen;
    document.documentElement.style.removeProperty('--vkb-viewport-height');
  });

  it('detects Android resizes-content virtual keyboard where innerHeight === visualViewport.height', () => {
    const vv = createMockVisualViewport(844, 0);
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: vv });

    const input = document.createElement('input');
    document.body.appendChild(input);

    const { result } = renderHook(() => useVisualViewport({ enabled: true }));
    expect(result.current.isKeyboardOpen).toBe(false);

    act(() => {
      input.focus();
      document.dispatchEvent(new Event('focusin'));
      // Under interactive-widget=resizes-content, BOTH window.innerHeight and vv.height shrink by ~320px
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 524 });
      vv.height = 524;
      vv.emit('resize');
    });

    expect(result.current.isKeyboardOpen).toBe(true);
    expect(result.current.keyboardHeight).toBe(320);
    expect(document.documentElement.dataset.keyboardOpen).toBe('true');
    expect(document.documentElement.style.getPropertyValue('--vkb-viewport-height')).toBe('524px');

    act(() => {
      input.blur();
      document.dispatchEvent(new Event('focusout'));
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });
      vv.height = 844;
      vv.emit('resize');
    });

    expect(result.current.isKeyboardOpen).toBe(false);
    expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();
    document.body.removeChild(input);
  });

  it('detects iOS Safari virtual keyboard even when offsetTop > 0 after scrolling', () => {
    const vv = createMockVisualViewport(844, 0);
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: vv });

    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);

    const { result } = renderHook(() => useVisualViewport({ enabled: true }));

    act(() => {
      textarea.focus();
      document.dispatchEvent(new Event('focusin'));
      // iOS Safari keeps window.innerHeight = 844, shrinks vv.height = 500, and scrolls offsetTop = 260
      vv.height = 500;
      vv.offsetTop = 260;
      vv.emit('resize');
    });

    expect(result.current.isKeyboardOpen).toBe(true);
    expect(result.current.keyboardHeight).toBe(344);
    document.body.removeChild(textarea);
  });

  it('hides MobileBottomNav on compact routes when soft keyboard opens', () => {
    const vv = createMockVisualViewport(844, 0);
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: vv });
    window.matchMedia = ((query: string) => ({
      media: query,
      matches: query.includes('max-width: 599px'),
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/courses']}>
          <AppShell>
            <input aria-label="搜索课程" />
          </AppShell>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(screen.getByTestId('mobile-bottom-nav')).toBeTruthy();

    const input = screen.getByLabelText('搜索课程');
    act(() => {
      input.focus();
      document.dispatchEvent(new Event('focusin'));
      Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 500 });
      vv.height = 500;
      vv.emit('resize');
    });

    expect(screen.queryByTestId('mobile-bottom-nav')).toBeNull();
  });
});
