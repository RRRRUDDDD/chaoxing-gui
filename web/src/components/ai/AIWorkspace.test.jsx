import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AIWorkspace from './AIWorkspace';
import QuickTutorDrawer from './QuickTutorDrawer';
import { aiApi } from '../../api/aiApi';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mockConfig = {
  platforms: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      displayName: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiProtocol: 'openai_chat',
      apiKey: 'sk-test',
      enabled: true,
      isPreset: true,
      models: [
        {
          id: 'deepseek/deepseek-chat',
          modelId: 'deepseek-chat',
          displayName: 'DeepSeek Chat',
          platformId: 'deepseek',
          enabled: true,
          hasVision: false,
          enableThinking: false,
          thinkingEffort: 'medium',
          temperature: 0.2,
          maxTokens: 4096,
        },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      displayName: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      apiProtocol: 'openai_chat',
      apiKey: '',
      enabled: true,
      isPreset: true,
      models: [
        {
          id: 'openai/gpt-4o',
          modelId: 'gpt-4o',
          displayName: 'GPT-4o',
          platformId: 'openai',
          enabled: true,
          hasVision: true,
          enableThinking: false,
          thinkingEffort: 'medium',
          temperature: 0.2,
          maxTokens: 4096,
        },
      ],
    },
  ],
  selectedTextModels: ['deepseek/deepseek-chat'],
  selectedSummaryModels: [],
  selectedVisionModel: null,
  selectedAgentModel: null,
  search: { enabled: false, provider: 'tavily', tavilyApiKey: '' },
  engine: {
    enabled: true,
    priority: 'local_ocs_ai',
    autoSaveToBank: true,
    defaultFolderId: 0,
    enableSameQuestionCheck: true,
    enableVisionForImages: true,
    modelTimeout: 45,
    modelRetryCount: 2,
    localServerEnabled: false,
    localServerPort: 3005,
    localServerToken: '',
  },
};

function setupDefaultMocks(configOverride = mockConfig) {
  vi.spyOn(aiApi, 'getConfig').mockResolvedValue({
    config: configOverride,
    searchProviders: [{ id: 'tavily', name: 'Tavily', keyField: 'tavilyApiKey' }],
    server: { running: false, port: 3005, url: 'http://127.0.0.1:3005/query', ocsConfigJson: '[]' },
  });
  vi.spyOn(aiApi, 'getStats').mockResolvedValue({
    totalQuestions: 12,
    aiQuestions: 8,
    pendingCorrections: 1,
    folderCount: 2,
    subjectCount: 1,
    knowledgeNodeCount: 5,
    practiceTotal: 20,
    todayRequests: 4,
    dailyCounts: [{ day: '2026-11-22', count: 4 }],
  });
  vi.spyOn(aiApi, 'listLogs').mockResolvedValue({ items: [] });
  vi.spyOn(aiApi, 'listFolders').mockResolvedValue({
    items: [{ id: 0, name: '默认文件夹', parentId: 0, questionCount: 12 }],
  });
  vi.spyOn(aiApi, 'listQuestions').mockResolvedValue({
    items: [
      {
        id: 1,
        question: '凸轮机构中从动件运动规律取决于？',
        options: 'A. 压力角\nB. 传动角',
        questionType: 'single',
        answer: '传动角',
        explanation: '',
        folderId: 0,
        folderName: '默认文件夹',
        isAi: true,
        isPendingCorrection: false,
        mastery: 1,
      },
    ],
    total: 1,
    page: 1,
    pageSize: 30,
  });
  vi.spyOn(aiApi, 'getPracticeQueue').mockResolvedValue({ items: [] });
  vi.spyOn(aiApi, 'getPracticeHistory').mockResolvedValue({ total: 0, correct: 0, accuracy: 0, items: [] });
  vi.spyOn(aiApi, 'listSubjects').mockResolvedValue({ items: [] });
  vi.spyOn(aiApi, 'listAgentSessions').mockResolvedValue({ items: [] });
}

