import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, type MemoryRouterProps } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { AppProviders } from '../../app/providers';
import { createAppQueryClient, queryKeys } from '../../app/queryClient';
import { QuestionBankPage, type QuestionBankPageProps } from './QuestionBankPage';
import type { QuestionBankItem, QuestionFolder } from './questionBankConstants';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    listFolders: vi.fn(),
    createFolder: vi.fn(),
    renameFolder: vi.fn(),
    moveFolder: vi.fn(),
    deleteFolder: vi.fn(),
    clearFolder: vi.fn(),
    listQuestions: vi.fn(),
    saveQuestion: vi.fn(),
    deleteQuestions: vi.fn(),
    moveQuestions: vi.fn(),
    setCorrection: vi.fn(),
    importQuestions: vi.fn(),
    exportQuestions: vi.fn(),
    runQuery: vi.fn(),
  },
}));

function RouteEcho({ testId }: { testId: string }) {
  const location = useLocation();
  return <div data-testid={testId}>{JSON.stringify(location.state)}</div>;
}

const sampleFolders: QuestionFolder[] = [
  { id: 0, name: '默认文件夹', parentId: 0, questionCount: 1 },
  { id: 1, name: '计算机网络', parentId: 0, questionCount: 2 },
  { id: 2, name: '操作系统', parentId: 0, questionCount: 1 },
];

