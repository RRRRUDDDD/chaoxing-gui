import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { createAppQueryClient, queryKeys } from '../../app/queryClient';
import { useTaskStore, useUiStore } from '../../stores';
import { QuickTutorPanel } from './QuickTutorPanel';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    listAgentSessions: vi.fn(),
    listSubjects: vi.fn(),
    getConfig: vi.fn(),
    listFolders: vi.fn(),
    chatWithAgent: vi.fn(),
    approveAgentAction: vi.fn(),
    createAgentSession: vi.fn(),
    saveQuestion: vi.fn(),
  },
}));

function renderPanel(qc) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <QuickTutorPanel />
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
  useTaskStore.getState().reset?.();

  aiApi.listAgentSessions.mockResolvedValue({
    items: [
      { id: 'sess-1', title: '操作系统辅导', messages: [] },
    ],
  });
  aiApi.listSubjects.mockResolvedValue({ items: [] });
  aiApi.getConfig.mockResolvedValue({
    config: {
      platforms: [
        {
          id: 'deepseek',
          displayName: 'DeepSeek',
          apiKey: 'sk-test',
          enabled: true,
          models: [{ id: 'deepseek/deepseek-flash', displayName: 'DeepSeek Flash', enabled: true }],
        },
      ],
    },
  });
  aiApi.listFolders.mockResolvedValue({ items: [{ id: 0, name: '默认文件夹' }] });
  aiApi.chatWithAgent.mockReset();
  aiApi.approveAgentAction.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('QuickTutorPanel', () => {
  it('mounts and removes NotebookLM source chips and consumes prefillPrompt', async () => {
    const qc = createAppQueryClient();
    useUiStore.getState().openCopilot({
      sourceChips: [
        { id: 'quiz:q1', type: 'question', label: '核验题目 · 第 1 题' },
      ],
      prefillPrompt: '请帮我核验第 1 题的解析',
    });

    renderPanel(qc);

    expect(await screen.findByText('核验题目 · 第 1 题')).toBeTruthy();

    const textarea = screen.getByLabelText('输入给 AI 助手的问题或指令');
    await waitFor(() => {
      expect(textarea.value).toBe('请帮我核验第 1 题的解析');
    });

    fireEvent.click(screen.getByRole('button', { name: '移除来源 核验题目 · 第 1 题' }));

    await waitFor(() => {
      expect(screen.queryByText('核验题目 · 第 1 题')).toBeNull();
    });
    expect(useUiStore.getState().copilotContext.sourceChips).toHaveLength(0);
  });

  it('renders HighRiskApprovalCard during waiting_approval and dispatches approveAgentAction', async () => {
    const qc = createAppQueryClient();
    useUiStore.getState().openCopilot({ prefillPrompt: '停止当前刷课任务' });

    let resolveChat;
    aiApi.chatWithAgent.mockImplementation((_params, opts) => new Promise((resolve) => {
      resolveChat = resolve;
      opts?.onProgress?.({
        runId: 'run-77',
        step: 2,
        maxSteps: 8,
        phase: 'waiting_approval',
        pendingApproval: {
          approvalId: 'appr-1',
          risk: 'high',
          title: '确认停止当前学习通任务',
          details: ['将立即中断正在执行的刷课任务'],
        },
        activeTools: [{ id: 't1', name: 'chaoxing_stop_task', label: '停止刷课任务' }],
        toolCalls: [],
      });
    }));
    aiApi.approveAgentAction.mockResolvedValue({ ok: true });

    renderPanel(qc);

    const textarea = await screen.findByLabelText('输入给 AI 助手的问题或指令');
    await waitFor(() => expect(textarea.value).toBe('停止当前刷课任务'));

    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    const dialog = await screen.findByRole('alertdialog', { name: '高风险操作二次确认' });
    expect(dialog).toBeTruthy();
    expect(screen.getByText('将立即中断正在执行的刷课任务')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '允许执行' }));

    await waitFor(() => {
      expect(aiApi.approveAgentAction).toHaveBeenCalledWith('run-77', 'appr-1', true);
    });

    await act(async () => {
      resolveChat({
        session: {
          id: 'sess-1',
          title: '操作系统辅导',
          messages: [
            { role: 'user', content: '停止当前刷课任务' },
            { role: 'assistant', content: '已停止当前学习通任务。', modelName: 'DeepSeek Flash' },
          ],
        },
        uiEffects: [],
      });
    });

    expect(await screen.findByText('已停止当前学习通任务。')).toBeTruthy();
  });

  it('triggers applyAgentEffects to invalidate TanStack Query keys and attach task on agent effects', async () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    const attachTaskSpy = vi.spyOn(useTaskStore.getState(), 'attachTask');

    useUiStore.getState().openCopilot({ prefillPrompt: '帮我保存错题并开始刷课' });

    aiApi.chatWithAgent.mockResolvedValue({
      session: {
        id: 'sess-1',
        title: '操作系统辅导',
        messages: [
          { role: 'user', content: '帮我保存错题并开始刷课' },
          { role: 'assistant', content: '已完成保存并启动任务。', modelName: 'DeepSeek Flash' },
        ],
      },
      uiEffects: [
        { type: 'bank_changed' },
        { type: 'task_started', taskId: 'task-888', taskType: 'study', message: '已启动学习任务' },
      ],
    });

    renderPanel(qc);

    const textarea = await screen.findByLabelText('输入给 AI 助手的问题或指令');
    await waitFor(() => expect(textarea.value).toBe('帮我保存错题并开始刷课'));

    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('已完成保存并启动任务。')).toBeTruthy();

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiQuestions });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiFolders });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    expect(attachTaskSpy).toHaveBeenCalledWith('task-888', expect.objectContaining({ taskType: 'study' }));
  });

  it('isolates streaming progress by sendingSessionId and does not snap back when switching sessions', async () => {
    const qc = createAppQueryClient();
    aiApi.listAgentSessions.mockResolvedValue({
      items: [
        { id: 'sess-1', title: '操作系统辅导', messages: [{ role: 'user', content: '旧问题1' }] },
        { id: 'sess-2', title: '计算机网络复习', messages: [{ role: 'user', content: 'TCP 握手' }] },
      ],
    });

    let resolveChat;
    aiApi.chatWithAgent.mockImplementation((_params, opts) => new Promise((resolve) => {
      resolveChat = resolve;
      opts?.onProgress?.({
        runId: 'run-iso',
        step: 1,
        maxSteps: 6,
        phase: 'streaming',
        streamContent: '正在生成操作系统答案…',
        activeTools: [],
        toolCalls: [],
      });
    }));

    useUiStore.getState().openCopilot({ prefillPrompt: '解释分页机制' });
    renderPanel(qc);

    const textarea = await screen.findByLabelText('输入给 AI 助手的问题或指令');
    await waitFor(() => expect(textarea.value).toBe('解释分页机制'));
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }));

    expect(await screen.findByText('正在生成操作系统答案…')).toBeTruthy();

    // Switch session to sess-2 via QuickTutorHeader session menu while sess-1 is still streaming
    fireEvent.keyDown(screen.getByRole('button', { name: '操作系统辅导' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /计算机网络复习/ }));

    expect(await screen.findByText('TCP 握手')).toBeTruthy();
    expect(screen.queryByText('正在生成操作系统答案…')).toBeNull();
    expect(screen.queryByText('解释分页机制')).toBeNull();

    // Resolve sess-1 -> updates sess-1 in cache without snapping active view back from sess-2
    await act(async () => {
      resolveChat({
        session: {
          id: 'sess-1',
          title: '操作系统辅导',
          messages: [
            { role: 'user', content: '旧问题1' },
            { role: 'user', content: '解释分页机制' },
            { role: 'assistant', content: '分页机制完成回答。', modelName: 'DeepSeek Flash' },
          ],
        },
        uiEffects: [],
      });
    });

    expect(screen.getByText('TCP 握手')).toBeTruthy();
    expect(screen.queryByText('分页机制完成回答。')).toBeNull();

    // Manually switching back to sess-1 shows the completed response
    fireEvent.keyDown(screen.getByRole('button', { name: '计算机网络复习' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /操作系统辅导/ }));
    expect(await screen.findByText('分页机制完成回答。')).toBeTruthy();
  });
});
