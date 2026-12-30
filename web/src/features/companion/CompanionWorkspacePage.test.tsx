import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, type MemoryRouterProps } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { createAppQueryClient } from '../../app/queryClient';
import { APP_ROUTES, AppRoutes } from '../../app/router';
import { AppProviders } from '../../app/providers';
import {
  CompanionWorkspacePage,
  type CompanionSubPageProps,
  type CompanionTabComponent,
  type CompanionTabId,
} from './CompanionWorkspacePage';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    getConfig: vi.fn(),
    getStats: vi.fn(),
    listSubjects: vi.fn(),
  },
}));

function makeStubSubPage(name: string): CompanionTabComponent {
  return function StubSubPage({ embedded, workspaceStats, onSwitchTab }: CompanionSubPageProps) {
    const location = useLocation();
    return (
      <div data-testid={`stub-${name}`}>
        <span data-testid="stub-embedded">{String(Boolean(embedded))}</span>
        <span data-testid="stub-path">{location.pathname}</span>
        <span data-testid="stub-search">{location.search}</span>
        <span data-testid="stub-state">{JSON.stringify(location.state ?? null)}</span>
        <span data-testid="stub-stats">{JSON.stringify(workspaceStats)}</span>
        <button
          type="button"
          onClick={() => onSwitchTab?.('practice', { folderId: 7, mode: 'wrong' })}
        >
          触发切换刷题
        </button>
      </div>
    );
  };
}

const STUB_COMPONENTS: Record<CompanionTabId, CompanionTabComponent> = {
  query: makeStubSubPage('query'),
  bank: makeStubSubPage('bank'),
  practice: makeStubSubPage('practice'),
  graph: makeStubSubPage('graph'),
  chat: makeStubSubPage('chat'),
};

type RouterInitialEntry = NonNullable<MemoryRouterProps['initialEntries']>[number];