describe('AIWorkspace', () => {
  it('renders dashboard and switches between all AI modules', async () => {
    setupDefaultMocks();
    const onBack = vi.fn();
    render(<AIWorkspace onBack={onBack} />);

    expect(await screen.findByText('分层答题模型调度')).toBeTruthy();
    expect(screen.getByText('在线查题测试（完整管线）')).toBeTruthy();
    // Unconfigured models are collapsed by default instead of flooding the model picker
    expect(screen.getByText(/显示未配置 Key 的平台模型 \(1\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '本地题库管理' }));
    expect(await screen.findByText('凸轮机构中从动件运动规律取决于？')).toBeTruthy();
    // Displays localized Chinese question type badge instead of raw "single"
    expect(screen.getAllByText('单选题').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: '智能刷题练习' }));
    expect(await screen.findByText(/当前筛选条件下没有可练习的题目/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '知识图谱复习' }));
    expect(await screen.findByText('选择或新建一个学科')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'AI 助教对话' }));
    expect(await screen.findByText('AI 学习助教')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '模型与搜题设置' }));
    expect(await screen.findByText('AI 供应商、联网搜题与协同引擎设置')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /返回超星学习通/ }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('navigates from dashboard pending KPI card directly to pending questions and requires delete confirmation', async () => {
    setupDefaultMocks();
    const listSpy = vi.spyOn(aiApi, 'listQuestions');
    const delSpy = vi.spyOn(aiApi, 'deleteQuestions').mockResolvedValue({ deleted: 1 });

    render(<AIWorkspace onBack={vi.fn()} />);
    expect(await screen.findByText('待修正错题')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /待修正错题/ }));
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith(expect.objectContaining({ pendingOnly: true }));
    });

    // Clicking delete icon opens confirmation modal instead of immediately deleting
    fireEvent.click(screen.getByTitle('删除题目'));
    expect(await screen.findByText('确认删除题目')).toBeTruthy();
    expect(delSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(delSpy).toHaveBeenCalledWith([1]);
    });
  });

  it('supports practice keyboard selection, submission feedback, and settings sub-tabs with dirty state', async () => {
    setupDefaultMocks();
    vi.spyOn(aiApi, 'getPracticeQueue').mockResolvedValue({
      items: [
        {
          id: 10,
          question: 'TCP 属于哪一层协议？',
          options: 'A. 网络层\nB. 传输层',
          questionType: 'single',
          answer: '传输层',
          explanation: 'TCP 位于传输层。',
          folderName: '默认文件夹',
          mastery: 0,
          wrongCount: 0,
        },
      ],
    });
    const submitSpy = vi.spyOn(aiApi, 'submitPractice').mockResolvedValue({
      isCorrect: true,
      correctAnswer: '传输层',
      explanation: 'TCP 位于传输层。',
    });

    render(<AIWorkspace onBack={vi.fn()} initialTab="practice" />);
    expect(await screen.findByText('TCP 属于哪一层协议？')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'b' });
    fireEvent.keyDown(window, { key: 'Enter' });

    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith({ questionId: 10, userAnswer: '传输层' });
    });
    expect(await screen.findByText(/回答正确/)).toBeTruthy();

    // Switch to settings, verify sub-tabs and dirty/discard state
    fireEvent.click(screen.getByRole('button', { name: '模型与搜题设置' }));
    expect(await screen.findByText('AI 供应商与模型')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '双题库与协同引擎' }));
    expect(await screen.findByText('双题库协同与高级引擎策略')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /仅本地 SQLite \+ 内置 AI/ }));
    expect(await screen.findByText('有未保存修改')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '还原修改' }));
    await waitFor(() => {
      expect(screen.queryByText('有未保存修改')).toBeNull();
    });
  });

  it('keeps practice progress across tab switches, opens slide-over quick tutor, and supports in-place correction', async () => {
    setupDefaultMocks();
    vi.spyOn(aiApi, 'getPracticeQueue').mockResolvedValue({
      items: [
        {
          id: 10,
          question: 'TCP 属于哪一层协议？',
          options: 'A. 网络层\nB. 传输层',
          questionType: 'single',
          answer: '传输层',
          explanation: 'TCP 位于传输层。',
          folderName: '默认文件夹',
          mastery: 0,
          wrongCount: 0,
        },
        {
          id: 11,
          question: 'HTTP 默认端口是？',
          options: 'A. 80\nB. 443',
          questionType: 'single',
          answer: '80',
          explanation: '',
          folderName: '默认文件夹',
          mastery: 0,
          wrongCount: 0,
        },
      ],
    });
    vi.spyOn(aiApi, 'submitPractice').mockResolvedValue({
      isCorrect: true,
      correctAnswer: '传输层',
      explanation: 'TCP 位于传输层。',
    });
    const chatSpy = vi.spyOn(aiApi, 'chatWithAgent').mockResolvedValue({
      session: {
        id: 'sess-1',
        title: '快捷辅导',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'HTTP 默认使用 80 端口。', modelName: 'DeepSeek' },
        ],
      },
    });
    const correctionSpy = vi.spyOn(aiApi, 'setCorrection').mockResolvedValue({ ok: true });

    render(<AIWorkspace onBack={vi.fn()} initialTab="practice" />);
    expect(await screen.findByText('TCP 属于哪一层协议？')).toBeTruthy();

    // Answer Q1 and advance to Q2
    fireEvent.keyDown(window, { key: 'b' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(await screen.findByText(/回答正确/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /下一题/ }));
    expect(await screen.findByText('HTTP 默认端口是？')).toBeTruthy();

    // Summon slide-over Quick Tutor Drawer without leaving Practice
    fireEvent.click(screen.getByRole('button', { name: /问 AI 助教/ }));
    expect(await screen.findByRole('dialog', { name: '快捷 AI 助教' })).toBeTruthy();
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText('HTTP 默认使用 80 端口。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭快捷助教' }));

    // In-place answer correction right inside PracticeTab
    fireEvent.click(screen.getByRole('button', { name: /原地修正答案/ }));
    const ansInput = screen.getByPlaceholderText('输入修正后的标准答案...');
    fireEvent.change(ansInput, { target: { value: '80 端口' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修正' }));
    await waitFor(() => {
      expect(correctionSpy).toHaveBeenCalledWith(expect.objectContaining({
        id: 11,
        pending: false,
        answer: '80 端口',
      }));
    });

    // Switch to QuestionBank and back to Practice: Q2 & score must still be preserved!
    fireEvent.click(screen.getByRole('button', { name: '本地题库管理' }));
    expect(await screen.findByText('凸轮机构中从动件运动规律取决于？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '智能刷题练习' }));
    expect(screen.getByText('HTTP 默认端口是？')).toBeTruthy();
    expect(screen.getByText('第 2 / 2 题')).toBeTruthy();
  });

  it('preserves unsaved platform edits across platform switches and supports in-place role toggles in settings', async () => {
    setupDefaultMocks();
    const saveSpy = vi.spyOn(aiApi, 'saveConfig').mockResolvedValue({
      config: mockConfig,
      server: { running: false, port: 3005, url: 'http://127.0.0.1:3005/query', ocsConfigJson: '[]' },
    });

    render(<AIWorkspace onBack={vi.fn()} initialTab="settings" />);
    expect(await screen.findByText('AI 供应商、联网搜题与协同引擎设置')).toBeTruthy();

    // Edit DeepSeek API key then switch to OpenAI: unsaved draft must NOT be wiped
    const keyInput = screen.getByPlaceholderText('输入该平台的 API Key（如 sk-...）');
    fireEvent.change(keyInput, { target: { value: 'sk-new-deepseek' } });
    expect(await screen.findByText('有未保存修改')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
    expect(screen.getByText('有未保存修改')).toBeTruthy();

    // Assign GPT-4o as Agent model right on the model row
    fireEvent.click(screen.getByRole('button', { name: '助教' }));

    // Switching to another tab shows global unsaved-settings reminder pill
    fireEvent.click(screen.getByRole('button', { name: '控制台与查题' }));
    expect(await screen.findByRole('button', { name: '有未保存设置' })).toBeTruthy();

    // Jump back and save
    fireEvent.click(screen.getByRole('button', { name: '有未保存设置' }));
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({
        config: expect.objectContaining({
          selectedAgentModel: 'openai/gpt-4o',
        }),
      }));
    });
  });

  it('jumps directly from QuestionBank folder to Practice and supports inline pending quick-fix', async () => {
    setupDefaultMocks();
    vi.spyOn(aiApi, 'listFolders').mockResolvedValue({
      items: [
        { id: 0, name: '默认文件夹', parentId: 0, questionCount: 5 },
        { id: 2, name: '计算机网络', parentId: 0, questionCount: 3 },
      ],
    });
    vi.spyOn(aiApi, 'listQuestions').mockResolvedValue({
      items: [
        {
          id: 99,
          question: 'OSI 模型有几层？',
          options: '',
          questionType: 'short',
          answer: '6层',
          explanation: '',
          folderId: 2,
          folderName: '计算机网络',
          isAi: true,
          isPendingCorrection: true,
          mastery: 0,
        },
      ],
      total: 1,
      page: 1,
      pageSize: 30,
    });
    const fixSpy = vi.spyOn(aiApi, 'setCorrection').mockResolvedValue({ ok: true });
    const practiceSpy = vi.spyOn(aiApi, 'getPracticeQueue').mockResolvedValue({ items: [] });

    render(<AIWorkspace onBack={vi.fn()} initialTab="questions" />);
    expect(await screen.findByText('OSI 模型有几层？')).toBeTruthy();

    // Inline quick-fix pending question without opening edit modal
    fireEvent.click(screen.getByRole('button', { name: /原地速改答案/ }));
    const fixInput = screen.getByPlaceholderText(/输入修正后的标准答案/);
    fireEvent.change(fixInput, { target: { value: '7层' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并解除待修正' }));
    await waitFor(() => {
      expect(fixSpy).toHaveBeenCalledWith({ id: 99, pending: false, answer: '7层' });
    });

    // Select folder "计算机网络" and click "刷当前目录"
    fireEvent.click(screen.getByRole('button', { name: '计算机网络' }));
    fireEvent.click(screen.getByRole('button', { name: /刷当前目录/ }));
    await waitFor(() => {
      expect(practiceSpy).toHaveBeenCalledWith(expect.objectContaining({ folderId: 2, mode: 'smart' }));
    });
  });

  it('omits header quick tutor button, subtitle, and local OCS server card, and supports Chaoxing Agent tool calls in QuickTutorDrawer', async () => {
    setupDefaultMocks();
    const onAgentEffects = vi.fn();
    const onViewProgress = vi.fn();
    const onAiEngineChange = vi.fn();
    const chatSpy = vi.spyOn(aiApi, 'chatWithAgent').mockResolvedValue({
      session: {
        id: 'sess-agent',
        title: '帮我刷高数',
        messages: [
          { role: 'user', content: '帮我获取当前学习通账号的所有课程列表' },
          {
            role: 'assistant',
            content: '已为您启动《高等数学》自动刷课任务。',
            modelName: 'DeepSeek Chat',
            toolCalls: [
              { id: 'c1', name: 'chaoxing_list_courses', label: '获取学习通课程列表', ok: true, summary: '获取到 2 门课程', durationMs: 120 },
              { id: 'c2', name: 'chaoxing_start_study', label: '启动学习通自动刷课', ok: true, summary: '已启动刷课任务（1 门课，1.5x）', durationMs: 85 },
            ],
          },
        ],
      },
      uiEffects: [{ type: 'task_started', taskId: 'task-999', taskType: 'study' }],
    });
    const saveSpy = vi.spyOn(aiApi, 'saveConfig').mockResolvedValue({
      config: {
        ...mockConfig,
        engine: { ...mockConfig.engine, enabled: false, priority: 'local_ai_only' },
      },
      server: { running: false, port: 3005, url: 'http://127.0.0.1:3005/query', ocsConfigJson: '[]' },
    });

    const chaoxingContext = {
      userInfo: { username: '13800138000', password: '', use_cookies: true },
      activeTaskId: null,
      taskStatus: null,
    };

    render(
      <AIWorkspace
        onBack={vi.fn()}
        chaoxingContext={chaoxingContext}
        onAgentEffects={onAgentEffects}
        onAiEngineChange={onAiEngineChange}
        onViewProgress={onViewProgress}
      />
    );

    expect(await screen.findByText('分层答题模型调度')).toBeTruthy();
    expect(screen.queryByText('本地 OCS 题库服务')).toBeNull();
    expect(screen.queryByText('复制 OCS 配置')).toBeNull();
    expect(screen.queryByRole('button', { name: /快捷助教/ })).toBeNull();
    expect(screen.queryByText(/多模型并发答题 · 本地 SQLite 题库/)).toBeNull();

    // Saving engine settings inside AIWorkspace notifies parent so outer toggle stays in sync
    fireEvent.click(screen.getByRole('button', { name: '模型与搜题设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '双题库与协同引擎' }));
    fireEvent.click(screen.getByRole('button', { name: /仅本地 SQLite \+ 内置 AI/ }));
    fireEvent.click(screen.getByRole('button', { name: /保存全部设置/ }));
    await waitFor(() => {
      expect(saveSpy).toHaveBeenCalled();
      expect(onAiEngineChange).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false, priority: 'local_ai_only' })
      );
    });

    // QuickTutorDrawer still supports Chaoxing Agent tool calls
    cleanup();
    render(
      <QuickTutorDrawer
        open
        config={mockConfig}
        chaoxingContext={chaoxingContext}
        onAgentEffects={onAgentEffects}
        onViewProgress={onViewProgress}
        onClose={vi.fn()}
      />
    );
    expect(await screen.findByRole('dialog', { name: '快捷 AI 助教' })).toBeTruthy();
    expect(screen.getByText('Agent 已连学习通')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看我的学习通课程' }));
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          enableTools: true,
          chaoxing: expect.objectContaining({ username: '13800138000', use_cookies: true }),
        }),
        expect.any(Object)
      );
    });

    expect(await screen.findByText('Agent 已执行 2 项操作')).toBeTruthy();
    expect(onAgentEffects).toHaveBeenCalledWith([{ type: 'task_started', taskId: 'task-999', taskType: 'study' }]);

    fireEvent.click(screen.getByRole('button', { name: /查看任务进度/ }));
    expect(onViewProgress).toHaveBeenCalledOnce();
  });

  it('supports live Agent progress, cancellation, inline model switching, regenerate, session rename, and markdown tables', async () => {
    setupDefaultMocks();
    vi.spyOn(aiApi, 'listAgentSessions').mockResolvedValue({
      items: [
        {
          id: 'sess-live',
          title: '原始标题',
          messages: [],
        },
      ],
    });
    const renameSpy = vi.spyOn(aiApi, 'renameAgentSession').mockResolvedValue({
      id: 'sess-live',
      title: '高等数学复习',
      messages: [],
    });

    let resolveChat;
    const chatSpy = vi.spyOn(aiApi, 'chatWithAgent').mockImplementation((params, opts) => {
      if (params.regenerate) {
        return Promise.resolve({
          session: {
            id: 'sess-live',
            title: '高等数学复习',
            messages: [
              { role: 'user', content: '查一下课程表' },
              {
                role: 'assistant',
                content: '| 课程 | 进度 |\n| --- | --- |\n| 高等数学 | 80% |',
                modelName: 'DeepSeek Chat',
                durationMs: 420,
              },
            ],
          },
          uiEffects: [],
        });
      }
      opts?.onProgress?.({
        runId: 'run-1',
        status: 'running',
        phase: 'running_tools',
        step: 2,
        maxSteps: 8,
        elapsedMs: 1200,
        activeTools: [{ id: 'a1', name: 'chaoxing_list_courses', label: '获取学习通课程列表' }],
        toolCalls: [],
      });
      return new Promise((resolve) => {
        resolveChat = resolve;
      });
    });

    render(<AIWorkspace onBack={vi.fn()} initialTab="agent" />);
    expect(await screen.findByText('原始标题')).toBeTruthy();

    // Rename session inline
    fireEvent.click(screen.getByTitle('重命名对话'));
    const titleInput = screen.getByDisplayValue('原始标题');
    fireEvent.change(titleInput, { target: { value: '高等数学复习' } });
    fireEvent.keyDown(titleInput, { key: 'Enter' });
    await waitFor(() => {
      expect(renameSpy).toHaveBeenCalledWith('sess-live', '高等数学复习');
    });

    // Pick model override
    const modelSelect = screen.getByLabelText('选择助教模型');
    fireEvent.change(modelSelect, { target: { value: 'deepseek/deepseek-chat' } });

    // Send message and verify live progress card appears
    const textarea = screen.getByPlaceholderText(/输入题目/);
    fireEvent.change(textarea, { target: { value: '查一下课程表' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText(/正在执行工具：获取学习通课程列表/)).toBeTruthy();
    expect(screen.getByText('第 2/8 步')).toBeTruthy();

    // Resolve first response with Markdown table
    resolveChat({
      session: {
        id: 'sess-live',
        title: '高等数学复习',
        messages: [
          { role: 'user', content: '查一下课程表' },
          {
            role: 'assistant',
            content: '| 课程 | 进度 |\n| --- | --- |\n| 高等数学 | 75% |',
            modelName: 'DeepSeek Chat',
            durationMs: 500,
          },
        ],
      },
      uiEffects: [],
    });

    expect(await screen.findByText('75%')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(chatSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-live',
        message: '查一下课程表',
        modelId: 'deepseek/deepseek-chat',
      }),
      expect.objectContaining({
        onProgress: expect.any(Function),
        signal: expect.any(AbortSignal),
      })
    );

    // Click regenerate and verify updated reply
    fireEvent.click(screen.getByRole('button', { name: /重新生成/ }));
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-live',
          regenerate: true,
        }),
        expect.any(Object)
      );
    });
    expect(await screen.findByText('80%')).toBeTruthy();
  });

  it('displays accumulated token usage and supports model selection, navigation, and fallback toast in QuickTutorDrawer', async () => {
    setupDefaultMocks();
    const onNavigate = vi.fn();
    vi.spyOn(aiApi, 'chatWithAgent').mockResolvedValue({
      session: {
        id: 'sess-tok',
        title: '快捷辅导',
        messages: [
          { role: 'user', content: '查一下知识图谱' },
          {
            role: 'assistant',
            content: '已为你查询《计算机网络》图谱。',
            modelName: 'DeepSeek Chat',
            durationMs: 320,
            usage: { promptTokens: 840, completionTokens: 400, totalTokens: 1240 },
            toolCalls: [
              { id: 't1', name: 'ai_get_knowledge_graph', label: '查询学科知识图谱', ok: true, summary: '《计网》共 5 个知识点' },
            ],
          },
        ],
      },
      uiEffects: [],
    });
    vi.spyOn(aiApi, 'saveQuestion').mockResolvedValue({ id: 101 });

    render(
      <QuickTutorDrawer
        open
        config={mockConfig}
        chaoxingContext={{ userInfo: { username: '13800138000', use_cookies: true } }}
        onNavigate={onNavigate}
        onClose={vi.fn()}
      />
    );

    const modelSelect = await screen.findByLabelText('快捷切换模型');
    fireEvent.change(modelSelect, { target: { value: 'deepseek/deepseek-chat' } });

    fireEvent.click(screen.getByRole('button', { name: '查看我的学习通课程' }));
    expect(await screen.findByText(/1,240 tokens/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看图谱' }));
    expect(onNavigate).toHaveBeenCalledWith('study');

    // Clicking 存题库 opens structured QuestionEditorModal, and saving renders local fallback toast
    fireEvent.click(screen.getByRole('button', { name: /存题库/ }));
    expect(await screen.findByText('新增题目')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
    expect(await screen.findByText(/已将题目结构化保存到本地题库/)).toBeTruthy();
  });

  it('supports live streaming text/reasoning, high-risk approval card, and pasted image attachments', async () => {
    setupDefaultMocks();
    const approveSpy = vi.spyOn(aiApi, 'approveAgentAction').mockResolvedValue({ status: 'running' });

    let resolveChat;
    let capturedOnProgress;
    const chatSpy = vi.spyOn(aiApi, 'chatWithAgent').mockImplementation((_params, opts) => {
      capturedOnProgress = opts?.onProgress;
      opts?.onProgress?.({
        runId: 'run-p2',
        status: 'running',
        phase: 'waiting_approval',
        step: 1,
        maxSteps: 8,
        elapsedMs: 600,
        streamReasoning: '正在分析课程参数与自动关机风险',
        streamContent: '已检测到目标课程 **高等数学**。',
        pendingApproval: {
          approvalId: 'ap-1',
          toolName: 'chaoxing_start_study',
          label: '启动学习通自动刷课',
          title: '启动学习通自动刷课（含自动关机）',
          risk: 'high',
          details: ['目标课程：高等数学', '高危提示：任务完成后将自动关闭电脑'],
        },
        activeTools: [{ id: 't1', name: 'chaoxing_start_study', label: '启动学习通自动刷课' }],
        toolCalls: [],
      });
      return new Promise((resolve) => {
        resolveChat = resolve;
      });
    });

    render(<AIWorkspace onBack={vi.fn()} initialTab="agent" />);
    const textarea = await screen.findByPlaceholderText(/粘贴截图/);

    // Paste a PNG image into the composer
    const fakePng = new File([new Uint8Array([137, 80, 78, 71])], 'question.png', { type: 'image/png' });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => fakePng }],
        files: [fakePng],
      },
    });

    expect(await screen.findByText(/已附带 1\/3 张截图/)).toBeTruthy();

    fireEvent.change(textarea, { target: { value: '帮我解这道图题并刷高数' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    // Attachment strip is cleared on send, payload contains data:image/png;base64,...
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '帮我解这道图题并刷高数',
          images: [expect.stringMatching(/^data:image\/png;base64,/)],
        }),
        expect.any(Object)
      );
    });
    expect(screen.queryByText(/已附带 1\/3 张截图/)).toBeNull();

    // Live streaming content, thinking stream, and high-risk approval card all render
    expect(await screen.findByRole('alertdialog', { name: '高风险操作二次确认' })).toBeTruthy();
    expect(screen.getByText(/高危提示：任务完成后将自动关闭电脑/)).toBeTruthy();
    expect(screen.getByText('实时深度思考流')).toBeTruthy();
    expect(screen.getByText(/已检测到目标课程/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() => {
      expect(approveSpy).toHaveBeenCalledWith('run-p2', 'ap-1', false);
    });

    capturedOnProgress?.({
      runId: 'run-p2',
      status: 'running',
      phase: 'streaming',
      step: 2,
      maxSteps: 8,
      streamContent: '已按你的要求取消自动关机刷课。',
      streamReasoning: '',
      activeTools: [],
      toolCalls: [],
    });
    expect(await screen.findByText('已按你的要求取消自动关机刷课。')).toBeTruthy();

    resolveChat({
      session: {
        id: 'sess-p2',
        title: '帮我解这道图题并刷高数',
        messages: [
          { role: 'user', content: '帮我解这道图题并刷高数', imageCount: 1 },
          { role: 'assistant', content: '已按你的要求取消自动关机刷课。', modelName: 'DeepSeek Chat' },
        ],
      },
      uiEffects: [],
    });
    expect(await screen.findByText(/附带 1 张题目截图/)).toBeTruthy();
  });

  it('supports Phase 4 full-text session search, slash commands, rich tool cards, edit-resend, delete, structured save modal, and markdown export', async () => {
    setupDefaultMocks();
    vi.spyOn(aiApi, 'listAgentSessions').mockResolvedValue({
      items: [
        {
          id: 'sess-alpha',
          title: '计算机网络复习',
          summary: '已复习物理层与数据链路层。',
          messages: [
            { role: 'user', content: '什么是 TCP 三次握手？\nA. 建立连接\nB. 断开连接' },
            {
              role: 'assistant',
              content: '**参考答案**：A\n**解析**：TCP 通过三次握手建立可靠连接。',
              modelName: 'DeepSeek Chat',
              toolCalls: [
                {
                  id: 'ov-1',
                  name: 'ai_get_study_overview',
                  label: '读取学习总览与到期复习',
                  ok: true,
                  summary: '12 题 · 1 学科 · 1 个待复习知识点',
                  resultPreview: JSON.stringify({
                    ok: true,
                    dueNodes: [{ nodeId: 77, subjectName: '计算机网络', name: 'TCP 拥塞控制', retentionPct: 45 }],
                  }),
                },
                {
                  id: 'cs-1',
                  name: 'chaoxing_list_courses',
                  label: '获取学习通课程列表',
                  ok: true,
                  summary: '获取到 1 门课程',
                  resultPreview: JSON.stringify({
                    ok: true,
                    courses: [{ courseId: 'c-900', title: '计算机网络原理', teacher: '王老师' }],
                  }),
                },
              ],
            },
          ],
        },
        {
          id: 'sess-beta',
          title: '高等数学笔记',
          messages: [
            { role: 'user', content: '洛必达法则适用条件是什么？' },
            { role: 'assistant', content: '需要满足 0/0 或 ∞/∞ 型未定式。', modelName: 'DeepSeek Chat' },
          ],
        },
      ],
    });
    const reviewSpy = vi.spyOn(aiApi, 'reviewGraphNode').mockResolvedValue({ mastery: 2 });
    const saveQuestionSpy = vi.spyOn(aiApi, 'saveQuestion').mockResolvedValue({ id: 501 });
    const deleteMsgSpy = vi.spyOn(aiApi, 'deleteAgentMessage').mockResolvedValue({
      id: 'sess-alpha',
      title: '计算机网络复习',
      messages: [],
    });
    const chatSpy = vi.spyOn(aiApi, 'chatWithAgent').mockResolvedValue({
      session: {
        id: 'sess-alpha',
        title: '计算机网络复习',
        messages: [
          { role: 'user', content: '修改后的提问' },
          { role: 'assistant', content: '已按修改后的问题回复。', modelName: 'DeepSeek Chat' },
        ],
      },
      uiEffects: [],
    });

    render(<AIWorkspace onBack={vi.fn()} initialTab="agent" />);
    expect(await screen.findByText('已自动压缩早期对话学习背景摘要')).toBeTruthy();

    // 1) Rich tool cards: due-node quick review + collapsible course table
    expect(screen.getByText('TCP 拥塞控制')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '熟练' }));
    await waitFor(() => {
      expect(reviewSpy).toHaveBeenCalledWith(77, 'good');
    });
    expect(await screen.findByText(/已打卡（熟练）/)).toBeTruthy();
    expect(screen.getByText('快捷查看课程表（1 门）')).toBeTruthy();

    // 2) Full-text session search matches message body (not just title)
    const searchInput = screen.getByPlaceholderText('全文搜索历史对话...');
    fireEvent.change(searchInput, { target: { value: '洛必达' } });
    expect(screen.getByText('高等数学笔记')).toBeTruthy();
    expect(screen.getByText('命中 1 处')).toBeTruthy();
    expect(screen.queryByText('计算机网络复习')).toBeNull();
    fireEvent.change(searchInput, { target: { value: '' } });

    // 3) Structured Save to Bank opens QuestionEditorModal with parsed answer & explanation
    fireEvent.click(screen.getByRole('button', { name: /存入题库/ }));
    expect(await screen.findByText('新增题目')).toBeTruthy();
    expect(screen.getByDisplayValue('A')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存题目' }));
    await waitFor(() => {
      expect(saveQuestionSpy).toHaveBeenCalledWith(expect.objectContaining({
        answer: 'A',
        questionType: 'single',
      }));
    });

    // 4) Markdown note export button works cleanly
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-md');
    URL.revokeObjectURL = vi.fn();
    try {
      fireEvent.click(screen.getByTitle('导出当前会话为 Markdown 学习笔记'));
      expect(await screen.findByText(/已导出为 Markdown 学习笔记/)).toBeTruthy();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    // 5) Slash command popup appears when typing "/" and executes on click
    const textarea = screen.getByPlaceholderText(/快捷指令/);
    fireEvent.change(textarea, { target: { value: '/rev' } });
    const slashOption = await screen.findByRole('option', { name: /\/review/ });
    fireEvent.click(slashOption);
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('艾宾浩斯复习计划'),
        }),
        expect.any(Object)
      );
    });

    // 6) Inline edit & resend user message passes truncateFromIndex: 0
    fireEvent.click(screen.getByTitle('编辑并重新提问（将截断后续回复）'));
    const editBox = screen.getByDisplayValue('修改后的提问');
    fireEvent.change(editBox, { target: { value: '再改一次提问' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并重发' }));
    await waitFor(() => {
      expect(chatSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '再改一次提问',
          truncateFromIndex: 0,
        }),
        expect.any(Object)
      );
    });

    // 7) Delete single Q&A pair calls aiApi.deleteAgentMessage
    fireEvent.click(screen.getByTitle('删除此条问答'));
    await waitFor(() => {
      expect(deleteMsgSpy).toHaveBeenCalledWith('sess-alpha', 0);
    });
  });
});
