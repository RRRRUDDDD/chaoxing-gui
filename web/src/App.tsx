import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { HashRouter, useNavigate } from 'react-router-dom';
import { AppProviders } from './app/providers';
import { LanAuthModal } from './components/LanAuthModal';
import { createAppQueryClient } from './app/queryClient';
import {
  APP_ROUTES,
  AppRoutes,
  initPreviewGuard,
  type LoginUserPayload,
} from './app/router';
import { fetchCapabilities } from './lib/capabilities';
import { sessionStore, validTaskId } from './lib/sessionStore';
import { useSessionStore } from './stores/useSessionStore';
import { useTaskStore } from './stores/useTaskStore';

interface AppRouterContentProps {
  queryClient: QueryClient;
  initialSearch: string;
}

function AppRouterContent({ queryClient, initialSearch }: AppRouterContentProps) {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  const handleLoginSuccess = useCallback(
    async (nextUser: LoginUserPayload, persistenceError = '') => {
      if (useSessionStore.getState().isLoggingOut) return;

      let saved: Awaited<ReturnType<typeof sessionStore.read>> | null = null;
      try {
        saved = await sessionStore.read();
      } catch {
        // Login proceeds even if storage read fails.
      }
      if (useSessionStore.getState().isLoggingOut) return;

      const authResult = await useSessionStore
        .getState()
        .setAuthenticatedUser(nextUser, { persist: false });
      if (!authResult) return;

      const { sessionGeneration } = authResult;
      const taskStore = useTaskStore.getState();
      taskStore.clearStartError();
      taskStore.setTaskNotice(persistenceError || '');

      const restoredTaskId = saved?.activeTask?.username === nextUser.username
        ? saved.activeTask.taskId
        : null;

      if (typeof restoredTaskId === 'string' && validTaskId(restoredTaskId)) {
        const recoveryPromise = taskStore.recoverActiveTask(nextUser, {
          taskId: restoredTaskId,
          waitForDetailSubscription: true,
        });
        navigateRef.current(`/monitor/${encodeURIComponent(restoredTaskId)}`, { replace: true });
        const outcome = await recoveryPromise;
        if (
          outcome?.expired
          && useSessionStore.getState().sessionGeneration === sessionGeneration
        ) {
          navigateRef.current(APP_ROUTES.COURSES, { replace: true });
        }
        return;
      }

      navigateRef.current(APP_ROUTES.COURSES, { replace: true });
    },
    [],
  );

  const handleLogout = useCallback(async () => {
    try {
      const loggedOut = await useSessionStore.getState().logout();
      if (loggedOut) {
        queryClient.clear();
        navigateRef.current(APP_ROUTES.LOGIN, { replace: true });
      }
    } catch {
      // Failure is captured in `useSessionStore.sessionError` and surfaced inline.
    }
  }, [queryClient]);

  const shellProps = useMemo(() => ({ onLogout: handleLogout }), [handleLogout]);

  return (
    <AppRoutes
      search={initialSearch}
      requireAuth
      onLoginSuccess={handleLoginSuccess}
      shellProps={shellProps}
    />
  );
}

/**
 * Production MD3 × NotebookLM Root Application.
 * Outer lifecycle in `main.tsx` stays strictly intact:
 * `ThemeProvider -> ErrorBoundary -> CloseChoice -> DesktopStartup -> App`.
 */
const ROUTER_FUTURE_FLAGS = Object.freeze({
  v7_startTransition: true,
  v7_relativeSplatPath: true,
});

function App() {
  const [queryClient] = useState(() => createAppQueryClient());
  const [initialSearch] = useState(() => {
    // Ensure clean in-memory store isolation across fresh mounts (e.g. test remounts
    // simulating browser reload) while preserving persisted storage in `sessionStore`.
    useSessionStore.getState().clearSession();
    const search = typeof window !== 'undefined' ? window.location.search : '';
    initPreviewGuard(search);
    return search;
  });

  useEffect(() => {
    // Re-run preview guard on mount so React.StrictMode double-invocation keeps preview active.
    initPreviewGuard(initialSearch);
    const isPreview = Boolean(new URLSearchParams(initialSearch).get('preview'));
    if (!isPreview) {
      void fetchCapabilities();
    }
    return () => {
      useSessionStore.getState().clearSession();
      queryClient.clear();
    };
  }, [initialSearch, queryClient]);

  return (
    <div className="App">
      <AppProviders queryClient={queryClient}>
        <LanAuthModal />
        <HashRouter future={ROUTER_FUTURE_FLAGS}>
          <AppRouterContent queryClient={queryClient} initialSearch={initialSearch} />
        </HashRouter>
      </AppProviders>
    </div>
  );
}

export default App;