function renderWorkspace(initialEntry: RouterInitialEntry = '/companion/query') {
  const queryClient = createAppQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Routes>
          <Route path="/companion" element={<CompanionWorkspacePage tabComponents={STUB_COMPONENTS} />} />
          <Route path="/companion/:tab" element={<CompanionWorkspacePage tabComponents={STUB_COMPONENTS} />} />
          <Route path="/settings/:tab" element={<div data-testid="settings-page">设置页</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('CompanionWorkspacePage & legacy route redirects', () => {
  beforeEach(() => {
    vi.mocked(aiApi.getConfig).mockReset().mockResolvedValue({
      config: {
        platforms: [
          { id: 'openai', name: 'OpenAI', enabled: true, apiKey: 'sk-live-1' },
          { id: 'deepseek', name: 'DeepSeek', enabled: true, apiKey: 'sk-live-2' },
        ],
      },
    });
    vi.mocked(aiApi.getStats).mockReset().mockResolvedValue({
      totalQuestions: 58,
      aiQuestions: 21,
      todayRequests: 9,
      pendingCorrections: 4,
      knowledgeNodeCount: 24,
      subjectCount: 3,
    });
    vi.mocked(aiApi.listSubjects).mockReset().mockResolvedValue({
      items: [
        { id: 1, name: '高等数学', dueCount: 3 },
        { id: 2, name: '计算机网络', dueNodes: 2 },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders 5 learning-loop tabs, passes embedded/workspaceStats/onSwitchTab, and switches routes cleanly', async () => {
    renderWorkspace('/companion/query');

    expect(screen.getByTestId('companion-workspace-bar')).toBeTruthy();
    expect(screen.getByTestId('stub-query')).toBeTruthy();
    expect(screen.getByTestId('stub-embedded').textContent).toBe('true');
    expect(screen.getByTestId('companion-workspace').getAttribute('data-full-height')).toBe('false');

    await waitFor(() => {
      const parsed = JSON.parse(screen.getByTestId('stub-stats').textContent || '{}');
      expect(parsed).toEqual({
        totalQuestions: 58,
        aiQuestions: 21,
        todayRequests: 9,
        pendingCorrections: 4,
        knowledgeNodeCount: 24,
        subjectCount: 3,
        dueNodeCount: 5,
        configuredPlatformCount: 2,
      });
    });

    // Status pills display aggregated counts and engine readiness
    const statusPills = screen.getByTestId('companion-status-pills');
    expect(statusPills.textContent).toContain('AI 就绪');
    expect(statusPills.textContent).toContain('2 平台');
    expect(statusPills.textContent).toContain('4');
    expect(statusPills.textContent).toContain('5');

    // Switch via tab bar to graph -> full-height mode turns on
    fireEvent.click(screen.getByRole('tab', { name: /图谱/ }));
    expect(screen.getByTestId('stub-graph')).toBeTruthy();
    expect(screen.getByTestId('stub-path').textContent).toBe('/companion/graph');
    expect(screen.getByTestId('companion-workspace').getAttribute('data-full-height')).toBe('true');

    // Switch via tab bar to chat -> full-height mode stays on
    fireEvent.click(screen.getByRole('tab', { name: /对话/ }));
    expect(screen.getByTestId('stub-chat')).toBeTruthy();
    expect(screen.getByTestId('companion-workspace').getAttribute('data-full-height')).toBe('true');

    // Sub-page invoking onSwitchTab passes state across tabs
    fireEvent.click(screen.getByRole('button', { name: '触发切换刷题' }));
    expect(screen.getByTestId('stub-practice')).toBeTruthy();
    expect(screen.getByTestId('stub-path').textContent).toBe('/companion/practice');
    expect(JSON.parse(screen.getByTestId('stub-state').textContent || 'null')).toEqual({
      folderId: 7,
      mode: 'wrong',
    });
    expect(screen.getByTestId('companion-workspace').getAttribute('data-full-height')).toBe('false');
  });

  it('navigates with openTriage / focusDue / settings when clicking top status pills', async () => {
    renderWorkspace('/companion/query');

    const pendingBtn = await screen.findByRole('button', { name: /待核对\s*4/ });
    fireEvent.click(pendingBtn);
    expect(screen.getByTestId('stub-bank')).toBeTruthy();
    expect(JSON.parse(screen.getByTestId('stub-state').textContent || 'null')).toEqual({ openTriage: true });

    const dueBtn = screen.getByRole('button', { name: /到期\s*5/ });
    fireEvent.click(dueBtn);
    expect(screen.getByTestId('stub-graph')).toBeTruthy();
    expect(JSON.parse(screen.getByTestId('stub-state').textContent || 'null')).toEqual({ focusDue: true });

    fireEvent.click(screen.getByRole('button', { name: '模型与引擎设置' }));
    expect(screen.getByTestId('settings-page')).toBeTruthy();
  });

  it('shows unconfigured model status pill when no platform API key is configured', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue({
      config: { platforms: [{ id: 'openai', enabled: true, apiKey: '' }] },
    });
    renderWorkspace('/companion/query');

    const unconfiguredBtn = await screen.findByRole('button', { name: '未配置模型' });
    fireEvent.click(unconfiguredBtn);
    expect(screen.getByTestId('settings-page')).toBeTruthy();
  });

  it('redirects invalid :tab to /companion/query while preserving search and state', () => {
    renderWorkspace({
      pathname: '/companion/invalid-tab',
      search: '?source=test',
      state: { prefill: { title: '保留参数' } },
    });

    expect(screen.getByTestId('stub-query')).toBeTruthy();
    expect(screen.getByTestId('stub-path').textContent).toBe('/companion/query');
    expect(screen.getByTestId('stub-search').textContent).toBe('?source=test');
    expect(JSON.parse(screen.getByTestId('stub-state').textContent || 'null')).toEqual({
      prefill: { title: '保留参数' },
    });
  });

  it('losslessly redirects all 5 legacy routes (/ai/hub, /bank, /practice, /graph, /tutor) preserving state & search', () => {
    const cases = [
      { from: APP_ROUTES.AI_HUB, to: APP_ROUTES.COMPANION_QUERY, state: { prefill: { title: '查题' } }, search: '?a=1' },
      { from: APP_ROUTES.BANK, to: APP_ROUTES.COMPANION_BANK, state: { openTriage: true }, search: '?b=2' },
      { from: APP_ROUTES.PRACTICE, to: APP_ROUTES.COMPANION_PRACTICE, state: { folderId: 3, mode: 'wrong' }, search: '' },
      { from: APP_ROUTES.GRAPH, to: APP_ROUTES.COMPANION_GRAPH, state: { subjectId: 9, nodeId: 12 }, search: '?g=1' },
      { from: APP_ROUTES.TUTOR, to: APP_ROUTES.COMPANION_CHAT, state: { from: 'legacy' }, search: '' },
    ];

    function EchoRoute() {
      const location = useLocation();
      return (
        <div data-testid="redirect-echo">
          <span data-testid="echo-path">{location.pathname}</span>
          <span data-testid="echo-search">{location.search}</span>
          <span data-testid="echo-state">{JSON.stringify(location.state ?? null)}</span>
        </div>
      );
    }

    for (const item of cases) {
      const view = render(
        <AppProviders>
          <MemoryRouter
            initialEntries={[{ pathname: item.from, search: item.search, state: item.state }]}
            future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          >
            <AppRoutes
              requireAuth={false}
              elements={{
                companion: <EchoRoute />,
              }}
            />
          </MemoryRouter>
        </AppProviders>,
      );

      expect(screen.getByTestId('echo-path').textContent).toBe(item.to);
      expect(screen.getByTestId('echo-search').textContent).toBe(item.search);
      expect(JSON.parse(screen.getByTestId('echo-state').textContent || 'null')).toEqual(item.state);
      view.unmount();
    }
  });
});
