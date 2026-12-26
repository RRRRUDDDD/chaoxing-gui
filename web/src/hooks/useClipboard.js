import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * @typedef {Object} UseClipboardOptions
 * @property {number} [timeout=1600] - Duration in milliseconds to keep `copied === true`.
 */

/**
 * @typedef {Object} UseClipboardResult
 * @property {boolean} copied - Whether the latest copy succeeded recently.
 * @property {(text: string) => Promise<boolean>} copy - Attempt to copy text; resolves to `true` on success.
 * @property {string | null} fallbackText - Non-null when clipboard APIs fail (e.g. non-secure HTTP context), allowing manual copy UI.
 * @property {() => void} clearFallback - Dismiss the fallback text state.
 */

function copyWithExecCommand(text) {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  try {
    textarea.focus();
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
 *
 * @param {UseClipboardOptions} [options]
 * @returns {UseClipboardResult}
 */
export function useClipboard(options = {}) {
  const { timeout = 1600 } = options;
  const [copied, setCopied] = useState(false);
  const [fallbackText, setFallbackText] = useState(null);
  const timerRef = useRef(null);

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
    async (rawText) => {
      const text = rawText === null || rawText === undefined ? '' : String(rawText);
      if (!text) return false;

      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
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
