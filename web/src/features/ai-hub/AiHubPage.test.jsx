import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { createAppQueryClient } from '../../app/queryClient';
import { useUiStore } from '../../stores';
import { AiHubPage } from './AiHubPage';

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

function renderHub() {
  const qc = createAppQueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <AiHubPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  useUiStore.getState().resetForLogout();
  aiApi.getStats.mockResolvedValue(BASE_STATS);
  aiApi.listLogs.mockResolvedValue({ items: SAMPLE_LOGS });
  aiApi.listSubjects.mockResolvedValue({ items: [{ id: 1, name: '操作系统', dueCount: 2 }] });
  aiApi.testModel.mockResolvedValue({ status: 'success', latencyMs: 120 });
  aiApi.saveConfig.mockResolvedValue(makeConfig('sk-valid'));
  aiApi.runQuery.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('AiHubPage', () => {
  it('displays QuickSetupCard when no platform API Key is configured and saves local_ocs_ai on enable', async () => {
    aiApi.getConfig.mockResolvedValue(makeConfig(''));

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
    aiApi.getConfig.mockResolvedValue(makeConfig('sk-configured'));
    aiApi.runQuery.mockResolvedValue({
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
    aiApi.getConfig.mockResolvedValue(makeConfig('sk-configured'));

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
});
