import { useEffect, useRef } from 'react';

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditableElement(target) {
  if (!target || typeof target !== 'object') return false;
  const tagName = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (EDITABLE_TAGS.has(tagName)) return true;
  if (target.isContentEditable) return true;
  if (typeof target.getAttribute === 'function') {
    const attr = target.getAttribute('contenteditable');
    if (attr === '' || attr === 'true' || attr === 'plaintext-only') return true;
  }
  if (typeof target.closest === 'function') {
    return Boolean(target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
  }
  return false;
}

function normalizeKey(key) {
  if (!key) return '';
  const lower = String(key).toLowerCase();
  if (lower === 'esc') return 'escape';
  if (lower === 'spacebar' || lower === 'space') return ' ';
  return lower;
}

function parseShortcut(spec) {
  if (typeof spec === 'object' && spec !== null) {
    return {
      key: normalizeKey(spec.key),
      mod: Boolean(spec.mod),
      ctrl: Boolean(spec.ctrl),
      meta: Boolean(spec.meta),
      alt: Boolean(spec.alt),
      shift: Boolean(spec.shift),
    };
  }

  const tokens = String(spec)
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);

  const parsed = {
    key: '',
    mod: false,
    ctrl: false,
    meta: false,
    alt: false,
    shift: false,
  };

  for (const token of tokens) {
    if (token === 'mod' || token === 'cmdorctrl') parsed.mod = true;
    else if (token === 'ctrl' || token === 'control') parsed.ctrl = true;
    else if (token === 'meta' || token === 'cmd' || token === 'command') parsed.meta = true;
    else if (token === 'alt' || token === 'option') parsed.alt = true;
    else if (token === 'shift') parsed.shift = true;
    else parsed.key = normalizeKey(token);
  }

  return parsed;
}

function matchesShortcut(event, parsed) {
  if (!parsed.key) return false;
  if (normalizeKey(event.key) !== parsed.key) return false;

  if (parsed.mod) {
    if (!(event.ctrlKey || event.metaKey)) return false;
  } else {
    if (Boolean(event.ctrlKey) !== parsed.ctrl) return false;
    if (Boolean(event.metaKey) !== parsed.meta) return false;
  }

  if (Boolean(event.altKey) !== parsed.alt) return false;
  if (Boolean(event.shiftKey) !== parsed.shift) return false;
  return true;
}

/**
 * @typedef {Object} ShortcutDescriptor
 * @property {string} key - Key value (e.g. `'k'`, `'Escape'`, `'b'`).
 * @property {boolean} [mod] - Match either `Ctrl` or `Meta` (Cmd).
 * @property {boolean} [ctrl]
 * @property {boolean} [meta]
 * @property {boolean} [alt]
 * @property {boolean} [shift]
 */

/**
 * @typedef {Object} UseKeyboardShortcutOptions
 * @property {boolean} [enabled=true] - Toggle listener registration.
 * @property {boolean} [allowInInput=false] - Allow firing while focused in input/textarea/select/contenteditable (e.g. `Escape`, `mod+k`).
 * @property {boolean} [preventDefault=true] - Call `event.preventDefault()` when matched.
 * @property {boolean} [stopPropagation=false] - Call `event.stopPropagation()` when matched.
 * @property {'keydown' | 'keyup'} [eventType='keydown']
 * @property {EventTarget | null} [target] - Defaults to `window`.
 */

/**
 * Register a global or scoped keyboard shortcut.
 * Automatically ignores IME composition (`event.isComposing` / `keyCode === 229`) and editable inputs
 * unless `allowInInput` is explicitly enabled.
 *
 * @param {string | ShortcutDescriptor | Array<string | ShortcutDescriptor>} shortcut
 * @param {(event: KeyboardEvent) => void} handler
 * @param {UseKeyboardShortcutOptions} [options]
 */
export function useKeyboardShortcut(shortcut, handler, options = {}) {
  const {
    enabled = true,
    allowInInput = false,
    preventDefault = true,
    stopPropagation = false,
    eventType = 'keydown',
    target,
  } = options;

  const handlerRef = useRef(handler);
  const shortcutRef = useRef(shortcut);

  useEffect(() => {
    handlerRef.current = handler;
    shortcutRef.current = shortcut;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    const eventTarget = target ?? (typeof window !== 'undefined' ? window : null);
    if (!eventTarget || typeof eventTarget.addEventListener !== 'function') {
      return undefined;
    }

    const listener = (event) => {
      // Never intercept active IME composition
      if (event.isComposing || event.keyCode === 229) return;
      if (!allowInInput && isEditableElement(event.target)) return;

      const current = shortcutRef.current;
      const list = Array.isArray(current) ? current : [current];
      const matched = list.some((item) => matchesShortcut(event, parseShortcut(item)));
      if (!matched) return;

      if (preventDefault) event.preventDefault();
      if (stopPropagation) event.stopPropagation();
      handlerRef.current?.(event);
    };

    eventTarget.addEventListener(eventType, listener);
    return () => {
      eventTarget.removeEventListener(eventType, listener);
    };
  }, [enabled, allowInInput, preventDefault, stopPropagation, eventType, target]);
}

export default useKeyboardShortcut;
