import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useVisualViewport } from './useVisualViewport';

interface ViewportConsumerProps {
  enabled?: boolean;
  cssVarName?: string | null;
}

function ViewportConsumer({ enabled = true, cssVarName = '--vkb-viewport-height' }: ViewportConsumerProps) {
  const state = useVisualViewport({ enabled, cssVarName });
  return <div data-height={state.height} />;
}

describe('useVisualViewport ref-counting', () => {
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;

  beforeEach(() => {
    document.documentElement.style.removeProperty('--vkb-viewport-height');
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 844 });
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      writable: true,
      value: {
        height: 620,
        offsetTop: 0,
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });

  afterEach(() => {
    cleanup();
    document.documentElement.style.removeProperty('--vkb-viewport-height');
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: originalInnerHeight });
    Object.defineProperty(window, 'visualViewport', { configurable: true, writable: true, value: originalVisualViewport });
  });

  it('keeps --vkb-viewport-height intact when one of two concurrent consumers unmounts, and removes it when the last consumer unmounts', () => {
    const shell = render(<ViewportConsumer enabled />);
    expect(document.documentElement.style.getPropertyValue('--vkb-viewport-height')).toBe('620px');

    const overlay = render(<ViewportConsumer enabled />);
    expect(document.documentElement.style.getPropertyValue('--vkb-viewport-height')).toBe('620px');

    // Closing overlay (e.g. QuickTutorPanel) must NOT wipe AppShell's CSS variable.
    act(() => {
      overlay.unmount();
    });
    expect(document.documentElement.style.getPropertyValue('--vkb-viewport-height')).toBe('620px');

    // Once the final consumer unmounts, the CSS variable is cleaned up.
    act(() => {
      shell.unmount();
    });
    expect(document.documentElement.style.getPropertyValue('--vkb-viewport-height')).toBe('');
  });
});
