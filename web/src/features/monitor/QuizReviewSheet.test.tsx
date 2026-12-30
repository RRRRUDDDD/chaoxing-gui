import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { useUiStore } from '../../stores';
import { QuizReviewSheet, type QuizReview } from './QuizReviewSheet';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    runQuery: vi.fn(),
  },
}));

const mockedAiApi = vi.mocked(aiApi);

const sampleReview: QuizReview = {
  review_id: 'rev-202',
  course_id: 'c1',
  course_name: '数据结构与算法',
  chapter_name: '第三章 栈与队列',
  quiz_title: '章节测验 3.1',
  cover_rate: 75,
  total_questions: 3,
  found_answers: 2,
  questions: [
    {
      id: 'q1',
      title: '栈的操作原则是什么？',
      type: 'single',
      options: [
        { label: 'A', text: '先进先出' },
        { label: 'B', text: '后进先出' },
      ],
      images: ['data:image/png;base64,AAAA'],
      answer: 'A',
      source: 'ai_batch',
      is_random: false,
    },
    {
      id: 'q2',
      title: '下列哪项属于线性结构？',
      type: 'single',
      options: [
        { label: 'A', text: '二叉树' },
        { label: 'B', text: '队列' },
      ],
      answer: 'A',
      source: 'random',
      is_random: true,
    },
    {
      id: 'q3',
      title: '请依次填写时间复杂度和空间复杂度',
      type: 'completion',
      options: [],
      answer: 'O(n)###O(1)',
      source: 'ocs',
      is_random: false,
      blank_count: 2,
    },
  ],
};

