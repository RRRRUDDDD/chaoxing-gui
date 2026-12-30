import { Suspense, lazy, useEffect, useMemo, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import {
  Navigate,
  createHashRouter,
  createMemoryRouter,
  useLocation,
  useRoutes,
  type RouteObject,
} from 'react-router-dom';
import { Skeleton, SkeletonCard } from '../components/ui/Skeleton';
import { AppShell } from '../shell/AppShell';
import { readPreviewMode, useSessionStore } from '../stores/useSessionStore';

const LoginPage = lazy(() => import('@/features/auth/LoginPage'));
const CoursesPage = lazy(() => import('@/features/courses/CoursesPage'));
const TaskMonitorPage = lazy(() => import('@/features/monitor/TaskMonitorPage'));
const CompanionWorkspacePage = lazy(() => import('@/features/companion/CompanionWorkspacePage'));
const SettingsPage = lazy(() => import('@/features/settings/SettingsPage'));

export const APP_ROUTES = Object.freeze({
  ROOT: '/',
  LOGIN: '/login',
  COURSES: '/courses',
  MONITOR: '/monitor',
  MONITOR_TASK: '/monitor/:taskId',
  COMPANION: '/companion',
  COMPANION_TAB: '/companion/:tab',
  COMPANION_QUERY: '/companion/query',
  COMPANION_BANK: '/companion/bank',
  COMPANION_PRACTICE: '/companion/practice',
  COMPANION_GRAPH: '/companion/graph',
  COMPANION_CHAT: '/companion/chat',
  AI_HUB: '/ai/hub',
  BANK: '/bank',
  PRACTICE: '/practice',
  GRAPH: '/graph',
  TUTOR: '/tutor',
  SETTINGS: '/settings',
  SETTINGS_TAB: '/settings/:tab',
  SETTINGS_MODELS: '/settings/models',
  SETTINGS_ENGINE: '/settings/engine',
  SETTINGS_PREFERENCES: '/settings/preferences',
  SETTINGS_DESKTOP: '/settings/desktop',
} as const);

export const COMPANION_TABS = Object.freeze(['query', 'bank', 'practice', 'graph', 'chat'] as const);
export const SETTINGS_TABS = Object.freeze(['models', 'engine', 'preferences', 'desktop'] as const);

export type CompanionTab = (typeof COMPANION_TABS)[number];
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export interface LoginUserPayload {
  username: string;
  display_name?: string;
  password?: string;
  use_cookies?: boolean;
}

export type LoginSuccessHandler = (
  nextUser: LoginUserPayload,
  persistenceError?: string,
) => void | Promise<void>;

export interface AppRouteElements {
  login?: ReactElement;
  shell?: ReactElement;
  courses?: ReactElement;
  monitor?: ReactElement;
  monitorTask?: ReactElement;
  companion?: ReactElement;
  companionIndex?: ReactElement;
  aiHub?: ReactElement;
  bank?: ReactElement;
  practice?: ReactElement;
  graph?: ReactElement;
  tutor?: ReactElement;
  settings?: ReactElement;
  settingsIndex?: ReactElement;
  settingsTab?: ReactElement;
}

export type AppShellRouteProps = Partial<ComponentProps<typeof AppShell>>;

export interface CreateAppRoutesOptions {
  search?: string;
  requireAuth?: boolean;
  shellProps?: AppShellRouteProps;
  onLoginSuccess?: LoginSuccessHandler;
}

export interface CreateAppRouterOptions extends CreateAppRoutesOptions {
  previewInit?: boolean;
  routerOptions?: Parameters<typeof createHashRouter>[1];
}

export interface CreateMemoryAppRouterOptions extends CreateAppRoutesOptions {
  initialEntries?: string[];
  previewInit?: boolean;
}

export interface AppRoutesProps extends CreateAppRoutesOptions {
  elements?: AppRouteElements;
}

/**
 * Resolves `?preview=courses|progress` from `window.location.search` (compatible with HashRouter).
 */
export function resolvePreviewInitialRoute(search?: string): string | null {
  const mode = readPreviewMode(search);
  if (mode === 'courses') return APP_ROUTES.COURSES;
  if (mode === 'progress') return APP_ROUTES.MONITOR;
  return null;
}

/**
 * Synchronously initializes preview session state when `?preview=courses|progress` is present.
 */
export function initPreviewGuard(search?: string): string | null {
  const targetRoute = resolvePreviewInitialRoute(search);
  if (!targetRoute) return null;
  const store = useSessionStore.getState();
  if (!store.isAuthenticated || !store.previewMode) {
    store.initFromPreview(search);
  }
  return targetRoute;
}

interface RouteSkeletonFallbackProps {
  label?: string;
  fullPage?: boolean;
}

function RouteSkeletonFallback({ label = '页面加载中', fullPage = false }: RouteSkeletonFallbackProps) {
  if (fullPage) {
    return (
      <main
        role="status"
        aria-label={label}
        className="flex min-h-dvh items-center justify-center bg-surface-container p-6"
      >
        <div className="w-full max-w-[420px] rounded-[28px] bg-app-canvas p-8 shadow-md-1">
          <div className="mb-6 flex flex-col items-center gap-3">
            <Skeleton rounded="lg" className="h-14 w-14" />
            <Skeleton rounded="sm" className="h-5 w-48" />
            <Skeleton rounded="sm" className="h-3.5 w-36" />
          </div>
          <div className="space-y-4">
            <Skeleton rounded="md" className="h-12 w-full" />
            <Skeleton rounded="md" className="h-12 w-full" />
            <Skeleton rounded="full" className="h-12 w-full" />
          </div>
        </div>
      </main>
    );
  }

  return (
    <section
      role="status"
      aria-label={label}
      className="flex h-full min-h-[280px] flex-col gap-4 p-5 sm:p-6"
    >
      <div className="flex items-center justify-between gap-3">
        <Skeleton rounded="sm" className="h-6 w-44" />
        <Skeleton rounded="full" className="h-9 w-28" />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </section>
  );
}

function withRouteSuspense(element: ReactNode, label: string, fullPage = false): ReactElement {
  return (
    <Suspense fallback={<RouteSkeletonFallback label={label} fullPage={fullPage} />}>
      {element}
    </Suspense>
  );
}

function RootRedirect({ search }: { search?: string }) {
  const isAuthenticated = useSessionStore((s) => s.isAuthenticated);
  const previewMode = useSessionStore((s) => s.previewMode);
  const initFromPreview = useSessionStore((s) => s.initFromPreview);

  const previewTarget = resolvePreviewInitialRoute(search);

  useEffect(() => {
    if (previewTarget && (!isAuthenticated || !previewMode)) {
      initFromPreview(search);
    }
  }, [previewTarget, isAuthenticated, previewMode, initFromPreview, search]);

  if (previewTarget) {
    return <Navigate to={previewTarget} replace />;
  }

  return <Navigate to={isAuthenticated ? APP_ROUTES.COURSES : APP_ROUTES.LOGIN} replace />;
}

function LoginRouteGuard({ children, search }: { children: ReactNode; search?: string }) {
  const isAuthenticated = useSessionStore((s) => s.isAuthenticated);
  const previewMode = useSessionStore((s) => s.previewMode);
  const initFromPreview = useSessionStore((s) => s.initFromPreview);
  const previewTarget = resolvePreviewInitialRoute(search);

  useEffect(() => {
    if (previewTarget && (!isAuthenticated || !previewMode)) {
      initFromPreview(search);
    }
  }, [previewTarget, isAuthenticated, previewMode, initFromPreview, search]);

  if (previewTarget) {
    return <Navigate to={previewTarget} replace />;
  }

  return <>{children}</>;
}

function ProtectedShellGuard({
  children,
  search,
  requireAuth = false,
}: {
  children: ReactNode;
  search?: string;
  requireAuth?: boolean;
}) {
  const isAuthenticated = useSessionStore((s) => s.isAuthenticated);
  const previewMode = useSessionStore((s) => s.previewMode);
  const initFromPreview = useSessionStore((s) => s.initFromPreview);
  const previewTarget = resolvePreviewInitialRoute(search);

  useEffect(() => {
    if (previewTarget && (!isAuthenticated || !previewMode)) {
      initFromPreview(search);
    }
  }, [previewTarget, isAuthenticated, previewMode, initFromPreview, search]);

  if (requireAuth && !isAuthenticated && !previewTarget) {
    return <Navigate to={APP_ROUTES.LOGIN} replace />;
  }

  return <>{children}</>;
}

function LegacyCompanionRedirect({ to }: { to: string }) {
  const location = useLocation();
  return (
    <Navigate
      to={{ pathname: to, search: location.search }}
      state={location.state}
      replace
    />
  );
}

/**
 * Builds the canonical MD3 × NotebookLM route tree with core learning routes,
 * unified Companion Workspace (`/companion/:tab`), legacy lossless redirects,
 * and Settings sub-routes mounted via `React.lazy` + calm MD3 `Skeleton` fallbacks.
 */
export function createAppRoutes(
  elements: AppRouteElements = {},
  options: CreateAppRoutesOptions = {},
): RouteObject[] {
  const {
    search,
    requireAuth = false,
    shellProps = {},
    onLoginSuccess,
  } = options;

  const loginElement = elements.login ?? withRouteSuspense(
    <LoginPage onLoginSuccess={onLoginSuccess} />,
    '正在加载登录页',
    true,
  );
  const shellElement = elements.shell ?? <AppShell {...shellProps} />;
  const coursesElement = elements.courses ?? withRouteSuspense(<CoursesPage />, '正在加载课程与任务');
  const monitorElement = elements.monitor ?? withRouteSuspense(<TaskMonitorPage />, '正在加载任务进度');
  const monitorTaskElement = elements.monitorTask ?? monitorElement;
  const companionElement = elements.companion ?? withRouteSuspense(<CompanionWorkspacePage />, '正在加载伴学工具');
  const companionIndexElement = elements.companionIndex
    ?? (elements.companion ? companionElement : <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_QUERY} />);
  const aiHubElement = elements.aiHub ?? <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_QUERY} />;
  const bankElement = elements.bank ?? <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_BANK} />;
  const practiceElement = elements.practice ?? <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_PRACTICE} />;
  const graphElement = elements.graph ?? <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_GRAPH} />;
  const tutorElement = elements.tutor ?? <LegacyCompanionRedirect to={APP_ROUTES.COMPANION_CHAT} />;
  const settingsElement = elements.settings ?? withRouteSuspense(<SettingsPage />, '正在加载设置中心');
  const settingsIndexElement = elements.settingsIndex ?? settingsElement;
  const settingsTabElement = elements.settingsTab ?? settingsElement;

  return [
    {
      path: APP_ROUTES.ROOT,
      element: <RootRedirect search={search} />,
    },
    {
      path: APP_ROUTES.LOGIN,
      element: (
        <LoginRouteGuard search={search}>
          {loginElement}
        </LoginRouteGuard>
      ),
    },
    {
      element: (
        <ProtectedShellGuard search={search} requireAuth={requireAuth}>
          {shellElement}
        </ProtectedShellGuard>
      ),
      children: [
        {
          path: APP_ROUTES.COURSES,
          element: coursesElement,
        },
        {
          path: APP_ROUTES.MONITOR,
          element: monitorElement,
        },
        {
          path: APP_ROUTES.MONITOR_TASK,
          element: monitorTaskElement,
        },
        {
          path: APP_ROUTES.COMPANION,
          element: companionIndexElement,
        },
        {
          path: APP_ROUTES.COMPANION_TAB,
          element: companionElement,
        },
        {
          path: APP_ROUTES.AI_HUB,
          element: aiHubElement,
        },
        {
          path: APP_ROUTES.BANK,
          element: bankElement,
        },
        {
          path: APP_ROUTES.PRACTICE,
          element: practiceElement,
        },
        {
          path: APP_ROUTES.GRAPH,
          element: graphElement,
        },
        {
          path: APP_ROUTES.TUTOR,
          element: tutorElement,
        },
        {
          path: APP_ROUTES.SETTINGS,
          element: settingsIndexElement,
        },
        {
          path: APP_ROUTES.SETTINGS_TAB,
          element: settingsTabElement,
        },
      ],
    },
    {
      path: '*',
      element: <RootRedirect search={search} />,
    },
  ];
}

