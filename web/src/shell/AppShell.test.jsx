import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

const closeBridgeMock = vi.hoisted(() => ({
  handler: null,
  onCloseRequested: vi.fn(),
  closePromptShown: vi.fn(),
  closeChoice: vi.fn(),
}));

vi.mock('../lib/desktopBridge', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    desktopBridge: {
      ...actual.desktopBridge,
      onCloseRequested: (...args) => closeBridgeMock.onCloseRequested(...args),
      closePromptShown: (...args) => closeBridgeMock.closePromptShown(...args),
      closeChoice: (...args) => closeBridgeMock.closeChoice(...args),
    },
  };
});

import { AppShell } from './AppShell';
import { AppProviders } from '../app/providers';
import { APP_ROUTES, initPreviewGuard, resolvePreviewInitialRoute } from '../app/router';
import { CloseChoiceDialog } from '../components/CloseChoiceDialog';
import { useTaskStore } from '../stores/useTaskStore';
import { useUiStore } from '../stores/useUiStore';
import { useSessionStore } from '../stores/useSessionStore';

function mockViewportWidth(width) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query) => {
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

function renderShell(route = '/courses', shellProps = {}) {
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route element={<AppShell {...shellProps} />}>
            <Route path="/courses" element={<><LocationProbe /><div>课程列表内容</div></>} />
            <Route path="/monitor" element={<><LocationProbe /><div>监控内容</div></>} />
            <Route path="/monitor/:taskId" element={<><LocationProbe /><div>任务详情</div></>} />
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

  it('renders Compact (<600px) 5-Tab BottomNav and keeps list pages naturally scrollable while locking /tutor', () => {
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
    for (const label of ['课程', '进度', '知识', 'AI', '设置']) {
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
    }
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.queryByTestId('nav-rail')).toBeNull();

    // Navigate to /tutor -> full-screen chat locks height for virtual keyboard
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    expect(screen.getByTestId('current-path').textContent).toBe('/tutor');
    expect(screen.getByTestId('app-shell').getAttribute('data-height-locked')).toBe('true');
  });

  it('renders Expanded (840~1279px) 80px MD3 Navigation Rail for Tauri 900x600 / 1200x800 windows', () => {
    mockViewportWidth(1024);
    renderShell('/courses');

    const shell = screen.getByTestId('app-shell');
    expect(shell.getAttribute('data-size-class')).toBe('expanded');
    expect(shell.getAttribute('data-height-locked')).toBe('true');
    expect(screen.getByTestId('nav-rail')).toBeTruthy();
    expect(screen.queryByTestId('nav-drawer')).toBeNull();
    expect(screen.queryByTestId('mobile-bottom-nav')).toBeNull();
  });

  it('renders Large (>=1280px) 256px Drawer, folds with Ctrl+B, and auto-collapses to Rail on 1280~1439px when Copilot is docked', () => {
    mockViewportWidth(1440);
    renderShell('/courses', {
      copilotSlot: <div data-testid="copilot-content">AI 伴学面板</div>,
    });

    expect(screen.getByTestId('app-shell').getAttribute('data-size-class')).toBe('large');
    const drawer = screen.getByTestId('nav-drawer');
    expect(drawer).toBeTruthy();
    expect(drawer.textContent).toContain('学习与任务');
    expect(drawer.textContent).toContain('AI 伴学与知识');
    expect(drawer.textContent).toContain('系统');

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

  it('opens CommandPalette via Ctrl+K and navigates to canonical routes & settings sub-routes', async () => {
    mockViewportWidth(1440);
    renderShell('/courses');

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(palette.className).toContain('z-[65]');

    const input = screen.getByPlaceholderText('搜索页面、设置或快捷操作…');
    fireEvent.change(input, { target: { value: '引擎与题库' } });

    const option = await screen.findByText(/设置 · 引擎与题库/);
    fireEvent.click(option);

    await waitFor(() => {
      expect(screen.getByTestId('current-path').textContent).toBe(APP_ROUTES.SETTINGS_ENGINE);
      expect(screen.queryByTestId('command-palette')).toBeNull();
    });
  });

  it('hides FloatingTaskPill on mobile /courses while task is running, and shows it on mobile /bank', () => {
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

    // On mobile /bank while running -> FloatingTaskPill displays cleanly above BottomNav
    cleanup();
    renderShell('/bank');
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
    closeBridgeMock.onCloseRequested.mockReset().mockImplementation(async (handler) => {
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
      await closeBridgeMock.handler(42);
    });

    const warning = await screen.findByTestId('close-choice-running-warning');
    expect(warning.textContent).toContain('当前有学习任务正在进行，直接退出将中断任务进度');

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('rounded-[28px]');
    expect(dialog.parentElement.className).toContain('z-[70]');

    const trayBtn = screen.getByRole('button', { name: '最小化到托盘' });
    expect(trayBtn.className).toContain('bg-primary');
  });
});
