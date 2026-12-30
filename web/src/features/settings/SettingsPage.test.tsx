import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api/axios';
import { aiApi } from '../../api/aiApi';
import {
  buildGitHubIssueUrl,
  GITHUB_NEW_ISSUE_URL,
  MAX_GITHUB_ISSUE_URL_LENGTH,
  sanitizeDiagnosticText,
} from '../../api/diagnosticsApi';
import { createAppQueryClient } from '../../app/queryClient';
import { desktopBridge, isTauriDesktop } from '../../lib/desktopBridge';
import { DesktopUpdateContext } from '../../lib/updateContext';
import { useSessionStore, useUiStore } from '../../stores';
import { renderWithProviders } from '../../test/renderWithProviders';
import { SettingsPage } from './SettingsPage';

vi.mock('../../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    listFolders: vi.fn(),
    getServerStatus: vi.fn(),
    toggleServer: vi.fn(),
    testModel: vi.fn(),
    testSearch: vi.fn(),
    discoverPlatformModels: vi.fn(),
    getPresetPlatforms: vi.fn(),
  },
}));

vi.mock('../../lib/desktopBridge', () => ({
  isTauriDesktop: vi.fn(() => false),
  getSessionBridge: vi.fn(() => null),
  desktopBridge: {
    openOcsDocs: vi.fn(),
    pickDownloadDir: vi.fn(),
    readPreferences: vi.fn(),
    writePreferences: vi.fn(),
    checkUpdate: vi.fn(),
  },
}));

