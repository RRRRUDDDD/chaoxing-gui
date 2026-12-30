import { useEffect, useRef } from 'react';

export interface ShortcutDescriptor {
  /** Key value (e.g. `'k'`, `'Escape'`, `'b'`). */
  key: string;
  /** Match either `Ctrl` or `Meta` (Cmd). */
  mod?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export type ShortcutInput = string | ShortcutDescriptor | Array<string | ShortcutDescriptor>;

export interface UseKeyboardShortcutOptions {
  /** Toggle listener registration. */
  enabled?: boolean;
  /** Allow firing while focused in input/textarea/select/contenteditable (e.g. `Escape`, `mod+k`). */
  allowInInput?: boolean;
  /** Call `event.preventDefault()` when matched. */
  preventDefault?: boolean;
  /** Call `event.stopPropagation()` when matched. */
  stopPropagation?: boolean;
  eventType?: 'keydown' | 'keyup';
  /** Defaults to `window`. */
  target?: EventTarget | null;
}

interface ParsedShortcut {
  key: string;
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

interface EditableTargetLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => Element | null;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as EditableTargetLike;
  const tagName = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (EDITABLE_TAGS.has(tagName)) return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr === '' || attr === 'true' || attr === 'plaintext-only') return true;
  }
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
  }
  return false;
}

function normalizeKey(key: unknown): string {
  if (!key) return '';
  const lower = String(key).toLowerCase();
  if (lower === 'esc') return 'escape';
  if (lower === 'spacebar' || lower === 'space') return ' ';
  return lower;
}

function parseShortcut(spec: string | ShortcutDescriptor): ParsedShortcut {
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

  const parsed: ParsedShortcut = {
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

function matchesShortcut(event: KeyboardEvent, parsed: ParsedShortcut): boolean {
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
 * Register a global or scoped keyboard shortcut.
 * Automatically ignores IME composition (`event.isComposing` / `keyCode === 229`) and editable inputs
 * unless `allowInInput` is explicitly enabled.
 */
export function useKeyboardShortcut(
  shortcut: ShortcutInput,
  handler: (event: KeyboardEvent) => void,
  options: UseKeyboardShortcutOptions = {},
): void {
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

    const listener: EventListener = (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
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
