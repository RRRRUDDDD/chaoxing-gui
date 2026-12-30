import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import api from '../../api/axios';
import { aiApi, scanLocalModels } from '../../api/aiApi';
import { AddModelForm } from './AddModelForm';
import { ModelsSection } from './ModelsSection';
import { QuickSetupCard } from './QuickSetupCard';
import type { AiConfig, AiPlatform } from './settingsHelpers';
import type { AiUpdater } from './useSettingsDraft';

vi.mock('../../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const makePlatforms = (): AiPlatform[] => [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    displayName: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiProtocol: 'openai_chat',
    apiKey: '',
    enabled: true,
    isPreset: true,
    models: [
      {
        id: 'deepseek/deepseek-flash',
        modelId: 'deepseek-flash',
        displayName: 'DeepSeek V4.1 Flash',
        platformId: 'deepseek',
        enabled: true,
        hasVision: true,
        enableThinking: false,
      },
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    displayName: 'Ollama 本地模型',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiProtocol: 'openai_chat',
    apiKey: 'ollama',
    enabled: false,
    isPreset: true,
    models: [],
  },
];

const MOCK_SCAN_RESULT = {
  scanned_host: '127.0.0.1',
  scanned_ports: [11434, 1234, 8000, 8080, 5001],
  services: [
    {
      service_type: 'ollama',
      name: 'Ollama',
      host: '127.0.0.1',
      port: 11434,
      base_url: 'http://127.0.0.1:11434/v1',
      api_protocol: 'openai_chat',
      requires_api_key: false,
      default_api_key: 'ollama',
      filtered_out_count: 1,
      models: [
        {
          id: 'qwen3.5:9b',
          display_name: 'qwen3.5:9b (9B)',
          has_vision: true,
          enable_thinking: false,
        },
        {
          id: 'deepseek-r1:14b',
          display_name: 'deepseek-r1:14b (14B)',
          has_vision: false,
          enable_thinking: true,
        },
      ],
    },
    {
      service_type: 'lmstudio',
      name: 'LM Studio',
      host: '127.0.0.1',
      port: 1234,
      base_url: 'http://127.0.0.1:1234/v1',
      api_protocol: 'openai_chat',
      requires_api_key: false,
      default_api_key: 'local',
      filtered_out_count: 0,
      models: [
        {
          id: 'llama-3.3-8b',
          display_name: 'llama-3.3-8b',
          has_vision: false,
          enable_thinking: false,
        },
      ],
    },
  ],
};

