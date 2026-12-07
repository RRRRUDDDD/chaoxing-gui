import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  getThemeSnapshot,
  setThemePreference,
  subscribeThemeStore,
  syncThemeStore,
} from './theme';

const ThemeContext = createContext(null);

function useThemeStoreValue(syncOnMount = true) {
  const snapshot = useSyncExternalStore(subscribeThemeStore, getThemeSnapshot, getThemeSnapshot);

  useEffect(() => {
    if (syncOnMount) syncThemeStore({ animate: false });
  }, [syncOnMount]);

  const setPreference = useCallback((next) => {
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

export function ThemeProvider({ children }) {
  const value = useThemeStoreValue(true);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const context = useContext(ThemeContext);
  const storeValue = useThemeStoreValue(context === null);
  return context || storeValue;
}
