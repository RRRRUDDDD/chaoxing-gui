import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { AppProviders } from '../../app/providers';
import { createAppQueryClient, queryKeys } from '../../app/queryClient';
import { PracticePage } from './PracticePage';
import type { PracticeQuestionItem, PracticeSubmitResult } from './practiceHelpers';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    listFolders: vi.fn(),
    getPracticeQueue: vi.fn(),
    submitPractice: vi.fn(),
    explainQuestion: vi.fn(),
    getPracticeHistory: vi.fn(),
    setCorrection: vi.fn(),
    listSubjects: vi.fn(),
    getStudyGraph: vi.fn(),
    linkQuestionNode: vi.fn(),
  },
}));

function GraphRouteEcho() {
  const location = useLocation();
  return <div data-testid="graph-echo">{JSON.stringify(location.state)}</div>;
}

const sampleQueue: PracticeQuestionItem[] = [
  {
    id: 501,
    question: '虚拟内存页面置换算法中，Belady 异常可能出现在哪种算法？',
    options: 'A. FIFO\nB. LRU\nC. OPT',
    questionType: 'single',
    answer: 'FIFO',
    explanation: 'FIFO 算法存在 Belady 异常。',
    folderId: 1,
    folderName: '操作系统',
    mastery: 1,
    wrongCount: 2,
    isPendingCorrection: false,
  },
  {
    id: 502,
    question: '死锁产生的必要条件有四个。',
    options: '',
    questionType: 'judgement',
    answer: '正确',
    explanation: '',
    folderId: 1,
    folderName: '操作系统',
    mastery: 2,
    wrongCount: 0,
    isPendingCorrection: false,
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
  vi.mocked(aiApi.listFolders).mockResolvedValue({ items: [{ id: 1, name: '操作系统', questionCount: 2 }] });
  vi.mocked(aiApi.getPracticeQueue).mockResolvedValue({ items: sampleQueue });
  vi.mocked(aiApi.getPracticeHistory).mockResolvedValue({ total: 5, correct: 4, accuracy: 80, items: [] });
  vi.mocked(aiApi.listSubjects).mockResolvedValue({ items: [{ id: 10, name: '操作系统' }] });
  vi.mocked(aiApi.getStudyGraph).mockResolvedValue({
    subject: { id: 10, name: '操作系统' },
    nodes: [
      { id: 88, name: '页面置换算法', retention: 0.42, questions: [{ id: 501, question: sampleQueue[0].question }] },
      { id: 89, name: '死锁必要条件', retention: 0.8, questions: [] },
    ],
    edges: [],
  });
  vi.mocked(aiApi.submitPractice).mockResolvedValue({
    isCorrect: false,
    correctAnswer: 'FIFO',
    explanation: 'FIFO 算法存在 Belady 异常。',
  });
  vi.mocked(aiApi.explainQuestion).mockResolvedValue({ explanation: 'AI 解析：FIFO 先进先出算法会出现 Belady 异常。' });
  vi.mocked(aiApi.linkQuestionNode).mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PracticePage', () => {
  it('submits wrong option, invalidates Provider-injected queryClient, reveals linked knowledge node chip, and navigates to /companion/graph', async () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/companion/practice']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <Routes>
            <Route path="/companion/practice" element={<PracticePage />} />
            <Route path="/companion/graph" element={<GraphRouteEcho />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();

    // PracticeMobileBar floats above 76px MobileBottomNav (<600px) and docks beside 80px Rail (600~767px)
    const mobileBar = screen.getByTestId('practice-mobile-bar');
    const mobileBarClasses = mobileBar.className.split(/\s+/);
    expect(mobileBarClasses).toContain(
      'bottom-[var(--app-bottom-dock-offset,calc(var(--app-mobile-nav-height,76px)+env(safe-area-inset-bottom,0px)))]',
    );
    expect(mobileBarClasses).toContain('min-[600px]:bottom-0');
    expect(mobileBarClasses).toContain('min-[600px]:left-20');
    expect(mobileBarClasses).not.toContain('bottom-0');

    fireEvent.click(screen.getByRole('button', { name: /LRU/ }));
    const submitButtons = screen.getAllByRole('button', { name: '提交答案' });
    fireEvent.click(submitButtons[0]);

    await waitFor(() => {
      expect(aiApi.submitPractice).toHaveBeenCalledWith(
        { questionId: 501, userAnswer: 'LRU' },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiPracticeHistory });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    });

    expect(await screen.findByText(/回答有误，已加入错题强化/)).toBeTruthy();

    const nodeChipBtn = await screen.findByRole('button', { name: /页面置换算法 · 留存 42%/ });
    fireEvent.click(nodeChipBtn);

    const echo = await screen.findByTestId('graph-echo');
    expect(JSON.parse(echo.textContent || '{}')).toEqual({ subjectId: 10, nodeId: 88 });
  });

  it('delegates linked knowledge node and empty-state CTAs to onSwitchTab when embedded', async () => {
    const onSwitchTab = vi.fn();
    const qc = createAppQueryClient();

    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/companion/practice']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <PracticePage embedded onSwitchTab={onSwitchTab} />
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /LRU/ }));
    fireEvent.click(screen.getAllByRole('button', { name: '提交答案' })[0]);

    const nodeChipBtn = await screen.findByRole('button', { name: /页面置换算法 · 留存 42%/ });
    fireEvent.click(nodeChipBtn);
    expect(onSwitchTab).toHaveBeenCalledWith('graph', { subjectId: 10, nodeId: 88 });

    cleanup();
    onSwitchTab.mockClear();

    vi.mocked(aiApi.getPracticeQueue).mockResolvedValueOnce({ items: [] });
    render(
      <AppProviders queryClient={createAppQueryClient()}>
        <MemoryRouter initialEntries={['/companion/practice']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <PracticePage embedded onSwitchTab={onSwitchTab} />
        </MemoryRouter>
      </AppProviders>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '前往题库管理' }));
    expect(onSwitchTab).toHaveBeenCalledWith('bank', undefined);

    fireEvent.click(screen.getByRole('button', { name: /去在线查题/ }));
    expect(onSwitchTab).toHaveBeenCalledWith('query', undefined);
  });

  it('supports desktop keyboard shortcuts A/Enter/E and protects inputs from shortcut bleed', async () => {
    const qc = createAppQueryClient();
    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/practice']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <PracticePage />
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();

    // Press A -> selects FIFO, Enter -> submits
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.keyDown(window, { key: 'Enter' });

    await waitFor(() => {
      expect(aiApi.submitPractice).toHaveBeenCalledWith(
        { questionId: 501, userAnswer: 'FIFO' },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    // Press E -> triggers AI explain
    fireEvent.keyDown(window, { key: 'e' });
    await waitFor(() => {
      expect(aiApi.explainQuestion).toHaveBeenCalledWith(
        501,
        'FIFO',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    // Open inline correction form -> shortcuts must be disabled while correction form is open
    vi.mocked(aiApi.explainQuestion).mockClear();
    fireEvent.click(screen.getByRole('button', { name: /原地修正答案/ }));
    fireEvent.keyDown(window, { key: 'e' });
    expect(aiApi.explainQuestion).not.toHaveBeenCalled();
  });

  it('keys records by question.id across question switches and aborts stale queue requests on filter change', async () => {
    const qc = createAppQueryClient();
    const queueSignals: Array<{ params?: { questionType?: string }; signal?: AbortSignal }> = [];
    let resolveSubmit: ((val: PracticeSubmitResult) => void) | undefined;
    let resolveFirstFilterQueue: ((val: { items: PracticeQuestionItem[] }) => void) | undefined;

    vi.mocked(aiApi.getPracticeQueue).mockImplementation((params?: { questionType?: string }, opts?: { signal?: AbortSignal }) => {
      queueSignals.push({ params, signal: opts?.signal });
      if (params?.questionType === 'single') {
        return new Promise((resolve) => {
          resolveFirstFilterQueue = resolve;
        });
      }
      if (params?.questionType === 'judgement') {
        return Promise.resolve({ items: [sampleQueue[1]] });
      }
      return Promise.resolve({ items: sampleQueue });
    });

    vi.mocked(aiApi.submitPractice).mockImplementation(() => new Promise((resolve) => {
      resolveSubmit = resolve;
    }));

    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/practice']} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <PracticePage />
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();

    // Submit Q1 (id=501), then switch immediately to Q2 (id=502) before submit resolves
    fireEvent.click(screen.getByRole('button', { name: /FIFO/ }));
    fireEvent.click(screen.getAllByRole('button', { name: '提交答案' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: /下一题|跳过/ })[0]);
    expect(await screen.findByText(/死锁产生的必要条件有四个/)).toBeTruthy();

    // Resolve Q1's submission while Q2 is on screen -> must NOT leak onto Q2
    resolveSubmit?.({ isCorrect: true, correctAnswer: 'FIFO', explanation: 'FIFO 解析' });
    await waitFor(() => {
      expect(screen.getByText('对 1')).toBeTruthy();
    });
    expect(screen.queryByText(/回答正确/)).toBeNull();

    // Navigate back to Q1 -> Q1 holds its own submitted result
    fireEvent.click(screen.getByRole('button', { name: /上一题/ }));
    expect(await screen.findByText(/回答正确/)).toBeTruthy();

    // Rapid filter switch: single (pending) -> judgement (resolves) must abort stale single request
    fireEvent.change(screen.getByLabelText('练习题型'), { target: { value: 'single' } });
    expect(await screen.findByText('正在编排练习队列...')).toBeTruthy();
    const singleCall = queueSignals.find((c) => c.params?.questionType === 'single');
    expect(singleCall?.signal?.aborted).toBe(false);

    fireEvent.change(screen.getByLabelText('练习题型'), { target: { value: 'judgement' } });
    expect(singleCall?.signal?.aborted).toBe(true);
    expect(await screen.findByText(/死锁产生的必要条件有四个/)).toBeTruthy();

    // Resolving the aborted request later must not overwrite the current queue
    resolveFirstFilterQueue?.({ items: [sampleQueue[0]] });
    await waitFor(() => {
      expect(screen.getByText(/死锁产生的必要条件有四个/)).toBeTruthy();
    });
  });
});
