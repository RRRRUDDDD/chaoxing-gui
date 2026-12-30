import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation, type MemoryRouterProps } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { createAppQueryClient } from '../../app/queryClient';
import { useUiStore } from '../../stores';
import { AiHubPage, type AiHubPageProps } from './AiHubPage';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    testModel: vi.fn(),
    getStats: vi.fn(),
    listLogs: vi.fn(),
    clearLogs: vi.fn(),
    listSubjects: vi.fn(),
    runQuery: vi.fn(),
  },
}));

const BASE_STATS = {
  totalQuestions: 42,
  aiQuestions: 15,
  pendingCorrections: 3,
  subjectCount: 2,
  knowledgeNodeCount: 18,
  todayRequests: 6,
  dailyCounts: [
    { day: '2026-12-20', count: 2 },
    { day: '2026-12-21', count: 4 },
    { day: '2026-12-22', count: 1 },
    { day: '2026-12-23', count: 0 },
    { day: '2026-12-24', count: 3 },
    { day: '2026-12-25', count: 5 },
    { day: '2026-12-26', count: 6 },
  ],
};

const SAMPLE_LOGS = [
  {
    logId: 101,
    timestamp: '2026-12-26T08:10:00Z',
    status: 200,
    responseTime: 420,
    path: '/test-query',
    localSearch: '',
    modelName: 'DeepSeek V4.1 Flash',
    requestBody: JSON.stringify({
      title: 'TCP 协议建立连接需要几次握手？',
      options: 'A. 2次\nB. 3次\nC. 4次',
      type: 'single',
    }),
    responseBody: JSON.stringify({ answer: 'B. 3次' }),
    reasoning: 'TCP 采用三次握手建立可靠连接。',
  },
];

function makeConfig(apiKey = '') {
  return {
    config: {
      platforms: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          displayName: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          apiProtocol: 'openai_chat',
          apiKey,
          enabled: true,
          models: [
            {
              id: 'deepseek/deepseek-flash',
              modelId: 'deepseek-flash',
              displayName: 'DeepSeek V4.1 Flash',
              hasVision: true,
              enabled: true,
            },
          ],
        },
      ],
      selectedTextModels: apiKey ? ['deepseek/deepseek-flash'] : [],
      selectedSummaryModels: [],
      selectedVisionModel: apiKey ? 'deepseek/deepseek-flash' : null,
      selectedAgentModel: apiKey ? 'deepseek/deepseek-flash' : null,
      search: { enabled: false },
      engine: { enabled: true, priority: 'local_ocs_ai' },
    },
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location-probe">
      {JSON.stringify({ pathname: location.pathname, state: location.state })}
    </output>
  );
}

interface RenderHubOptions {
  props?: AiHubPageProps;
  initialEntries?: MemoryRouterProps['initialEntries'];
}

