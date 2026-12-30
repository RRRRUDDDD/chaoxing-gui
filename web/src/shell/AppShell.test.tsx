import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { toast } from 'sonner';

const closeBridgeMock = vi.hoisted(() => ({
  handler: null as ((id: number) => Promise<void> | void) | null,
  onCloseRequested: vi.fn(),
  closePromptShown: vi.fn(),
  closeChoice: vi.fn(),
}));

vi.mock('../lib/desktopBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/desktopBridge')>();
  return {
    ...actual,
    desktopBridge: {
      ...actual.desktopBridge,
      onCloseRequested: (...args: unknown[]) => closeBridgeMock.onCloseRequested(...args),
      closePromptShown: (...args: unknown[]) => closeBridgeMock.closePromptShown(...args),
      closeChoice: (...args: unknown[]) => closeBridgeMock.closeChoice(...args),
    },
  };
});

import { AppShell, type AppShellProps } from './AppShell';
import { AppProviders } from '../app/providers';
import { APP_ROUTES, initPreviewGuard, resolvePreviewInitialRoute } from '../app/router';
import { CloseChoiceDialog } from '../components/CloseChoiceDialog';
import { useTaskStore } from '../stores/useTaskStore';
import { useUiStore } from '../stores/useUiStore';
import { useSessionStore } from '../stores/useSessionStore';

function mockViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      let matches = false;
      const maxMatch = query.match(/max-width:\s*(\d+)px/);
      const minMatch = query.match(/min-width:\s*(\d+)px/);
      if (minMatch && maxMatch) {
        matches = width >= Number(minMatch[1]) && width <= Number(maxMatch[1]);
      } else if (maxMatch) {
        matches = width <= Number(maxMatch[1]);
      } else if (minMatch) {
        matches = width >= Number(minMatch[1]);
      }
      return {
        matches,
        media: String(query),
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderShell(route = '/courses', shellProps: AppShellProps = {}) {
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Routes>
          <Route element={<AppShell {...shellProps} />}>
            <Route path="/courses" element={<><LocationProbe /><div>课程列表内容</div></>} />
            <Route path="/monitor" element={<><LocationProbe /><div>监控内容</div></>} />
            <Route path="/monitor/:taskId" element={<><LocationProbe /><div>任务详情</div></>} />
            <Route path="/companion" element={<><LocationProbe /><div>伴学工具</div></>} />
            <Route path="/companion/:tab" element={<><LocationProbe /><div>伴学子视图</div></>} />
            <Route path="/ai/hub" element={<><LocationProbe /><div>在线查题</div></>} />
            <Route path="/bank" element={<><LocationProbe /><div>题库管理</div></>} />
            <Route path="/practice" element={<><LocationProbe /><div>刷题练习</div></>} />
            <Route path="/graph" element={<><LocationProbe /><div>知识图谱</div></>} />
            <Route path="/tutor" element={<><LocationProbe /><div>AI 对话</div></>} />
            <Route path="/settings" element={<><LocationProbe /><div>设置首页</div></>} />
            <Route path="/settings/:tab" element={<><LocationProbe /><div>设置子页</div></>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </AppProviders>,
  );
}

describe('AppShell MD3 adaptive breakpoints, CommandPalette & mobile anti-stacking', () => {
  beforeEach(() => {
    useTaskStore.getState().resetForLogout();
    useUiStore.getState().resetForLogout();
    useUiStore.setState({ sidebarCollapsed: false, copilotDocked: false });
    useSessionStore.getState().clearSession();
  });

  afterEach(() => {
    useTaskStore.getState().resetForLogout();
    useUiStore.getState().resetForLogout();
    useSessionStore.getState().clearSession();
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders Compact (<600px) 4-Tab BottomNav, keeps list pages naturally scrollable, and locks /companion/chat & /companion/graph', () => {
    mockViewportWidth(390);
    renderShell('/courses');

    const shell = screen.getByTestId('app-shell');
    expect(shell.getAttribute('data-size-class')).toBe('compact');
    expect(shell.getAttribute('data-height-locked')).toBe('false');
    const shellTokens = shell.className.split(/\s+/);
    expect(shellTokens).toContain('min-h-dvh');
    expect(shellTokens).not.toContain('h-dvh');
    expect(shellTokens).not.toContain('overflow-hidden');

    const bottomNav = screen.getByTestId('mobile-bottom-nav');
    expect(bottomNav).toBeTruthy();
    for (const label of ['课程', '进度', '伴学', '设置']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: '知识' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'AI' })).toBeNull();
    expect(screen.queryByTestId('compact-secondary-nav')).toBeNull();
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.queryByTestId('nav-rail')).toBeNull();

    // Navigate to 伴学 -> lands on /companion/query (naturally scrollable)
    fireEvent.click(screen.getByRole('button', { name: '伴学' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/companion/query');
    expect(screen.getByTestId('app-shell').getAttribute('data-height-locked')).toBe('false');
    expect(screen.queryByTestId('compact-secondary-nav')).toBeNull();

    // /companion/chat locks height for virtual keyboard
    cleanup();
    renderShell('/companion/chat');
    expect(screen.getByTestId('app-shell').getAttribute('data-height-locked')).toBe('true');

    // Switching away and back to 伴学 remembers the last /companion/* sub-route
    fireEvent.click(screen.getByRole('button', { name: '课程' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/courses');
    fireEvent.click(screen.getByRole('button', { name: '伴学' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/companion/chat');

    // /companion/graph also locks viewport height on compact mobile
    cleanup();
    renderShell('/companion/graph');
    expect(screen.getByTestId('app-shell').getAttribute('data-height-locked')).toBe('true');
  });

  it('renders Expanded (840~1279px) 80px MD3 Navigation Rail with 4 items and group separator', () => {
    mockViewportWidth(1024);
    renderShell('/courses');

    const shell = screen.getByTestId('app-shell');
    expect(shell.getAttribute('data-size-class')).toBe('expanded');
    expect(shell.getAttribute('data-height-locked')).toBe('true');
    const rail = screen.getByTestId('nav-rail');
    expect(rail).toBeTruthy();
    expect(rail.querySelector('[role="separator"]')).toBeTruthy();
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.queryByTestId('mobile-bottom-nav')).toBeNull();
  });

  it('renders Large (>=1280px) 256px Drawer (2 groups, 4 items), folds with Ctrl+B, and auto-collapses on 1280~1439px with docked Copilot', () => {
    mockViewportWidth(1440);
    renderShell('/courses', {
      badges: { bankPending: 3, graphDue: 2 },
      copilotSlot: <div data-testid="copilot-content">AI 伴学面板</div>,
    });

    expect(screen.getByTestId('app-shell').getAttribute('data-size-class')).toBe('large');
    const drawer = screen.getByTestId('nav-drawer');
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain('刷课与任务');
    expect(drawer.textContent).toContain('辅助与设置');
    expect(drawer.textContent).toContain('伴学工具');
    expect(drawer.textContent).toContain('5');
    expect(drawer.textContent).not.toContain('AI 伴学与知识');

    // Ctrl+B folds 256px drawer into 80px Rail
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.getByTestId('nav-rail')).toBeTruthy();

    // Ctrl+B expands again
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(screen.getByTestId('nav-drawer')).toBeTruthy();

    // On 1366px (1280~1439px) with docked Copilot open, drawer auto-collapses to 80px Rail
    cleanup();
    mockViewportWidth(1366);
    act(() => {
      useUiStore.getState().openCopilot({ docked: true });
    });
    renderShell('/courses', {
      copilotSlot: <div data-testid="copilot-content">AI 伴学分屏</div>,
    });
    expect(screen.getByTestId('copilot-docked-slot')).toBeTruthy();
    expect(screen.getByTestId('nav-rail')).toBeTruthy();
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
  });

  it('suppresses docked/overlay Copilot and Ctrl+J on /companion/chat to avoid duplicate chat panels', () => {
    mockViewportWidth(1440);
    act(() => {
      useUiStore.getState().openCopilot({ docked: true });
    });
    renderShell('/companion/chat', {
      copilotSlot: <div data-testid="copilot-content">重复抽屉</div>,
    });

    expect(screen.queryByTestId('copilot-docked-slot')).toBeNull();
    expect(screen.queryByTestId('copilot-overlay-slot')).toBeNull();

    const aiBtn = screen.getByRole('button', { name: '当前已在完整对话视图' });
    expect(aiBtn.getAttribute('data-copilot-suppressed')).toBe('true');

    // Clicking TopUtilityBar button or pressing Ctrl+J does not toggle or mount duplicate drawer
    act(() => {
      useUiStore.getState().closeCopilot();
    });
    fireEvent.click(aiBtn);
    expect(useUiStore.getState().copilotOpen).toBe(false);
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(useUiStore.getState().copilotOpen).toBe(false);
  });

  it('opens CommandPalette via Ctrl+K and navigates to companion sub-routes & settings sub-routes', async () => {
    mockViewportWidth(1440);
    renderShell('/courses');

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(palette.className).toContain('z-[65]');

    const input = screen.getByPlaceholderText('搜索页面、设置或快捷操作…');
    fireEvent.change(input, { target: { value: '知识图谱' } });
    fireEvent.click(await screen.findByText(/伴学 · 知识图谱/));

    await waitFor(() => {
      expect(screen.getByTestId('current-path').textContent).toBe(APP_ROUTES.COMPANION_GRAPH);
      expect(screen.queryByTestId('command-palette')).toBeNull();
    });

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await screen.findByTestId('command-palette');
    fireEvent.change(screen.getByPlaceholderText('搜索页面、设置或快捷操作…'), {
      target: { value: '引擎与题库' },
    });
    fireEvent.click(await screen.findByText(/设置 · 引擎与题库/));

    await waitFor(() => {
      expect(screen.getByTestId('current-path').textContent).toBe(APP_ROUTES.SETTINGS_ENGINE);
      expect(screen.queryByTestId('command-palette')).toBeNull();
    });
  });

  it('hides FloatingTaskPill on mobile /courses while task is running, and shows it on mobile /companion/bank', () => {
    mockViewportWidth(390);
    act(() => {
      useTaskStore.setState({
        taskId: 'task-run-9',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        taskData: {
          status: 'running',
          current_course: '大学英语 IV',
          progress: 48,
        },
      });
    });

    // On mobile /courses while running -> FloatingTaskPill must hide for single-slot fusion bar
    renderShell('/courses');
    expect(screen.queryByTestId('floating-task-pill')).toBeNull();

    // On mobile /companion/bank while running -> FloatingTaskPill displays cleanly above BottomNav
    cleanup();
    renderShell('/companion/bank');
    const pill = screen.getByTestId('floating-task-pill');
    expect(pill).toBeTruthy();
    expect(pill.textContent).toContain('大学英语 IV');
    expect(pill.textContent).toContain('48%');
  });

  it('initializes preview mode from window.location.search (?preview=courses|progress)', () => {
    expect(resolvePreviewInitialRoute('?preview=courses')).toBe('/courses');
    expect(resolvePreviewInitialRoute('?preview=progress')).toBe('/monitor');
    expect(resolvePreviewInitialRoute('?foo=bar')).toBeNull();

    const target = initPreviewGuard('?preview=progress');
    expect(target).toBe('/monitor');
    expect(useSessionStore.getState().isAuthenticated).toBe(true);
    expect(useSessionStore.getState().previewMode).toBe('progress');
  });

  it('renders task-aware MD3 CloseChoiceDialog (z-[70]) prioritizing tray when a task is running', async () => {
    closeBridgeMock.handler = null;
    closeBridgeMock.onCloseRequested.mockReset().mockImplementation(async (handler: (id: number) => Promise<void> | void) => {
      closeBridgeMock.handler = handler;
      return () => {};
    });
    closeBridgeMock.closePromptShown.mockReset().mockResolvedValue(true);
    closeBridgeMock.closeChoice.mockReset().mockResolvedValue(undefined);

    act(() => {
      useTaskStore.setState({
        taskId: 'task-active-7',
        status: 'running',
        isRunning: true,
        isTerminal: false,
      });
    });

    render(<CloseChoiceDialog />);
    await waitFor(() => expect(closeBridgeMock.handler).toBeTypeOf('function'));
    await act(async () => {
      await closeBridgeMock.handler!(42);
    });

    const warning = await screen.findByTestId('close-choice-running-warning');
    expect(warning.textContent).toContain('当前有学习任务正在进行，直接退出将中断任务进度');

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('rounded-[28px]');
    expect(dialog.parentElement!.className).toContain('z-[70]');

    const trayBtn = screen.getByRole('button', { name: '最小化到托盘' });
    expect(trayBtn.className).toContain('bg-primary');
  });

  it('renders aggregated companion badge count on MobileBottomNav without rendering CompactSecondaryNav', () => {
    mockViewportWidth(390);
    renderShell('/companion/bank', {
      badges: { bankPending: 4, graphDue: 3 },
    });

    expect(screen.queryByTestId('compact-secondary-nav')).toBeNull();
    const bottomNav = screen.getByTestId('mobile-bottom-nav');
    expect(bottomNav.textContent).toContain('7');
    expect(screen.getByRole('button', { name: /伴学/ }).getAttribute('aria-current')).toBe('page');
  });

  it('isolates route render errors inside AppShell ErrorBoundary without destroying TaskInterruptHost and resets on navigation', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockViewportWidth(1440);

    function CrashPage(): never {
      throw new Error('路由页面渲染崩溃');
    }

    act(() => {
      useTaskStore.setState({
        scheduledShutdown: true,
        taskData: {
          shutdown: { state: 'scheduled', delay_seconds: 60 },
        },
      });
    });

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/crash']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/crash" element={<CrashPage />} />
              <Route path="/courses" element={<><LocationProbe /><div>正常课程页</div></>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const routeAlert = screen.getByTestId('route-error-boundary');
    expect(routeAlert.textContent).toContain('路由页面渲染崩溃');
    // Global TaskInterruptHost remains mounted outside <main>'s ErrorBoundary
    expect(screen.getByTestId('global-shutdown-banner')).toBeTruthy();

    // Navigating to a healthy route resets the route ErrorBoundary automatically
    fireEvent.click(screen.getByRole('button', { name: '课程与任务' }));
    expect(screen.queryByTestId('route-error-boundary')).toBeNull();
    expect(screen.getByText('正常课程页')).toBeTruthy();
  });

  it('catches stopTask rejection in CommandPalette and surfaces toast.error', async () => {
    mockViewportWidth(1440);
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const stopTaskSpy = vi.fn().mockRejectedValue(new Error('后端停止失败'));

    act(() => {
      useTaskStore.setState({
        taskId: 'task-err-1',
        status: 'running',
        isRunning: true,
        isTerminal: false,
        stopTask: stopTaskSpy,
      });
    });

    renderShell('/courses');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    await screen.findByTestId('command-palette');

    fireEvent.click(await screen.findByText('停止当前任务'));

    await waitFor(() => {
      expect(stopTaskSpy).toHaveBeenCalledOnce();
      expect(toastErrorSpy).toHaveBeenCalledWith('后端停止失败');
    });
  });

  it('restores visible focus-visible ring classes on NavigationRail and MobileBottomNav pills', () => {
    mockViewportWidth(1024);
    const railView = renderShell('/courses');
    const railPill = screen.getByTestId('nav-rail').querySelector('[data-active="true"]');
    expect(railPill!.className).toContain('group-focus-visible:outline-2');
    expect(railPill!.className).toContain('group-focus-visible:outline-primary');
    railView.unmount();

    mockViewportWidth(390);
    renderShell('/courses');
    const bottomPill = screen.getByTestId('mobile-bottom-nav').querySelector('[data-active="true"]');
    expect(bottomPill!.className).toContain('group-focus-visible:outline-2');
    expect(bottomPill!.className).toContain('group-focus-visible:outline-primary');
  });
});