const sampleQuestions: QuestionBankItem[] = [
  {
    id: 101,
    question: 'TCP 建立连接需要几次握手？',
    options: 'A. 2次\nB. 3次\nC. 4次',
    questionType: 'single',
    answer: '2次',
    explanation: '',
    folderId: 1,
    folderName: '计算机网络',
    isAi: true,
    isPendingCorrection: true,
    mastery: 1,
    difficulty: 3,
    importance: 3,
  },
  {
    id: 102,
    question: 'HTTP 默认端口号是多少？',
    options: 'A. 21\nB. 80\nC. 443',
    questionType: 'single',
    answer: '80',
    explanation: '',
    folderId: 1,
    folderName: '计算机网络',
    isAi: false,
    isPendingCorrection: false,
    mastery: 3,
    difficulty: 1,
    importance: 1,
  },
];

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }));
  Object.values(aiApi).forEach((fn) => {
    if (typeof fn === 'function' && 'mockReset' in fn) {
      (fn as ReturnType<typeof vi.fn>).mockReset();
    }
  });
  vi.mocked(aiApi.listFolders).mockResolvedValue({ items: sampleFolders });
  vi.mocked(aiApi.listQuestions).mockImplementation(async (params?: { pendingOnly?: boolean }) => {
    if (params?.pendingOnly) {
      const pending = sampleQuestions.filter((q) => q.isPendingCorrection);
      return { items: pending, total: pending.length };
    }
    return { items: sampleQuestions, total: sampleQuestions.length };
  });
  vi.mocked(aiApi.moveFolder).mockResolvedValue({ ok: true });
  vi.mocked(aiApi.clearFolder).mockResolvedValue({ deleted: 2 });
  vi.mocked(aiApi.saveQuestion).mockResolvedValue({ id: 103 });
  vi.mocked(aiApi.setCorrection).mockResolvedValue({ ok: true });
  vi.mocked(aiApi.runQuery).mockResolvedValue({
    answer: '3次',
    modelName: 'DeepSeek-V3',
    elapsedMs: 1200,
    reasoning: 'TCP 建立连接采用三次握手协议。',
    searchResults: [{ title: 'TCP 三次握手' }],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderQuestionBankPage({
  props = {},
  initialEntries = ['/companion/bank'],
}: {
  props?: QuestionBankPageProps;
  initialEntries?: MemoryRouterProps['initialEntries'];
} = {}) {
  const qc = createAppQueryClient();
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
  const view = render(
    <AppProviders queryClient={qc}>
      <MemoryRouter initialEntries={initialEntries} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Routes>
          <Route path="/companion/bank" element={<QuestionBankPage {...props} />} />
          <Route path="/companion/practice" element={<RouteEcho testId="practice-echo" />} />
          <Route path="/companion/graph" element={<RouteEcho testId="graph-echo" />} />
        </Routes>
      </MemoryRouter>
    </AppProviders>,
  );
  return { ...view, queryClient: qc, invalidateSpy };
}

describe('QuestionBankPage', () => {
  it('supports compact filter Popover with active count badge, difficulty/importance filters, and one-click reset', async () => {
    renderQuestionBankPage();

    expect(await screen.findByText('TCP 建立连接需要几次握手？')).toBeTruthy();
    expect(screen.getByText('HTTP 默认端口号是多少？')).toBeTruthy();
    expect(screen.queryByTestId('bank-filter-badge')).toBeNull();

    // Open filter Popover
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));

    fireEvent.change(await screen.findByLabelText('按难度筛选'), { target: { value: '3' } });
    expect(screen.getByTestId('bank-filter-badge').textContent).toBe('1');
    expect(screen.getByText('TCP 建立连接需要几次握手？')).toBeTruthy();
    expect(screen.queryByText('HTTP 默认端口号是多少？')).toBeNull();

    fireEvent.change(screen.getByLabelText('按重要度筛选'), { target: { value: '1' } });
    expect(screen.getByTestId('bank-filter-badge').textContent).toBe('2');

    // One-click reset clears all filters and badge
    fireEvent.click(screen.getByRole('button', { name: /一键重置/ }));
    expect(screen.queryByTestId('bank-filter-badge')).toBeNull();
    expect(screen.getByText('TCP 建立连接需要几次握手？')).toBeTruthy();
    expect(screen.getByText('HTTP 默认端口号是多少？')).toBeTruthy();
  });

  it('triggers folders.move and folders.clear from explicit folder menu with confirmation', async () => {
    renderQuestionBankPage();

    await screen.findByText('TCP 建立连接需要几次握手？');

    // Open explicit ... menu for 计算机网络 -> 移动到…
    const menuTrigger1 = screen.getByRole('button', { name: '目录操作：计算机网络' });
    fireEvent.keyDown(menuTrigger1, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '移动到…' }));

    const targetSelect = await screen.findByLabelText('目标上级目录');
    fireEvent.change(targetSelect, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '确认移动' }));

    await waitFor(() => {
      expect(aiApi.moveFolder).toHaveBeenCalledWith(1, 2);
    });
    await waitFor(() => {
      expect(screen.queryByLabelText('目标上级目录')).toBeNull();
    });

    // Open explicit ... menu for 计算机网络 -> 清空目录题目 -> secondary confirmation
    const menuTrigger2 = screen.getByRole('button', { name: '目录操作：计算机网络' });
    fireEvent.keyDown(menuTrigger2, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '清空目录题目' }));

    expect(await screen.findByText(/清空目录「计算机网络」内全部题目/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认清空' }));

    await waitFor(() => {
      expect(aiApi.clearFolder).toHaveBeenCalledWith(1);
    });
  });

  it('invalidates Provider-injected queryClient caches when saving a question', async () => {
    const { invalidateSpy } = renderQuestionBankPage();

    await screen.findByText('TCP 建立连接需要几次握手？');

    fireEvent.click(screen.getByRole('button', { name: '新增题目' }));
    fireEvent.change(await screen.findByPlaceholderText('输入题目题干...'), {
      target: { value: 'HTTPS 默认端口号是多少？' },
    });
    fireEvent.change(screen.getByPlaceholderText('输入标准答案...'), {
      target: { value: '443' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存题目' }));

    await waitFor(() => {
      expect(aiApi.saveQuestion).toHaveBeenCalledWith(
        expect.objectContaining({
          question: 'HTTPS 默认端口号是多少？',
          answer: '443',
        }),
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiQuestions });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiFolders });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    });
  });

  it('enters correction triage mode, runs AI web verification, and accepts suggestion', async () => {
    const { invalidateSpy } = renderQuestionBankPage();

    const triageBtn = await screen.findByRole('button', { name: /逐题核对 \(1\)/ });
    fireEvent.click(triageBtn);

    expect(await screen.findByText(/逐题核对 · 第 1 \/ 1 题/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'AI 联网复核' }));

    await waitFor(() => {
      expect(aiApi.runQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'TCP 建立连接需要几次握手？',
          allowLocal: false,
          allowAi: true,
        }),
        expect.any(Object),
      );
    });

    expect(await screen.findByText('3次')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '采纳建议并解除待修正' }));

    await waitFor(() => {
      expect(aiApi.setCorrection).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 101,
          pending: false,
          answer: '3次',
        }),
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiQuestions });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    });
  });

  it('applies route state { openTriage, folderId, keyword } and delegates cross-tab navigation to onSwitchTab or /companion/*', async () => {
    const onSwitchTab = vi.fn();
    renderQuestionBankPage({
      props: { embedded: true, onSwitchTab },
      initialEntries: [{ pathname: '/companion/bank', state: { folderId: 1, keyword: 'TCP' } }],
    });

    expect(await screen.findByText('TCP 建立连接需要几次握手？')).toBeTruthy();
    expect((screen.getByLabelText('搜索题库') as HTMLInputElement).value).toBe('TCP');

    fireEvent.click(screen.getByRole('button', { name: /刷当前目录/ }));
    expect(onSwitchTab).toHaveBeenCalledWith('practice', { folderId: 1, mode: 'smart' });

    fireEvent.click(screen.getByRole('button', { name: /生成图谱/ }));
    expect(onSwitchTab).toHaveBeenCalledWith('graph', {
      openGenerate: true,
      folderId: 1,
      folderName: '计算机网络',
    });

    cleanup();

    // Without onSwitchTab: falls back to /companion/practice route with state
    renderQuestionBankPage({
      initialEntries: [{ pathname: '/companion/bank', state: { folderId: 1 } }],
    });
    await screen.findByText('TCP 建立连接需要几次握手？');
    fireEvent.click(screen.getByRole('button', { name: /刷当前目录/ }));
    const echo = await screen.findByTestId('practice-echo');
    expect(JSON.parse(echo.textContent || '{}')).toEqual({ folderId: 1, mode: 'smart' });

    cleanup();

    // Route state { openTriage: true } opens CorrectionTriageView directly
    renderQuestionBankPage({
      initialEntries: [{ pathname: '/companion/bank', state: { openTriage: true } }],
    });
    expect(await screen.findByText(/逐题核对 · 第 1 \/ 1 题/)).toBeTruthy();
  });
});