function renderHub({ props = {}, initialEntries = ['/companion/query'] }: RenderHubOptions = {}) {
  const qc = createAppQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter
        initialEntries={initialEntries}
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
      >
        <AiHubPage {...props} />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({
    matches: false,
    media: '',
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  useUiStore.getState().resetForLogout();
  vi.mocked(aiApi.getStats).mockResolvedValue(BASE_STATS);
  vi.mocked(aiApi.listLogs).mockResolvedValue({ items: SAMPLE_LOGS });
  vi.mocked(aiApi.listSubjects).mockResolvedValue({ items: [{ id: 1, name: '操作系统', dueCount: 2 }] });
  vi.mocked(aiApi.testModel).mockResolvedValue({ status: 'success', latencyMs: 120 });
  vi.mocked(aiApi.saveConfig).mockResolvedValue(makeConfig('sk-valid'));
  vi.mocked(aiApi.runQuery).mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AiHubPage', () => {
  it('displays QuickSetupCard when no platform API Key is configured and saves local_ocs_ai on enable', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig(''));

    renderHub();

    expect(await screen.findByTestId('quick-setup-card')).toBeTruthy();

    const keyInput = screen.getByLabelText('DeepSeek API Key');
    fireEvent.change(keyInput, { target: { value: 'sk-live-demo-key' } });
    fireEvent.click(screen.getByRole('button', { name: '测试连通并一键启用' }));

    await waitFor(() => {
      expect(aiApi.testModel).toHaveBeenCalledTimes(1);
      expect(aiApi.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            selectedTextModels: ['deepseek/deepseek-flash'],
            selectedAgentModel: 'deepseek/deepseek-flash',
            engine: expect.objectContaining({ enabled: true, priority: 'local_ocs_ai' }),
          }),
        }),
      );
    });
  });

  it('runs a test query in QueryTesterCard and displays the 5-step pipeline and final answer', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig('sk-configured'));
    vi.mocked(aiApi.runQuery).mockResolvedValue({
      ok: true,
      source: 'ai',
      modelName: 'DeepSeek V4.1 Flash',
      answer: 'B. 解决外部碎片问题，提高内存利用率',
      durationMs: 1450,
      reasoning: '分页消除了外部碎片。',
      searchTraces: [{ provider: 'tavily', results: [{ title: '分页存储', snippet: '减少外部碎片' }] }],
    });

    renderHub();

    expect(await screen.findByTestId('query-tester-card')).toBeTruthy();
    expect(screen.queryByTestId('quick-setup-card')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '填入示例题' }));
    fireEvent.click(screen.getByRole('button', { name: '运行查题' }));

    await waitFor(() => {
      expect(aiApi.runQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('分页存储管理'),
          type: 'single',
          allowLocal: true,
          allowAi: true,
        }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    expect(await screen.findByTestId('query-result-panel')).toBeTruthy();
    expect(screen.getByText('B. 解决外部碎片问题，提高内存利用率')).toBeTruthy();
    expect(screen.getByText(/1\. 本地匹配/)).toBeTruthy();
    expect(screen.getByText(/5\. 汇总复核/)).toBeTruthy();
  });

  it('opens log detail ResponsiveSheet on row click and launches copilot with log source chip', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig('sk-configured'));

    renderHub();

    const logRowButton = await screen.findByRole('button', { name: /TCP 协议建立连接需要几次握手/ });
    fireEvent.click(logRowButton);

    expect(await screen.findByText('查题日志 #101')).toBeTruthy();
    expect(screen.getByText('TCP 采用三次握手建立可靠连接。')).toBeTruthy();

    // Switch to Raw JSON mode
    fireEvent.click(screen.getByRole('radio', { name: '原始 JSON' }));
    expect(screen.getByText('请求体 (Request)')).toBeTruthy();

    // Click One-Click Ask Copilot
    fireEvent.click(screen.getByRole('button', { name: '一键追问助手' }));

    const uiState = useUiStore.getState();
    expect(uiState.copilotOpen).toBe(true);
    expect(uiState.copilotContext.sourceChips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'query-log:101', label: '查题日志 #101' }),
      ]),
    );
    expect(uiState.copilotContext.prefillPrompt).toContain('TCP 协议建立连接需要几次握手');
  });

  it('hides standalone header/KPIs/todos in embedded mode, uses 7:5 grid, and shows compact QuickSetupCard when unconfigured', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig(''));

    renderHub({
      props: {
        embedded: true,
        workspaceStats: {
          totalQuestions: 42,
          aiQuestions: 15,
          todayRequests: 6,
          pendingCorrections: 3,
          knowledgeNodeCount: 18,
          subjectCount: 2,
          dueNodeCount: 2,
          configuredPlatformCount: 0,
        },
      },
    });

    const quickSetup = await screen.findByTestId('quick-setup-card');
    expect(quickSetup.getAttribute('data-compact')).toBe('true');
    expect(quickSetup.className).toContain('rounded-[16px]');
    expect(quickSetup.className).toContain('p-4');

    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByLabelText('今日学习待办')).toBeNull();
    expect(screen.queryByText('本地题库')).toBeNull();

    const grid = screen.getByTestId('ai-hub-main-grid');
    expect(grid.className).toContain('xl:grid-cols-12');
    expect(screen.getByTestId('query-tester-card')).toBeTruthy();
    expect(screen.getByTestId('query-logs-section')).toBeTruthy();
  });

  it('collapses 7-day trend into QueryLogsSection summary header and expands on demand', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig('sk-configured'));

    renderHub({ props: { embedded: true } });

    const trigger = await screen.findByTestId('trend-collapsible-trigger');
    await waitFor(() => {
      expect(trigger.textContent).toContain('今日 6 次');
    });
    expect(trigger.textContent).toContain('本地命中');
    expect(screen.queryByTestId('seven-day-trend-chart')).toBeNull();

    fireEvent.click(trigger);

    expect(await screen.findByTestId('seven-day-trend-chart')).toBeTruthy();
    expect(trigger.textContent).toContain('收起趋势');
  });

  it('prefills query form from location.state.prefill and delegates 去题库查看 to onSwitchTab or /companion/bank', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeConfig('sk-configured'));
    vi.mocked(aiApi.runQuery).mockResolvedValue({
      ok: true,
      source: 'local',
      answer: '互斥、请求与保持、不可剥夺、循环等待',
      durationMs: 25,
    });
    const onSwitchTab = vi.fn();

    renderHub({
      props: { embedded: true, onSwitchTab },
      initialEntries: [
        {
          pathname: '/companion/query',
          state: {
            prefill: {
              title: '死锁产生的四个必要条件是什么？',
              options: 'A. 互斥\nB. 请求与保持',
              type: 'multiple',
            },
          },
        },
      ],
    });

    const titleInput = (await screen.findByLabelText(/题目题干/)) as HTMLTextAreaElement;
    expect(titleInput.value).toBe('死锁产生的四个必要条件是什么？');
    expect((screen.getByLabelText('题型') as HTMLSelectElement).value).toBe('multiple');

    fireEvent.click(screen.getByRole('button', { name: '运行查题' }));
    expect(await screen.findByTestId('query-result-panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '去题库查看' }));
    expect(onSwitchTab).toHaveBeenCalledWith('bank', {
      keyword: '死锁产生的四个必要条件是什么？',
    });

    // Without onSwitchTab, falls back to /companion/bank with keyword state
    cleanup();
    renderHub({
      props: { embedded: true },
      initialEntries: [
        {
          pathname: '/companion/query',
          state: { prefill: { title: '进程与线程的核心区别是什么？' } },
        },
      ],
    });

    await screen.findByLabelText(/题目题干/);
    fireEvent.click(screen.getByRole('button', { name: '运行查题' }));
    expect(await screen.findByTestId('query-result-panel')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '去题库查看' }));

    await waitFor(() => {
      const probe = JSON.parse(screen.getByTestId('location-probe').textContent || '{}');
      expect(probe.pathname).toBe('/companion/bank');
      expect(probe.state).toEqual({ keyword: '进程与线程的核心区别是什么？' });
    });
  });
});