function mockViewportWidth(width: number) {
  window.innerWidth = width;
  window.matchMedia = vi.fn((query: string) => ({
    matches: (
      (query === '(max-width: 599px)' && width <= 599)
      || (query === '(min-width: 600px) and (max-width: 839px)' && width >= 600 && width <= 839)
      || (query === '(min-width: 840px) and (max-width: 1279px)' && width >= 840 && width <= 1279)
      || (query === '(min-width: 1280px)' && width >= 1280)
      || (query === '(max-width: 767px)' && width <= 767)
    ),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

const makeChaoxingConfig = () => ({
  settings: {
    speed: 1.5, jobs: 2, notopen_action: 'retry',
    tiku_config: {
      config: '', submit: 'save', cover_rate: 0.9, delay: 1.0, verify_ssl: true,
      ai_enabled: false, ai_priority: 'local_ocs_ai', auto_retry_on_fail: false,
      max_retry_attempts: 1, batch_size: 5,
    },
    notification_config: { provider: 'Windows' },
    shutdown_on_complete: false, include_homework: false,
    parallel_media: false,
  },
  aiEngine: { enabled: false, priority: 'local_ocs_ai' },
});

const makeAiConfig = ({ withKey = true }: { withKey?: boolean } = {}) => ({
  config: {
    presetVersion: 3,
    platforms: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        displayName: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiProtocol: 'openai_chat',
        apiKey: withKey ? 'sk-test-deepseek' : '',
        enabled: true,
        customHeaders: {},
        isPreset: true,
        models: [{
          id: 'deepseek/deepseek-flash',
          modelId: 'deepseek-flash',
          displayName: 'DeepSeek V4.1 Flash',
          platformId: 'deepseek',
          enabled: true,
          hasVision: true,
          enableThinking: false,
          thinkingEffort: 'medium',
          temperature: 0.2,
          maxTokens: 4096,
        }],
      },
      {
        id: 'ollama',
        name: 'Ollama',
        displayName: 'Ollama 本地模型',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiProtocol: 'openai_chat',
        apiKey: 'ollama',
        enabled: false,
        customHeaders: {},
        isPreset: true,
        models: [],
      },
    ],
    selectedTextModels: withKey ? ['deepseek/deepseek-flash'] : [],
    selectedSummaryModels: [],
    selectedVisionModel: null,
    selectedAgentModel: null,
    search: { enabled: false, provider: 'tavily', tavilyApiKey: '' },
    engine: {
      enabled: false,
      priority: 'local_ocs_ai',
      autoSaveToBank: true,
      defaultFolderId: 0,
      enableSameQuestionCheck: true,
      enableVisionForImages: true,
      modelTimeout: 45,
      modelRetryCount: 2,
      batchSize: 5,
      localServerEnabled: false,
      localServerPort: 3005,
      localServerToken: 'tok_initial_1234567890abcdef',
    },
  },
  searchProviders: [
    { id: 'tavily', name: 'Tavily', keyField: 'tavilyApiKey', website: 'https://www.tavily.com/' },
    { id: 'brave', name: 'Brave Search', keyField: 'braveApiKey', website: 'https://brave.com/search/api/' },
  ],
});

function renderSettings(
  route = '/settings/models',
  { updateContextValue = null }: { updateContextValue?: Record<string, unknown> | null } = {},
) {
  return renderWithProviders(
    <DesktopUpdateContext.Provider value={updateContextValue as never}>
      <Routes>
        <Route path="/courses" element={<div data-testid="courses-route">选课主页面</div>} />
        <Route path="/login" element={<div data-testid="login-route">登录页面</div>} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/:tab" element={<SettingsPage />} />
      </Routes>
    </DesktopUpdateContext.Provider>,
    { route },
  );
}

describe('SettingsPage (Unified Settings Center)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockViewportWidth(1280);
    vi.mocked(isTauriDesktop).mockReturnValue(false);
    useUiStore.getState().resetSettingsDirty();
    useUiStore.getState().clearSettingsReturnTo();
    useSessionStore.setState({
      userInfo: { username: '13800138000', display_name: '测试同学', password: '', use_cookies: true },
      isAuthenticated: true,
      isLoggingOut: false,
    });

    vi.mocked(api.get).mockResolvedValue({ data: { status: true, data: makeChaoxingConfig() } });
    vi.mocked(api.post).mockResolvedValue({ data: { status: true, msg: '保存成功' } });
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeAiConfig({ withKey: true }));
    vi.mocked(aiApi.saveConfig).mockImplementation(async (payload) => ({
      config: (payload as { config?: unknown })?.config,
    }));
    vi.mocked(aiApi.listFolders).mockResolvedValue({ items: [{ id: 0, name: '默认文件夹' }] });
    vi.mocked(aiApi.getServerStatus).mockResolvedValue({
      running: true,
      port: 3005,
      url: 'http://127.0.0.1:3005/query',
      error: '',
      ocsConfigJson: '[{"name":"内置 AI 题库","url":"http://127.0.0.1:3005/query"}]',
    });
    vi.mocked(aiApi.toggleServer).mockResolvedValue({
      running: true,
      port: 3005,
      url: 'http://127.0.0.1:3005/query',
      error: '',
      ocsConfigJson: '[{"name":"内置 AI 题库","url":"http://127.0.0.1:3005/query"}]',
    });
    vi.mocked(desktopBridge.readPreferences).mockResolvedValue({
      closeAction: 'tray',
      appVersion: '1.6.0',
      installMode: 'portable',
    });
    vi.mocked(desktopBridge.writePreferences).mockResolvedValue({ closeAction: 'minimize' });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('switches across canonical sub-routes and hides desktop tab on Web while showing it in Tauri', async () => {
    const { unmount } = renderSettings('/settings/models');
    expect(await screen.findByTestId('role-overview-card')).toBeTruthy();

    const nav = screen.getByRole('navigation', { name: '设置分类导航' });
    expect(within(nav).queryByRole('button', { name: /桌面与诊断/ })).toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: /题库与查题引擎/ }));
    expect(await screen.findByTestId('dual-bank-card')).toBeTruthy();

    fireEvent.click(within(nav).getByRole('button', { name: /偏好与通知/ }));
    expect(await screen.findByTestId('notifications-card')).toBeTruthy();
    unmount();

    vi.mocked(isTauriDesktop).mockReturnValue(true);
    renderSettings('/settings/desktop');
    expect(await screen.findByTestId('desktop-section')).toBeTruthy();
    expect(screen.getByTestId('ddddocr-status-card')).toBeTruthy();
    expect(await screen.findByText('便携版')).toBeTruthy();
    expect(screen.queryByText(/ocr_config/i)).toBeNull();
  });

  it('handles Promise.allSettled concurrent save and partial-failure preservation with retry', async () => {
    vi.mocked(aiApi.saveConfig)
      .mockRejectedValueOnce(new Error('AI 服务暂时不可用'))
      .mockImplementationOnce(async (payload) => ({
        config: (payload as { config?: unknown })?.config,
      }));

    renderSettings('/settings/engine');
    expect(await screen.findByTestId('dual-bank-card')).toBeTruthy();

    const ocsAccordionTrigger = screen.getByRole('button', { name: /外部 OCS 题库协同/ });
    expect(ocsAccordionTrigger.textContent).toContain('未配置');
    fireEvent.click(ocsAccordionTrigger);

    fireEvent.change(screen.getByLabelText(/外部 OCS 题库配置/), {
      target: { value: 'https://example.com/ocs.json' },
    });
    expect(ocsAccordionTrigger.textContent).toContain('订阅链接');
    fireEvent.click(screen.getByRole('switch', { name: '启用 AI 题库协同' }));

    const saveBar = await screen.findByTestId('unsaved-changes-bar');
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: true, ai: true });

    fireEvent.click(within(saveBar).getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      expect(within(saveBar).getByRole('alert').textContent).toContain('AI 配置保存失败：AI 服务暂时不可用');
    });

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(aiApi.saveConfig).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: false, ai: true });

    fireEvent.click(within(saveBar).getByRole('button', { name: /重试失败项/ }));
    await waitFor(() => {
      expect(screen.queryByTestId('unsaved-changes-bar')).toBeNull();
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(aiApi.saveConfig).toHaveBeenCalledTimes(2);
    expect(useUiStore.getState().settingsDirtyCount).toBe(0);
  });

  it('requires MD3 confirmation before regenerating local OCS Token and shows remote-host warning', async () => {
    mockViewportWidth(400);
    renderSettings('/settings/engine');

    const card = await screen.findByTestId('local-ocs-server-card');
    expect(within(card).getByTestId('local-ocs-remote-warning').textContent).toContain(
      '仅限本机桌面浏览器油猴脚本接入（监听 127.0.0.1）',
    );
    expect(await within(card).findByDisplayValue('http://127.0.0.1:3005/query')).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: /重新生成 Token/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('401');

    fireEvent.click(within(dialog).getByRole('button', { name: '确认重置 Token' }));
    await waitFor(() => {
      expect(aiApi.toggleServer).toHaveBeenCalledWith(
        expect.objectContaining({ enable: true, port: 3005, token: expect.any(String) }),
      );
    });
    const sentToken = (vi.mocked(aiApi.toggleServer).mock.calls[0][0] as { token: string }).token;
    expect(sentToken).not.toBe('tok_initial_1234567890abcdef');
    expect(sentToken.length).toBeGreaterThanOrEqual(24);
  });

  it('supports editing platforms[].customHeaders and persists them via AI config save', async () => {
    renderSettings('/settings/models');
    expect(await screen.findByTestId('provider-detail-panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /自定义请求头/ }));
    const editor = await screen.findByTestId('custom-headers-editor');

    fireEvent.click(within(editor).getByRole('button', { name: /添加请求头/ }));
    fireEvent.change(within(editor).getByLabelText('请求头名称 1'), { target: { value: 'X-Gateway-Auth' } });
    fireEvent.change(within(editor).getByLabelText('请求头值 1'), { target: { value: 'secret-token-99' } });

    const saveBar = await screen.findByTestId('unsaved-changes-bar');
    fireEvent.click(within(saveBar).getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => expect(aiApi.saveConfig).toHaveBeenCalledTimes(1));
    const savedPayload = vi.mocked(aiApi.saveConfig).mock.calls[0][0] as {
      config: { platforms: Array<{ customHeaders?: Record<string, string> }> };
    };
    expect(savedPayload.config.platforms[0].customHeaders).toEqual({
      'X-Gateway-Auth': 'secret-token-99',
    });
  });

  it('enforces 3-second read-lock ConfirmDialog for auto-submit and validates OCS JSON live', async () => {
    renderSettings('/settings/engine');
    expect(await screen.findByTestId('ocs-and-submit-card')).toBeTruthy();

    const ocsAccordionTrigger = screen.getByRole('button', { name: /外部 OCS 题库协同/ });
    expect(ocsAccordionTrigger.textContent).toContain('未配置');
    fireEvent.click(ocsAccordionTrigger);

    const ocsTextarea = screen.getByLabelText(/外部 OCS 题库配置/);
    fireEvent.change(ocsTextarea, { target: { value: '[{bad json' } });
    expect(screen.getByTestId('ocs-validation-hint').textContent).toContain('JSON 语法错误');
    expect(ocsAccordionTrigger.textContent).toContain('JSON 格式错误');

    fireEvent.change(ocsTextarea, { target: { value: '[{"name":"demo","url":"https://a.com"}]' } });
    expect(screen.getByTestId('ocs-validation-hint').textContent).toContain('JSON 语法正确，共包含 1 条题库规则');
    expect(ocsAccordionTrigger.textContent).toContain('已配置 1 条题库规则');

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('radio', { name: '自动提交' }));

    const dialog = screen.getByRole('dialog');
    const confirmBtn = within(dialog).getByRole('button', { name: /确认开启/ }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toContain('3s');

    act(() => { vi.advanceTimersByTime(3200); });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('radio', { name: '自动提交' }).getAttribute('aria-checked')).toBe('true');
  });

  it('renders return-to-courses button when settingsReturnTo is /courses and navigates back', async () => {
    useUiStore.getState().setSettingsReturnTo('/courses');
    renderSettings('/settings/engine');

    const backBtn = await screen.findByTestId('return-to-courses-btn');
    fireEvent.click(backBtn);
    expect(await screen.findByTestId('courses-route')).toBeTruthy();
    expect(useUiStore.getState().settingsReturnTo).toBeNull();
  });

  it('shows 30-second QuickSetupCard when no AI provider API key is configured', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeAiConfig({ withKey: false }));
    renderSettings('/settings/models');
    expect(await screen.findByTestId('quick-setup-card')).toBeTruthy();
  });

  it('renders live download/verifying/launching progress and fallback errors in DesktopSection from DesktopUpdateContext', async () => {
    vi.mocked(isTauriDesktop).mockReturnValue(true);

    // 1. Downloading stage with percentage and formatted bytes
    const { unmount: unmount1 } = renderSettings('/settings/desktop', {
      updateContextValue: {
        updateState: 'installing',
        status: 'installing',
        stage: 'downloading',
        progress: { downloaded: 4 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 40, phase: 'downloading' },
        installError: '',
        checkForUpdates: vi.fn(),
      },
    });
    const progressBox = await screen.findByTestId('desktop-update-progress');
    expect(progressBox.textContent).toContain('正在下载新版本安装包');
    expect(progressBox.textContent).toContain('40% · 4.0 MB / 10.0 MB');
    expect(within(progressBox).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('40');
    unmount1();

    // 2. Verifying stage
    const { unmount: unmount2 } = renderSettings('/settings/desktop', {
      updateContextValue: {
        updateState: 'installing',
        status: 'installing',
        stage: 'verifying',
        progress: { downloaded: 10 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 100, phase: 'verifying' },
        installError: '',
        checkForUpdates: vi.fn(),
      },
    });
    const verifyBox = await screen.findByTestId('desktop-update-progress');
    expect(verifyBox.textContent).toContain('正在校验安装包完整性 (SHA256)');
    expect(within(verifyBox).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100');
    unmount2();

    // 3. Launching stage
    const { unmount: unmount3 } = renderSettings('/settings/desktop', {
      updateContextValue: {
        updateState: 'installing',
        status: 'installing',
        stage: 'launching',
        progress: { downloaded: 10 * 1024 * 1024, total: 10 * 1024 * 1024, percent: 100, phase: 'launching' },
        installError: '',
        checkForUpdates: vi.fn(),
      },
    });
    const launchBox = await screen.findByTestId('desktop-update-progress');
    expect(launchBox.textContent).toContain('正在启动安装程序，应用即将退出并重启');
    unmount3();

    // 4. Fallback error after timeout/failure hides progress bar and shows alert
    renderSettings('/settings/desktop', {
      updateContextValue: {
        updateState: 'available',
        status: 'available',
        stage: 'available',
        progress: null,
        installError: '安装程序已启动，但应用未能自动退出。',
        checkForUpdates: vi.fn(),
      },
    });
    await screen.findByTestId('desktop-section');
    expect(screen.queryByTestId('desktop-update-progress')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('安装程序已启动，但应用未能自动退出');
  });

  it('toggling persisted Local OCS server state does not mark SettingsPage draft dirty', async () => {
    vi.mocked(aiApi.toggleServer).mockResolvedValueOnce({
      running: false,
      port: 3005,
      url: 'http://127.0.0.1:3005/query',
      error: '',
      ocsConfigJson: '[]',
    });

    renderSettings('/settings/engine');
    const card = await screen.findByTestId('local-ocs-server-card');
    await within(card).findByText('运行中');
    expect(screen.queryByTestId('unsaved-changes-bar')).toBeNull();

    const toggle = within(card).getByRole('switch');
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(aiApi.toggleServer).toHaveBeenCalledWith(
        expect.objectContaining({ enable: false, port: 3005 }),
      );
    });

    await within(card).findByText('已停止');
    expect(within(card).queryByDisplayValue('http://127.0.0.1:3005/query')).toBeNull();
    expect(within(card).getByRole('switch')).toBeTruthy();
    expect(screen.queryByTestId('unsaved-changes-bar')).toBeNull();
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: false, ai: false });
  });

  it('uses React Router useBlocker in data routers to guard leaving /settings when dirty while allowing sub-tab switches', async () => {
    const OriginalRequest = globalThis.Request;
    // jsdom v26 AbortSignal vs Node undici Request realm mismatch workaround for createMemoryRouter
    class TestRequest {
      url: string;
      method: string;
      signal?: AbortSignal | null;
      constructor(input: string | { url?: string }, init: RequestInit = {}) {
        this.url = typeof input === 'string' ? input : input?.url || '';
        this.method = init.method || 'GET';
        this.signal = init.signal;
      }
    }
    globalThis.Request = TestRequest as unknown as typeof Request;

    try {
      const qc = createAppQueryClient();
      useUiStore.getState().setSettingsReturnTo('/courses');

      const router = createMemoryRouter(
        [
          { path: '/courses', element: <div data-testid="courses-route">选课主页面</div> },
          { path: '/settings', element: <SettingsPage /> },
          { path: '/settings/:tab', element: <SettingsPage /> },
        ],
        {
          initialEntries: ['/settings/engine'],
          future: {
            v7_relativeSplatPath: true,
            v7_fetcherPersist: true,
            v7_normalizeFormMethod: true,
            v7_partialHydration: true,
            v7_skipActionErrorRevalidation: true,
          },
        },
      );

      render(
        <QueryClientProvider client={qc}>
          <DesktopUpdateContext.Provider value={null}>
            <RouterProvider router={router} future={{ v7_startTransition: true }} />
          </DesktopUpdateContext.Provider>
        </QueryClientProvider>,
      );

      expect(await screen.findByTestId('dual-bank-card')).toBeTruthy();

      // Dirty the settings draft
      fireEvent.click(screen.getByRole('switch', { name: '启用 AI 题库协同' }));
      expect(await screen.findByTestId('unsaved-changes-bar')).toBeTruthy();

      // Switching sub-tabs inside /settings/* must NOT be blocked
      const nav = screen.getByRole('navigation', { name: '设置分类导航' });
      fireEvent.click(within(nav).getByRole('button', { name: /AI 模型与角色/ }));
      expect(await screen.findByTestId('role-overview-card')).toBeTruthy();
      expect(screen.queryByText('离开设置页？')).toBeNull();

      // Leaving /settings to /courses MUST trigger blocker ConfirmDialog
      fireEvent.click(screen.getByTestId('return-to-courses-btn'));
      const dialog = await screen.findByRole('dialog');
      expect(dialog.textContent).toContain('离开设置页？');

      // Cancel stays on settings
      fireEvent.click(within(dialog).getByRole('button', { name: '继续编辑' }));
      expect(screen.queryByTestId('courses-route')).toBeNull();

      // Trigger again (button must still be visible after cancel) and confirm proceeds to /courses
      fireEvent.click(screen.getByTestId('return-to-courses-btn'));
      const dialog2 = await screen.findByRole('dialog');
      fireEvent.click(within(dialog2).getByRole('button', { name: '放弃修改并离开' }));
      expect(await screen.findByTestId('courses-route')).toBeTruthy();
    } finally {
      globalThis.Request = OriginalRequest;
    }
  });

  it('reorders PipelineFlowBar stages live when switching priority options', async () => {
    renderSettings('/settings/engine');
    expect(await screen.findByTestId('dual-bank-card')).toBeTruthy();

    const getStepLabels = () => {
      const flowBar = screen.getByRole('list', { name: '当前查题链路' });
      return within(flowBar).getAllByRole('listitem').map((item) => item.textContent || '');
    };

    // Default: local_ocs_ai
    let steps = getStepLabels();
    expect(steps[0]).toContain('L1 本地题库');
    expect(steps[1]).toContain('L2 外部 OCS');
    expect(steps[2]).toContain('L3 内置 AI');
    expect(steps[2]).toContain('未启用');

    // Enabling AI cooperation updates the AI pill status immediately
    fireEvent.click(screen.getByRole('switch', { name: '启用 AI 题库协同' }));
    steps = getStepLabels();
    expect(steps[2]).toContain('1 模型就绪');

    // Switch to local_ai_ocs
    fireEvent.click(screen.getByRole('radio', { name: /本地 SQLite → 内置 AI → 外部 OCS/ }));
    steps = getStepLabels();
    expect(steps[0]).toContain('L1 本地题库');
    expect(steps[1]).toContain('L2 内置 AI');
    expect(steps[2]).toContain('L3 外部 OCS');

    // Switch to local_ai_only
    fireEvent.click(screen.getByRole('radio', { name: /仅本地 SQLite \+ 内置 AI/ }));
    steps = getStepLabels();
    expect(steps[0]).toContain('L1 本地题库');
    expect(steps[1]).toContain('L2 内置 AI');
    expect(steps[2]).toContain('外部 OCS');
    expect(steps[2]).toContain('已跳过');

    // Switch to ocs_only
    fireEvent.click(screen.getByRole('radio', { name: /仅外部 OCS/ }));
    steps = getStepLabels();
    expect(steps[0]).toContain('L1 外部 OCS');
    expect(steps[1]).toContain('L2 沉淀本地题库');
    expect(steps[2]).toContain('内置 AI');
    expect(steps[2]).toContain('不调用');
  });

  it('adds and removes basic answering models in RoleOverviewCard and disables add at 5 models', async () => {
    const sixModelsConfig = makeAiConfig({ withKey: true });
    sixModelsConfig.config.platforms[0].models = [1, 2, 3, 4, 5, 6].map((n) => ({
      id: `deepseek/model-${n}`,
      modelId: `model-${n}`,
      displayName: `Model ${n}`,
      platformId: 'deepseek',
      enabled: true,
      hasVision: n === 1,
      enableThinking: false,
      thinkingEffort: 'medium',
      temperature: 0.2,
      maxTokens: 4096,
    }));
    sixModelsConfig.config.selectedTextModels = ['deepseek/model-1'];
    vi.mocked(aiApi.getConfig).mockResolvedValue(sixModelsConfig);

    renderSettings('/settings/models');
    const roleCard = await screen.findByTestId('role-overview-card');
    expect(roleCard.textContent).toContain('基础并发答题 (1/5)');

    const addSelect = within(roleCard).getByLabelText('添加基础答题模型') as HTMLSelectElement;
    expect(addSelect.disabled).toBe(false);

    // Add 4 more models to reach the 5-model limit
    for (const n of [2, 3, 4, 5]) {
      fireEvent.change(addSelect, { target: { value: `deepseek/model-${n}` } });
    }

    expect(roleCard.textContent).toContain('基础并发答题 (5/5)');
    expect(addSelect.disabled).toBe(true);
    expect(addSelect.textContent).toContain('已达上限 (5/5)');

    // Remove Model 2 via its SourceChip remove button
    fireEvent.click(within(roleCard).getByRole('button', { name: '移除 DeepSeek / Model 2' }));
    expect(roleCard.textContent).toContain('基础并发答题 (4/5)');
    expect(addSelect.disabled).toBe(false);
    expect(within(roleCard).queryByRole('button', { name: '移除 DeepSeek / Model 2' })).toBeNull();
  });

  it('isolates per-tab dirty dots across models, engine, and preferences tabs', async () => {
    renderSettings('/settings/models');
    expect(await screen.findByTestId('role-overview-card')).toBeTruthy();

    expect(screen.queryByTestId('tab-dirty-dot-models')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-engine')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-preferences')).toBeNull();

    // 1. Editing a model setting lights ONLY the models dirty dot
    fireEvent.change(screen.getByLabelText('汇总复核模型'), {
      target: { value: 'deepseek/deepseek-flash' },
    });
    expect(screen.getByTestId('tab-dirty-dot-models')).toBeTruthy();
    expect(screen.queryByTestId('tab-dirty-dot-engine')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-preferences')).toBeNull();

    // 2. Editing an engine setting lights the engine dirty dot without touching preferences
    const nav = screen.getByRole('navigation', { name: '设置分类导航' });
    fireEvent.click(within(nav).getByRole('button', { name: /题库与查题引擎/ }));
    expect(await screen.findByTestId('dual-bank-card')).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: '新答案自动入库' }));
    expect(screen.getByTestId('tab-dirty-dot-models')).toBeTruthy();
    expect(screen.getByTestId('tab-dirty-dot-engine')).toBeTruthy();
    expect(screen.queryByTestId('tab-dirty-dot-preferences')).toBeNull();

    // 3. Reset clears all dots, then editing a preference lights ONLY preferences
    const saveBar = await screen.findByTestId('unsaved-changes-bar');
    fireEvent.click(within(saveBar).getByRole('button', { name: /还原/ }));
    expect(screen.queryByTestId('tab-dirty-dot-models')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-engine')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-preferences')).toBeNull();

    fireEvent.click(within(nav).getByRole('button', { name: /偏好与通知/ }));
    expect(await screen.findByTestId('notifications-card')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('通知渠道'), { target: { value: 'ServerChan' } });
    expect(screen.queryByTestId('tab-dirty-dot-models')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-engine')).toBeNull();
    expect(screen.getByTestId('tab-dirty-dot-preferences')).toBeTruthy();
  });

  it('emits toast.success on QuickSetupCard apply and transitions cleanly to configured state', async () => {
    const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    vi.mocked(aiApi.getConfig).mockResolvedValue(makeAiConfig({ withKey: false }));
    vi.mocked(aiApi.testModel).mockResolvedValue({ ok: true, latencyMs: 128 });

    renderSettings('/settings/models');
    const quickCard = await screen.findByTestId('quick-setup-card');

    fireEvent.change(within(quickCard).getByLabelText(/API Key/), {
      target: { value: 'sk-quick-setup-123' },
    });
    fireEvent.click(within(quickCard).getByRole('button', { name: /一键测试并启用默认 4 角色/ }));

    await waitFor(() => {
      expect(screen.queryByTestId('quick-setup-card')).toBeNull();
    });

    expect(aiApi.testModel).toHaveBeenCalledTimes(1);
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      expect.stringContaining('连通成功 (128ms)'),
    );
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      expect.stringContaining('默认 4 角色'),
    );

    const detailPanel = screen.getByTestId('provider-detail-panel');
    expect(within(detailPanel).getByDisplayValue('sk-quick-setup-123')).toBeTruthy();
    expect(screen.getByTestId('role-overview-card').textContent).toContain('基础并发答题 (1/5)');
    expect(await screen.findByTestId('unsaved-changes-bar')).toBeTruthy();
  });

  it('loads parallel_media default false, toggles and saves it cleanly via /api/config without dirtying AI config', async () => {
    renderSettings('/settings/engine');

    const mediaCard = await screen.findByTestId('media-concurrency-card');
    expect(mediaCard.textContent).toContain('默认串行播放视频/音频/直播以防止超星进度回滚，章节测验与文档仍保持并发');
    expect(mediaCard.textContent).toContain('串行保护中');

    const toggle = within(mediaCard).getByRole('switch', { name: '允许并发播放媒体任务' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(mediaCard.textContent).toContain('并发已开启');
    expect(screen.getByTestId('tab-dirty-dot-engine')).toBeTruthy();
    expect(screen.queryByTestId('tab-dirty-dot-models')).toBeNull();
    expect(screen.queryByTestId('tab-dirty-dot-preferences')).toBeNull();
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: true, ai: false });

    const saveBar = await screen.findByTestId('unsaved-changes-bar');
    fireEvent.click(within(saveBar).getByRole('button', { name: /保存全部设置/ }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(aiApi.saveConfig).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledWith(
      '/config',
      expect.objectContaining({
        settings: expect.objectContaining({
          speed: 1.5,
          jobs: 2,
          notopen_action: 'retry',
          parallel_media: true,
        }),
      }),
    );

    // Reloading with persisted parallel_media: true reflects enabled state
    const persistedConfig = makeChaoxingConfig();
    persistedConfig.settings.parallel_media = true;
    vi.mocked(api.get).mockResolvedValue({ data: { status: true, data: persistedConfig } });

    cleanup();
    renderSettings('/settings/engine');
    const reloadedCard = await screen.findByTestId('media-concurrency-card');
    const reloadedToggle = within(reloadedCard).getByRole('switch', { name: '允许并发播放媒体任务' });
    expect(reloadedToggle.getAttribute('aria-checked')).toBe('true');
    expect(reloadedCard.textContent).toContain('并发已开启');
  });

  it('fetches sanitized diagnostic report, shows privacy preview modal, copies to clipboard, and builds GitHub Issue URL without leaking secrets', async () => {
    vi.mocked(isTauriDesktop).mockReturnValue(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');

    const mockReport = {
      title: '学习视频卡住问题',
      markdown: [
        '### 问题描述',
        '',
        '视频播放卡在 80%',
        '',
        '### 运行环境',
        '- 应用版本：1.6.0',
        '- 操作系统：Windows 11 (AMD64)',
        '- Python 版本：3.12.1',
        '',
        '### 最近 40 条警告与错误日志',
        '```text',
        '12:00:01 WARNING 登录重试 password=SuperSecretPwd123 api_key=sk-live-secret1234567890',
        '12:00:02 ERROR 代理失败 http://proxyuser:proxypass@127.0.0.1:7890 Cookie: SESSION=rawcookie999; _uid=8888',
        '```',
      ].join('\n'),
      environment: {
        version: '1.6.0',
        os: 'Windows 11 (AMD64)',
        python: '3.12.1',
      },
      config_summary: { speed: 1.5, jobs: 2, parallel_media: false },
      recent_problems: [],
      has_log_file: true,
    };

    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === '/diagnostics/report') {
        return { data: { status: true, data: mockReport } };
      }
      return { data: { status: true, data: makeChaoxingConfig() } };
    });

    renderSettings('/settings/desktop');
    const diagCard = await screen.findByTestId('diagnostics-card');
    expect(diagCard.textContent).toContain('账号密码');
    expect(diagCard.textContent).toContain('Cookie');
    expect(diagCard.textContent).toContain('API Key');
    expect(diagCard.textContent).toContain('代理凭据');

    fireEvent.click(within(diagCard).getByRole('button', { name: '复制脱敏诊断报告' }));

    const dialog = await screen.findByTestId('diagnostics-preview-dialog');
    expect(api.get).toHaveBeenCalledWith(
      '/diagnostics/report',
      expect.objectContaining({ params: { include_logs: 'true' } }),
    );
    expect(dialog.textContent).toContain('不包含账号密码、Cookie、API Key、代理凭据');
    expect(within(dialog).queryByTestId('diagnostics-truncation-notice')).toBeNull();

    const preview = within(dialog).getByTestId('diagnostics-report-preview') as HTMLTextAreaElement;
    expect(preview.value).toContain('视频播放卡在 80%');
    // Sensitive values must be redacted before rendering or URL building
    expect(preview.value).not.toContain('SuperSecretPwd123');
    expect(preview.value).not.toContain('sk-live-secret1234567890');
    expect(preview.value).not.toContain('proxyuser');
    expect(preview.value).not.toContain('proxypass');
    expect(preview.value).not.toContain('rawcookie999');

    // One-click clipboard copy
    fireEvent.click(within(dialog).getByRole('button', { name: '一键复制报告' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedText = writeText.mock.calls[0][0] as string;
    expect(copiedText).toBe(preview.value);
    expect(copiedText).not.toContain('SuperSecretPwd123');
    expect(toastSuccessSpy).toHaveBeenCalledWith('脱敏诊断报告已复制到剪贴板');

    // Pre-filled GitHub New Issue link
    const issueLink = within(dialog).getByTestId('diagnostics-github-issue-link');
    const href = issueLink.getAttribute('href') || '';
    expect(href).toBeTruthy();
    expect(href.startsWith(GITHUB_NEW_ISSUE_URL)).toBe(true);
    const parsedUrl = new URL(href);
    expect(parsedUrl.searchParams.get('title')).toBe('学习视频卡住问题');
    expect(parsedUrl.searchParams.get('body')).toBe(preview.value);
    expect(href).not.toContain('SuperSecretPwd123');
    expect(href).not.toContain('sk-live-secret1234567890');
    expect(href).not.toContain('proxypass');
    expect(href).not.toContain('rawcookie999');
  });

  it('truncates oversized diagnostic report in GitHub Issue URL and prompts user to copy first', async () => {
    vi.mocked(isTauriDesktop).mockReturnValue(true);

    const longLogLines = Array.from(
      { length: 220 },
      (_, idx) => `12:00:${String(idx % 60).padStart(2, '0')} ERROR 第 ${idx + 1} 条超长网络超时诊断日志记录，用于测试链接自动截断`,
    ).join('\n');

    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === '/diagnostics/report') {
        return {
          data: {
            status: true,
            data: {
              title: '超长日志反馈',
              markdown: `### 问题描述\n\n超时\n\n### 日志\n\`\`\`text\n${longLogLines}\n\`\`\``,
              environment: { version: '1.6.0', os: 'Windows 11', python: '3.12.1' },
              config_summary: {},
              recent_problems: [],
              has_log_file: true,
            },
          },
        };
      }
      return { data: { status: true, data: makeChaoxingConfig() } };
    });

    renderSettings('/settings/desktop');
    const diagCard = await screen.findByTestId('diagnostics-card');
    fireEvent.click(within(diagCard).getByRole('button', { name: '前往 GitHub 反馈' }));

    const dialog = await screen.findByTestId('diagnostics-preview-dialog');
    const notice = within(dialog).getByTestId('diagnostics-truncation-notice');
    expect(notice.textContent).toContain('自动截断');
    expect(notice.textContent).toContain('一键复制报告');

    const issueLink = within(dialog).getByTestId('diagnostics-github-issue-link');
    const href = issueLink.getAttribute('href') || '';
    expect(href.length).toBeLessThanOrEqual(MAX_GITHUB_ISSUE_URL_LENGTH);
    const parsedUrl = new URL(href);
    expect(parsedUrl.searchParams.get('body')).toContain('复制脱敏诊断报告');

    // Direct helper verification: guarantees URL bound and redaction
    const helperRes = buildGitHubIssueUrl({
      title: 'Bearer raw-bearer-token-999',
      body: `password=TopSecret99\n${longLogLines}`,
      maxUrlLength: 2000,
    });
    expect(helperRes.truncated).toBe(true);
    expect(helperRes.url.length).toBeLessThanOrEqual(2000);
    expect(helperRes.url).not.toContain('raw-bearer-token-999');
    expect(helperRes.url).not.toContain('TopSecret99');
    expect(sanitizeDiagnosticText('Authorization: Bearer secret_abc123')).toBe('Authorization: [redacted]');
  });

  it('surfaces error alert cleanly when diagnostic report fetch fails', async () => {
    vi.mocked(isTauriDesktop).mockReturnValue(true);
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === '/diagnostics/report') {
        throw new Error('后端诊断服务暂不可用');
      }
      return { data: { status: true, data: makeChaoxingConfig() } };
    });

    renderSettings('/settings/desktop');
    const diagCard = await screen.findByTestId('diagnostics-card');
    fireEvent.click(within(diagCard).getByRole('button', { name: '复制脱敏诊断报告' }));

    const alert = await within(diagCard).findByTestId('diagnostics-error');
    expect(alert.textContent).toContain('后端诊断服务暂不可用');
    expect(screen.queryByTestId('diagnostics-preview-dialog')).toBeNull();
    expect(toastErrorSpy).toHaveBeenCalledWith('后端诊断服务暂不可用');
  });
});