beforeEach(() => {
  window.matchMedia = vi.fn((query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  mockedAiApi.runQuery.mockReset();
  useUiStore.getState().resetForLogout();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('QuizReviewSheet', () => {
  it('filters to random/needs-review questions via FilterChip toggle', () => {
    render(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={vi.fn()}
        onMinimize={vi.fn()}
      />,
    );

    expect(screen.getByText('栈的操作原则是什么？')).toBeTruthy();
    expect(screen.getByText('下列哪项属于线性结构？')).toBeTruthy();
    expect(screen.getByText('请依次填写时间复杂度和空间复杂度')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '仅看随机填充/需复核题 (1)' }));

    expect(screen.queryByText('栈的操作原则是什么？')).toBeNull();
    expect(screen.getByText('下列哪项属于线性结构？')).toBeTruthy();
    expect(screen.queryByText('请依次填写时间复杂度和空间复杂度')).toBeNull();

    // Toggle back to show all
    fireEvent.click(screen.getByRole('button', { name: '仅看随机填充/需复核题 (1)' }));
    expect(screen.getByText('栈的操作原则是什么？')).toBeTruthy();
  });

  it('splits multi-blank completion answers into separate inputs and submits joined ### payload', () => {
    const onSubmitDecision = vi.fn();
    render(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={onSubmitDecision}
        onMinimize={vi.fn()}
      />,
    );

    const blank1 = screen.getByLabelText<HTMLInputElement>('第 3 题第 1 空答案');
    const blank2 = screen.getByLabelText<HTMLInputElement>('第 3 题第 2 空答案');
    expect(blank1.value).toBe('O(n)');
    expect(blank2.value).toBe('O(1)');

    fireEvent.change(blank1, { target: { value: 'O(log n)' } });
    fireEvent.change(blank2, { target: { value: 'O(n)' } });

    fireEvent.click(screen.getByRole('button', { name: '确认提交' }));

    expect(onSubmitDecision).toHaveBeenCalledWith({
      action: 'submit',
      editedAnswers: { q3: 'O(log n)###O(n)' },
      saveCorrections: true,
    });
  });

  it('shows AI re-answer candidate preview without silently overwriting manual edits, and adopts on click', async () => {
    mockedAiApi.runQuery.mockResolvedValueOnce({
      answer: 'B',
      modelName: 'DeepSeek-V4',
      elapsedMs: 1200,
      reasoning: '栈遵循后进先出原则（LIFO）。',
    });

    const onSubmitDecision = vi.fn();
    render(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={onSubmitDecision}
        onMinimize={vi.fn()}
      />,
    );

    const q1Card = screen.getByText('栈的操作原则是什么？').closest('article');
    expect(q1Card).toBeTruthy();
    if (!q1Card) return;

    fireEvent.click(within(q1Card).getByRole('button', { name: 'AI 重答' }));

    await waitFor(() => {
      expect(mockedAiApi.runQuery).toHaveBeenCalledWith(
        {
          title: '栈的操作原则是什么？',
          options: 'A. 先进先出\nB. 后进先出',
          type: 'single',
          images: ['data:image/png;base64,AAAA'],
          allowLocal: false,
          allowAi: true,
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    // Candidate preview is shown, original selection 'A' is NOT silently overwritten
    const candidateBox = await screen.findByTestId('ai-candidate-q1');
    expect(within(candidateBox).getByText('B')).toBeTruthy();
    expect(within(candidateBox).getByText(/DeepSeek-V4/)).toBeTruthy();

    const q1RadioGroup = within(q1Card).getByRole('radiogroup', { name: '第 1 题答案' });
    expect(within(q1RadioGroup).getByRole('radio', { name: /先进先出/ }).getAttribute('aria-checked')).toBe('true');
    expect(within(q1RadioGroup).getByRole('radio', { name: /后进先出/ }).getAttribute('aria-checked')).toBe('false');

    // Explicitly adopt candidate answer
    fireEvent.click(within(candidateBox).getByRole('button', { name: '采纳为答案' }));
    expect(within(q1RadioGroup).getByRole('radio', { name: /后进先出/ }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('ai-candidate-q1')).toBeNull();
  });

  it('aborts in-flight AI re-answer requests on close/minimize and shows no-key guidance preserving draft', async () => {
    let capturedSignal: AbortSignal | null = null;
    mockedAiApi.runQuery
      .mockImplementationOnce((_params: unknown, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal ?? null;
        return new Promise(() => {});
      })
      .mockRejectedValueOnce(new Error('尚未配置任何 AI 平台 API Key'));

    const onMinimize = vi.fn();
    const onNavigateSettings = vi.fn();

    const { rerender } = render(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={vi.fn()}
        onMinimize={onMinimize}
        onNavigateSettings={onNavigateSettings}
      />,
    );

    // Edit q3 first so we verify draft is kept
    fireEvent.change(screen.getByLabelText('第 3 题第 1 空答案'), { target: { value: 'O(1)' } });

    // Start in-flight AI re-answer on q1
    const q1Card = screen.getByText('栈的操作原则是什么？').closest('article');
    expect(q1Card).toBeTruthy();
    if (!q1Card) return;

    fireEvent.click(within(q1Card).getByRole('button', { name: 'AI 重答' }));
    expect(capturedSignal).toBeTruthy();
    expect((capturedSignal as AbortSignal | null)?.aborted).toBe(false);

    // Close / minimize sheet -> must immediately abort in-flight signal
    fireEvent.click(screen.getByRole('button', { name: '暂时收起' }));
    expect((capturedSignal as AbortSignal | null)?.aborted).toBe(true);
    expect(onMinimize).toHaveBeenCalledOnce();

    // Reopen (staying mounted) -> draft edit is still preserved, and no-key error shows inline guide
    rerender(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={vi.fn()}
        onMinimize={onMinimize}
        onNavigateSettings={onNavigateSettings}
      />,
    );
    expect(screen.getByLabelText<HTMLInputElement>('第 3 题第 1 空答案').value).toBe('O(1)');

    const q2Card = screen.getByText('下列哪项属于线性结构？').closest('article');
    expect(q2Card).toBeTruthy();
    if (!q2Card) return;

    await act(async () => {
      fireEvent.click(within(q2Card).getByRole('button', { name: 'AI 重答' }));
    });

    const configBtn = await within(q2Card).findByRole('button', { name: '前往快速配置' });
    fireEvent.click(configBtn);
    expect(onNavigateSettings).toHaveBeenCalledWith('/settings/models');
  });

  it('opens global AI copilot with question source chip when clicking 问 AI 助手', () => {
    render(
      <QuizReviewSheet
        open
        review={sampleReview}
        onSubmitDecision={vi.fn()}
        onMinimize={vi.fn()}
      />,
    );

    const q2Card = screen.getByText('下列哪项属于线性结构？').closest('article');
    expect(q2Card).toBeTruthy();
    if (!q2Card) return;

    fireEvent.click(within(q2Card).getByRole('button', { name: '问 AI 助手' }));

    const ui = useUiStore.getState();
    expect(ui.copilotOpen).toBe(true);
    expect(ui.copilotContext.sourceChips[0].id).toBe('quiz-review:q2');
    expect(ui.copilotContext.prefillPrompt).toContain('下列哪项属于线性结构？');
  });
});
