import { useEffect, useRef } from 'react';

type BackHandlerEntry = {
  id: number;
  handler: () => boolean | void;
};

type WindowWithBackHandler = Window & {
  __cxHandleBack?: () => boolean;
};

let nextEntryId = 1;
const backStack: BackHandlerEntry[] = [];

function handleGlobalBack(): boolean {
  for (let i = backStack.length - 1; i >= 0; i -= 1) {
    const entry = backStack[i];
    try {
      const result = entry.handler();
      if (result !== false) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function ensureGlobalBackHookInstalled(): void {
  if (typeof window === 'undefined') return;
  const win = window as WindowWithBackHandler;
  if (win.__cxHandleBack !== handleGlobalBack) {
    win.__cxHandleBack = handleGlobalBack;
  }
}

export function registerBackHandler(handler: () => boolean | void): () => void {
  ensureGlobalBackHookInstalled();
  const id = nextEntryId++;
  backStack.push({ id, handler });
  return () => {
    const idx = backStack.findIndex((entry) => entry.id === id);
    if (idx >= 0) {
      backStack.splice(idx, 1);
    }
  };
}

export function invokeBackHandler(): boolean {
  return handleGlobalBack();
}

export function useRegisterBackHandler(active: boolean, onBack: () => boolean | void): void {
  const onBackRef = useRef(onBack);

  useEffect(() => {
    onBackRef.current = onBack;
  });

  useEffect(() => {
    if (!active) return undefined;
    return registerBackHandler(() => onBackRef.current());
  }, [active]);
}

ensureGlobalBackHookInstalled();