/**
 * Creates the production `HashRouter` (compatible with Tauri `ipc:` / Flask static serving)
 * and runs the `?preview=courses|progress` initialization guard.
 */
export function createAppRouter(
  elements: AppRouteElements = {},
  options: CreateAppRouterOptions = {},
) {
  const { previewInit = true, search, routerOptions, ...routeOptions } = options;
  if (previewInit) {
    initPreviewGuard(search);
  }
  return createHashRouter(createAppRoutes(elements, { ...routeOptions, search }), routerOptions);
}

/**
 * Convenience `MemoryRouter` factory for Vitest integration tests.
 */
export function createMemoryAppRouter(
  elements: AppRouteElements = {},
  options: CreateMemoryAppRouterOptions = {},
) {
  const { initialEntries, search, previewInit = false, ...routeOptions } = options;
  const previewRoute = previewInit ? initPreviewGuard(search) : null;
  const entries = initialEntries ?? [previewRoute || APP_ROUTES.COURSES];
  return createMemoryRouter(createAppRoutes(elements, { ...routeOptions, search }), {
    initialEntries: entries,
  });
}

/**
 * Declarative route renderer for `<HashRouter>` / `<MemoryRouter>`.
 * Avoids Data Router `Request`/`AbortSignal` cross-realm issues while preserving
 * identical MD3 lazy routes, auth guards, and `?preview=courses|progress` support.
 */
export function AppRoutes({
  elements,
  search,
  requireAuth = true,
  shellProps,
  onLoginSuccess,
}: AppRoutesProps) {
  const routes = useMemo(
    () => createAppRoutes(elements, { search, requireAuth, shellProps, onLoginSuccess }),
    [elements, search, requireAuth, shellProps, onLoginSuccess],
  );
  return useRoutes(routes);
}

export default createAppRouter;
