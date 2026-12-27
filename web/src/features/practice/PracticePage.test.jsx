import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { AppProviders } from '../../app/providers';
import { createAppQueryClient, queryKeys } from '../../app/queryClient';
import { PracticePage } from './PracticePage';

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

const sampleQueue = [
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
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  Object.values(aiApi).forEach((fn) => fn.mockReset());
  aiApi.listFolders.mockResolvedValue({ items: [{ id: 1, name: '操作系统', questionCount: 2 }] });
  aiApi.getPracticeQueue.mockResolvedValue({ items: sampleQueue });
  aiApi.getPracticeHistory.mockResolvedValue({ total: 5, correct: 4, accuracy: 80, items: [] });
  aiApi.listSubjects.mockResolvedValue({ items: [{ id: 10, name: '操作系统' }] });
  aiApi.getStudyGraph.mockResolvedValue({
    subject: { id: 10, name: '操作系统' },
    nodes: [
      { id: 88, name: '页面置换算法', retention: 0.42, questions: [{ id: 501, question: sampleQueue[0].question }] },
      { id: 89, name: '死锁必要条件', retention: 0.8, questions: [] },
    ],
    edges: [],
  });
  aiApi.submitPractice.mockResolvedValue({
    isCorrect: false,
    correctAnswer: 'FIFO',
    explanation: 'FIFO 算法存在 Belady 异常。',
  });
  aiApi.explainQuestion.mockResolvedValue({ explanation: 'AI 解析：FIFO 先进先出算法会出现 Belady 异常。' });
  aiApi.linkQuestionNode.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PracticePage', () => {
  it('submits wrong option, invalidates Provider-injected queryClient, reveals linked knowledge node chip, and navigates to /graph', async () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/practice']}>
          <Routes>
            <Route path="/practice" element={<PracticePage />} />
            <Route path="/graph" element={<GraphRouteEcho />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /LRU/ }));
    const submitButtons = screen.getAllByRole('button', { name: '提交答案' });
    fireEvent.click(submitButtons[0]);

    await waitFor(() => {
      expect(aiApi.submitPractice).toHaveBeenCalledWith({
        questionId: 501,
        userAnswer: 'LRU',
      });
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiPracticeHistory });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    });

    expect(await screen.findByText(/回答有误，已加入错题强化/)).toBeTruthy();

    const nodeChipBtn = await screen.findByRole('button', { name: /页面置换算法 · 留存 42%/ });
    fireEvent.click(nodeChipBtn);

    const echo = await screen.findByTestId('graph-echo');
    expect(JSON.parse(echo.textContent)).toEqual({ subjectId: 10, nodeId: 88 });
  });

  it('supports desktop keyboard shortcuts A/Enter/E and protects inputs from shortcut bleed', async () => {
    const qc = createAppQueryClient();
    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter initialEntries={['/practice']}>
          <PracticePage />
        </MemoryRouter>
      </AppProviders>,
    );

    expect(await screen.findByText(/Belady 异常/)).toBeTruthy();

    // Press A -> selects FIFO, Enter -> submits
    fireEvent.keyDown(window, { key: 'a' });
    fireEvent.keyDown(window, { key: 'Enter' });

    await waitFor(() => {
      expect(aiApi.submitPractice).toHaveBeenCalledWith({
        questionId: 501,
        userAnswer: 'FIFO',
      });
    });

    // Press E -> triggers AI explain
    fireEvent.keyDown(window, { key: 'e' });
    await waitFor(() => {
      expect(aiApi.explainQuestion).toHaveBeenCalledWith(501, 'FIFO');
    });

    // Open inline correction form -> shortcuts must be disabled while correction form is open
    aiApi.explainQuestion.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /原地修正答案/ }));
    fireEvent.keyDown(window, { key: 'e' });
    expect(aiApi.explainQuestion).not.toHaveBeenCalled();
  });
});
