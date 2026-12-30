import { configure } from '@testing-library/react';

// Allow lazy-loaded route chunks (React.lazy) sufficient headroom under parallel Vitest transforms.
configure({ asyncUtilTimeout: 3000 });

// Unified jsdom polyfills for Radix UI, Vaul, and TanStack Virtual.
// All polyfills are guarded so existing per-test mocks remain unaffected.

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverPolyfill implements ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverPolyfill;
  if (typeof window !== 'undefined' && typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = ResizeObserverPolyfill;
  }
}

if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value(query: string): MediaQueryList {
      return {
        matches: false,
        media: String(query),
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return false;
        },
      };
    },
  });
}

if (typeof Element !== 'undefined') {
  // Guard against nwsapi@2.2.27 + jsdom infinite recursion in matchesNative()
  // when @floating-ui/dom's isTopLayer() queries :modal / :popover-open / :fullscreen.
  // Because jsdom delegates Element.prototype.matches to nwsapi without installing
  // a separate native matcher, nwsapi calls node.matches() recursively until stack
  // overflow (~2M+ calls per Radix DropdownMenu/Popover open).
  if (typeof Element.prototype.matches === 'function') {
    const originalMatches = Element.prototype.matches;
    let inMatches = false;
    Object.defineProperty(Element.prototype, 'matches', {
      configurable: true,
      writable: true,
      value(this: Element, selector: string) {
        if (inMatches) return false;
        inMatches = true;
        try {
          return originalMatches.call(this, selector);
        } finally {
          inMatches = false;
        }
      },
    });
  }
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value() {},
    });
  }
  if (typeof Element.prototype.hasPointerCapture !== 'function') {
    Object.defineProperty(Element.prototype, 'hasPointerCapture', {
      configurable: true,
      writable: true,
      value() {
        return false;
      },
    });
  }
  if (typeof Element.prototype.setPointerCapture !== 'function') {
    Object.defineProperty(Element.prototype, 'setPointerCapture', {
      configurable: true,
      writable: true,
      value() {},
    });
  }
  if (typeof Element.prototype.releasePointerCapture !== 'function') {
    Object.defineProperty(Element.prototype, 'releasePointerCapture', {
      configurable: true,
      writable: true,
      value() {},
    });
  }
}