describe('LocalModelsScan (API + QuickSetupCard + AddModelForm)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('calls POST /ai/local-models/scan via scanLocalModels and surfaces backend errors', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { status: true, data: MOCK_SCAN_RESULT },
    });

    const data = await scanLocalModels({ host: '192.168.1.20', ports: [11434] });
    expect(api.post).toHaveBeenCalledWith(
      '/ai/local-models/scan',
      { host: '192.168.1.20', ports: [11434] },
      { timeout: 10000, signal: undefined },
    );
    expect(data.services).toHaveLength(2);

    vi.mocked(api.post).mockRejectedValueOnce({
      response: { data: { status: false, msg: '拒绝访问云元数据地址' } },
    });
    await expect(scanLocalModels({ host: '169.254.169.254' })).rejects.toThrow('拒绝访问云元数据地址');
  });

  it('scans local models and one-click autofills QuickSetupCard with Base URL, model, and placeholder key', async () => {
    const onApplyQuickSetup = vi.fn();
    const toastSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const scanSpy = vi.spyOn(aiApi, 'scanLocalModels').mockResolvedValueOnce(MOCK_SCAN_RESULT);
    const testSpy = vi.spyOn(aiApi, 'testModel').mockResolvedValueOnce({ ok: true, latencyMs: 42 });

    render(
      <QuickSetupCard platforms={makePlatforms()} onApplyQuickSetup={onApplyQuickSetup} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));

    const resultsBox = await screen.findByTestId('quick-setup-local-results');
    expect(scanSpy).toHaveBeenCalledWith({});
    expect(resultsBox.textContent).toContain('Ollama');
    expect(resultsBox.textContent).toContain('http://127.0.0.1:11434/v1');
    expect(resultsBox.textContent).toContain('LM Studio');
    expect(resultsBox.textContent).toContain('无需 API Key');

    // Click LM Studio model to autofill Base URL + Model ID + placeholder key
    fireEvent.click(within(resultsBox).getByRole('button', { name: 'llama-3.3-8b' }));

    expect(screen.getByTestId('quick-setup-autofill-notice').textContent).toContain('http://127.0.0.1:1234/v1');
    expect((screen.getByLabelText('本地服务 Base URL') as HTMLInputElement).value).toBe('http://127.0.0.1:1234/v1');
    expect((screen.getByLabelText('对话模型 ID') as HTMLInputElement).value).toBe('llama-3.3-8b');

    fireEvent.click(screen.getByRole('button', { name: /一键测试并启用默认 4 角色/ }));

    await waitFor(() => expect(onApplyQuickSetup).toHaveBeenCalledTimes(1));
    expect(testSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: expect.objectContaining({
          id: 'ollama',
          baseUrl: 'http://127.0.0.1:1234/v1',
          apiKey: 'local',
          allowLocal: true,
        }),
        model: expect.objectContaining({
          modelId: 'llama-3.3-8b',
        }),
      }),
    );
    expect(onApplyQuickSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        platformId: 'ollama',
        apiKey: 'local',
        baseUrl: 'http://127.0.0.1:1234/v1',
      }),
    );
    expect(toastSpy).toHaveBeenCalled();
  });

  it('shows friendly empty and error states in QuickSetupCard when scanning local models', async () => {
    const scanSpy = vi.spyOn(aiApi, 'scanLocalModels')
      .mockResolvedValueOnce({ scanned_host: '127.0.0.1', services: [] })
      .mockRejectedValueOnce(new Error('仅允许扫描本机回环或局域网私有 IP 地址'));

    render(
      <QuickSetupCard platforms={makePlatforms()} onApplyQuickSetup={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));
    expect(await screen.findByTestId('quick-setup-local-empty')).toBeTruthy();
    expect(screen.getByTestId('quick-setup-local-empty').textContent).toContain('未发现正在运行的本地模型服务');

    fireEvent.change(screen.getByLabelText('扫描主机地址'), { target: { value: '8.8.8.8' } });
    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));

    await waitFor(() => {
      expect(scanSpy).toHaveBeenLastCalledWith({ host: '8.8.8.8' });
      expect(screen.getByTestId('quick-setup-scan-error').textContent).toContain('仅允许扫描本机回环或局域网私有 IP 地址');
    });
  });

  it('scans and one-click autofills AddModelForm including vision/thinking capabilities and Base URL hint', async () => {
    const onAddModel = vi.fn();
    const onAutofillLocalService = vi.fn();
    const scanSpy = vi.spyOn(aiApi, 'scanLocalModels').mockResolvedValueOnce(MOCK_SCAN_RESULT);

    render(
      <AddModelForm
        platform={makePlatforms()[1]}
        onAddModel={onAddModel}
        onAutofillLocalService={onAutofillLocalService}
      />,
    );

    fireEvent.change(screen.getByLabelText('扫描主机地址'), { target: { value: '192.168.1.8' } });
    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));

    const resultsBox = await screen.findByTestId('add-model-local-results');
    expect(scanSpy).toHaveBeenCalledWith({ host: '192.168.1.8' });

    fireEvent.click(within(resultsBox).getByRole('button', { name: 'qwen3.5:9b (9B)' }));

    expect((screen.getByLabelText('新模型 ID') as HTMLInputElement).value).toBe('qwen3.5:9b');
    expect((screen.getByLabelText('新模型显示名称') as HTMLInputElement).value).toBe('qwen3.5:9b (9B)');
    expect(screen.getByRole('switch', { name: '支持视觉图片题' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: '支持深度思考' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('add-model-autofill-hint').textContent).toContain('http://127.0.0.1:11434/v1');
    expect(screen.getByTestId('add-model-autofill-hint').textContent).toContain('无需 API Key');
    expect(onAutofillLocalService).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'http://127.0.0.1:11434/v1',
        requiresApiKey: false,
        apiKey: 'ollama',
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /添加模型/ }));
    expect(onAddModel).toHaveBeenCalledWith({
      rawModelId: 'qwen3.5:9b',
      displayName: 'qwen3.5:9b (9B)',
      hasVision: true,
      enableThinking: false,
    });
  });

  it('shows friendly empty and error states in AddModelForm', async () => {
    vi.spyOn(aiApi, 'scanLocalModels')
      .mockResolvedValueOnce({ scanned_host: '127.0.0.1', services: [] })
      .mockRejectedValueOnce(new Error('拒绝访问云元数据地址'));

    render(
      <AddModelForm platform={makePlatforms()[1]} onAddModel={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));
    expect(await screen.findByTestId('add-model-local-empty')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /扫描本地模型/ }));
    await waitFor(() => {
      expect(screen.getByTestId('add-model-scan-error').textContent).toContain('拒绝访问云元数据地址');
    });
  });

  it('propagates discovered baseUrl, model, and allowLocal through ModelsSection on quick setup apply', async () => {
    vi.spyOn(aiApi, 'scanLocalModels').mockResolvedValueOnce(MOCK_SCAN_RESULT);
    vi.spyOn(aiApi, 'testModel').mockResolvedValueOnce({ ok: true, latencyMs: 18 });
    vi.spyOn(toast, 'success').mockImplementation(() => '');

    let draft: AiConfig = {
      platforms: makePlatforms(),
      selectedTextModels: [],
      selectedSummaryModels: [],
      selectedVisionModel: null,
      selectedAgentModel: null,
    };
    const onUpdateAi = vi.fn((updater: AiUpdater) => {
      draft = typeof updater === 'function' ? updater(draft) : { ...draft, ...updater };
    });

    render(
      <ModelsSection
        aiDraft={draft}
        isCompact={false}
        onUpdateAi={onUpdateAi}
        onSyncCooperation={vi.fn()}
      />,
    );

    const quickCard = screen.getByTestId('quick-setup-card');
    fireEvent.click(within(quickCard).getByRole('button', { name: /扫描本地模型/ }));
    const resultsBox = await within(quickCard).findByTestId('quick-setup-local-results');
    fireEvent.click(within(resultsBox).getByRole('button', { name: 'llama-3.3-8b' }));
    fireEvent.click(within(quickCard).getByRole('button', { name: /一键测试并启用默认 4 角色/ }));

    await waitFor(() => {
      expect(onUpdateAi).toHaveBeenCalled();
    });

    const ollama = draft.platforms?.find((p) => p.id === 'ollama');
    expect(ollama?.baseUrl).toBe('http://127.0.0.1:1234/v1');
    expect(ollama?.allowLocal).toBe(true);
    expect(ollama?.models?.some((m) => m.id === 'ollama/llama-3.3-8b')).toBe(true);
    expect(draft.selectedTextModels).toContain('ollama/llama-3.3-8b');
  });
});
