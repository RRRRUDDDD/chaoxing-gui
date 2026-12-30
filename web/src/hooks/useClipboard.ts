import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseClipboardOptions {
  /** Duration in milliseconds to keep `copied === true`. */
  timeout?: number;
}

export interface UseClipboardResult {
  /** Whether the latest copy succeeded recently. */
  copied: boolean;
  /** Attempt to copy text; resolves to `true` on success. */
  copy: (text: string | number | null | undefined) => Promise<boolean>;
  /** Non-null when clipboard APIs fail (e.g. non-secure HTTP context), allowing manual copy UI. */
  fallbackText: string | null;
  /** Dismiss the fallback text state. */
  clearFallback: () => void;
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('inputmode', 'none');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.fontSize = '16px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/**
 * Clipboard helper with `navigator.clipboard.writeText` primary path,
 * hidden-textarea `execCommand('copy')` degradation, and explicit `fallbackText` state
 * for restricted / non-secure contexts.
 */
export function useClipboard(options: UseClipboardOptions = {}): UseClipboardResult {
  const { timeout = 1600 } = options;
  const [copied, setCopied] = useState(false);
  const [fallbackText, setFallbackText] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const markCopied = useCallback(() => {
    setFallbackText(null);
    setCopied(true);
    clearTimer();
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, timeout);
  }, [clearTimer, timeout]);

  const copy = useCallback(
    async (rawText: string | number | null | undefined): Promise<boolean> => {
      const text = rawText === null || rawText === undefined ? '' : String(rawText);
      if (!text) return false;

      const isSecure = typeof window === 'undefined' || window.isSecureContext !== false;
      if (
        isSecure
        && typeof navigator !== 'undefined'
        && navigator.clipboard
        && typeof navigator.clipboard.writeText === 'function'
      ) {
        try {
          await navigator.clipboard.writeText(text);
          markCopied();
          return true;
        } catch {
          // Fall through to execCommand fallback
        }
      }

      if (copyWithExecCommand(text)) {
        markCopied();
        return true;
      }

      setCopied(false);
      setFallbackText(text);
      return false;
    },
    [markCopied],
  );

  const clearFallback = useCallback(() => {
    setFallbackText(null);
  }, []);

  return {
    copied,
    copy,
    fallbackText,
    clearFallback,
  };
}

export default useClipboard;
