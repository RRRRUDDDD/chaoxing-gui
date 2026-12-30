import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import {
  getThemeSnapshot,
  setThemePreference,
  subscribeThemeStore,
  syncThemeStore,
  type ResolvedTheme,
  type ThemePreference,
} from './theme';

export type { ResolvedTheme, ThemePreference } from './theme';

export interface ThemeContextValue {
  preference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  systemTheme: ResolvedTheme;
  setPreference: (next: ThemePreference) => void;
}

export interface ThemeProviderProps {
  children: ReactNode;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function useThemeStoreValue(syncOnMount = true): ThemeContextValue {
  const snapshot = useSyncExternalStore(subscribeThemeStore, getThemeSnapshot, getThemeSnapshot);

  useEffect(() => {
    if (syncOnMount) syncThemeStore({ animate: false });
  }, [syncOnMount]);

  const setPreference = useCallback((next: ThemePreference) => {
    setThemePreference(next);
  }, []);

  return useMemo(
    () => ({
      preference: snapshot.preference,
      resolvedTheme: snapshot.resolvedTheme,
      systemTheme: snapshot.systemTheme,
      setPreference,
    }),
    [snapshot.preference, snapshot.resolvedTheme, snapshot.systemTheme, setPreference],
  );
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const value = useThemeStoreValue(true);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  const storeValue = useThemeStoreValue(context === null);
  return context || storeValue;
}
