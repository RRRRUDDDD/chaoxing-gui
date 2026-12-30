import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MEDIA_QUERIES,
  useIsMobileSheet,
  useMediaQuery,
  useWindowSizeClass,
} from './useMediaQuery';

type MediaChangeCallback = (event: { matches: boolean; media?: string }) => void;

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = window.innerWidth;

function evaluateQuery(query: string, width: number): boolean {
  const minMatch = query.match(/min-width:\s*(\d+)px/);
  const maxMatch = query.match(/max-width:\s*(\d+)px/);
  if (!minMatch && !maxMatch) return false;
  const minOk = minMatch ? width >= Number(minMatch[1]) : true;
  const maxOk = maxMatch ? width <= Number(maxMatch[1]) : true;
  return minOk && maxOk;
}

function createViewportController(initialWidth: number) {
  let currentWidth = initialWidth;
  const listenersByQuery = new Map<string, Set<MediaChangeCallback>>();

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: currentWidth,
  });

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value(query: string) {
      const q = String(query);
      if (!listenersByQuery.has(q)) {
        listenersByQuery.set(q, new Set());
      }
      const set = listenersByQuery.get(q)!;
      return {
        get matches() {
          return evaluateQuery(q, currentWidth);
        },
        media: q,
        onchange: null,
        addEventListener(event: string, cb: MediaChangeCallback) {
          if (event === 'change') set.add(cb);
        },
        removeEventListener(event: string, cb: MediaChangeCallback) {
          if (event === 'change') set.delete(cb);
        },
        addListener(cb: MediaChangeCallback) {
          set.add(cb);
        },
        removeListener(cb: MediaChangeCallback) {
          set.delete(cb);
        },
        dispatchEvent() {
          return false;
        },
      };
    },
  });

  return {
    setWidth(nextWidth: number) {
      currentWidth = nextWidth;
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: nextWidth,
      });
      for (const [q, set] of listenersByQuery.entries()) {
        const matches = evaluateQuery(q, currentWidth);
        for (const cb of [...set]) {
          cb({ matches, media: q });
        }
      }
    },
  };
}

function Probe({ query = MEDIA_QUERIES.mobileSheet }: { query?: string }) {
  const sizeClass = useWindowSizeClass();
  const isMobileSheet = useIsMobileSheet();
  const customMatch = useMediaQuery(query);
  return (
    <div>
      <span data-testid="size-class">{sizeClass}</span>
      <span data-testid="mobile-sheet">{String(isMobileSheet)}</span>
      <span data-testid="custom-match">{String(customMatch)}</span>
    </div>
  );
}

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: originalInnerWidth,
  });
});

describe('useMediaQuery / useWindowSizeClass / useIsMobileSheet', () => {
  it('classifies all 4 MD3 Window Size Classes accurately across breakpoints', () => {
    const viewport = createViewportController(390);
    render(<Probe />);

    expect(screen.getByTestId('size-class').textContent).toBe('compact');
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('true');

    act(() => viewport.setWidth(599));
    expect(screen.getByTestId('size-class').textContent).toBe('compact');

    act(() => viewport.setWidth(600));
    expect(screen.getByTestId('size-class').textContent).toBe('medium');
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('true');

    act(() => viewport.setWidth(839));
    expect(screen.getByTestId('size-class').textContent).toBe('medium');
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('false');

    act(() => viewport.setWidth(840));
    expect(screen.getByTestId('size-class').textContent).toBe('expanded');

    act(() => viewport.setWidth(1200));
    expect(screen.getByTestId('size-class').textContent).toBe('expanded');

    act(() => viewport.setWidth(1279));
    expect(screen.getByTestId('size-class').textContent).toBe('expanded');

    act(() => viewport.setWidth(1280));
    expect(screen.getByTestId('size-class').textContent).toBe('large');
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('false');

    act(() => viewport.setWidth(1440));
    expect(screen.getByTestId('size-class').textContent).toBe('large');
  });

  it('enforces exact 768px threshold for useIsMobileSheet', () => {
    const viewport = createViewportController(767);
    render(<Probe />);
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('true');

    act(() => viewport.setWidth(768));
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('false');
  });

  it('supports legacy matchMedia addListener/removeListener fallback', () => {
    let matches = true;
    const listeners = new Set<MediaChangeCallback>();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value(query: string) {
        return {
          get matches() {
            return query === '(max-width: 767px)' ? matches : false;
          },
          media: query,
          addListener(cb: MediaChangeCallback) {
            listeners.add(cb);
          },
          removeListener(cb: MediaChangeCallback) {
            listeners.delete(cb);
          },
        };
      },
    });

    const { unmount } = render(<Probe />);
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('true');

    act(() => {
      matches = false;
      for (const cb of [...listeners]) cb({ matches: false });
    });
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('false');

    unmount();
    expect(listeners.size).toBe(0);
  });

  it('degrades safely when window.matchMedia is missing', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1024,
    });

    render(<Probe />);
    expect(screen.getByTestId('size-class').textContent).toBe('expanded');
    expect(screen.getByTestId('mobile-sheet').textContent).toBe('false');
    expect(screen.getByTestId('custom-match').textContent).toBe('false');
  });
});
