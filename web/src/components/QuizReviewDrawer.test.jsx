import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StudyProgress from './StudyProgress';
import api from '../api/axios';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const ok = (data) => ({ data: { status: true, data } });

const samplePendingReview = {
  review_id: 'rev-101',
  course_id: 'c1',
  course_name: '数据结构与算法',
  chapter_name: '第三章 栈与队列',
  quiz_title: '章节测验 3.1',
  cover_rate: 75,
  total_questions: 4,
  found_answers: 3,
  questions: [
    {
      id: 'q1',
      title: '栈的操作原则是什么？',
      type: 'single',
      options: [
        { label: 'A', text: '先进先出' },
        { label: 'B', text: '后进先出' },
      ],
      answer: 'A',
      source: 'ai_batch',
      is_random: false,
    },
    {
      id: 'q2',
      title: '下列属于线性结构的有？',
      type: 'multiple',
      options: [
        { label: 'A', text: '栈' },
        { label: 'B', text: '队列' },
        { label: 'C', text: '二叉树' },
      ],
      answer: 'A',
      source: 'random',
      is_random: true,
    },
    {
      id: 'q3',
      title: '队列是先进先出的线性表。',
      type: 'judgement',
      options: [],
      answer: 'false',
      source: 'local',
      is_random: false,
    },
    {
      id: 'q4',
      title: '请填写时间复杂度与空间复杂度',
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
  window.matchMedia = vi.fn(() => ({ matches: true }));
  api.get.mockReset();
  api.post.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockStatusWithReview(review = samplePendingReview) {
  api.get.mockImplementation(async (url) => {
    if (url.endsWith('/details')) return ok({ courses: [], active_jobs: {} });
    if (url.startsWith('/logs/')) return { data: { status: true, data: [], next_cursor: 0 } };
    return ok({
      status: 'running',
      progress: 0,
      total: 1,
      stats: { total_chapters: 1, completed_chapters: 0, total_tasks: 1, completed_tasks: 0 },
      pending_quiz_review: review,
    });
  });
}

it('opens QuizReviewDrawer on pending_quiz_review, edits answers, and submits with SQLite writeback', async () => {
  mockStatusWithReview();
  api.post.mockResolvedValueOnce(ok({ task_id: 't1', review_id: 'rev-101', action: 'submit' }));

  render(<StudyProgress taskId="t1" username="alice" onBack={vi.fn()} />);

  const dialog = await screen.findByRole('dialog', { name: '章节测验人工核验' });
  expect(within(dialog).getByText(/数据结构与算法/)).toBeTruthy();
  expect(within(dialog).getByText('覆盖率 75%')).toBeTruthy();
  expect(within(dialog).getByText('随机填充')).toBeTruthy();

  // Edit single choice q1: A -> B
  const q1Group = within(dialog).getByRole('radiogroup', { name: '第 1 题答案' });
  fireEvent.click(within(q1Group).getByRole('radio', { name: /后进先出/ }));

  // Edit multiple choice q2: A -> AB
  const q2Group = within(dialog).getByRole('group', { name: '第 2 题多选答案' });
  fireEvent.click(within(q2Group).getByRole('checkbox', { name: /队列/ }));

  // Edit judgement q3: false -> true
  const q3Group = within(dialog).getByRole('radiogroup', { name: '第 3 题判断答案' });
  fireEvent.click(within(q3Group).getByRole('radio', { name: '正确' }));

  // Edit completion q4
  const q4Input = within(dialog).getByLabelText('第 4 题答案');
  fireEvent.change(q4Input, { target: { value: 'O(1)###O(1)' } });

  // Verify SQLite correction writeback checkbox is checked by default
  const saveCorr = within(dialog).getByLabelText('将手动修改后的答案回写本地 SQLite 纠错表');
  expect(saveCorr.checked).toBe(true);

  fireEvent.click(within(dialog).getByRole('button', { name: '确认提交' }));

  await waitFor(() => {
    expect(api.post).toHaveBeenCalledWith('/task/t1/quiz-review', {
      username: 'alice',
      action: 'submit',
      review_id: 'rev-101',
      editedAnswers: {
        q1: 'B',
        q2: 'AB',
        q3: 'true',
        q4: 'O(1)###O(1)',
      },
      saveCorrections: true,
    });
  });

  // Drawer closes after successful submission
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: '章节测验人工核验' })).toBeNull();
  });
});

it('supports save_only, skip, minimizing/reopening drawer, and error display', async () => {
  mockStatusWithReview();
  api.post
    .mockRejectedValueOnce({ response: { data: { msg: '网络异常' } } })
    .mockResolvedValueOnce(ok({ task_id: 't2', review_id: 'rev-101', action: 'save_only' }));

  render(<StudyProgress taskId="t2" username="alice" onBack={vi.fn()} />);

  const dialog = await screen.findByRole('dialog', { name: '章节测验人工核验' });

  // Minimize drawer and reopen via banner button
  fireEvent.click(within(dialog).getByRole('button', { name: '暂时收起核验抽屉' }));
  expect(screen.queryByRole('dialog', { name: '章节测验人工核验' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开核验抽屉' }));
  const reopened = await screen.findByRole('dialog', { name: '章节测验人工核验' });

  // First click fails and surfaces alert inside drawer
  fireEvent.click(within(reopened).getByRole('button', { name: '仅保存' }));
  expect((await within(reopened).findByRole('alert')).textContent).toContain('网络异常');

  // Second click succeeds
  fireEvent.click(within(reopened).getByRole('button', { name: '仅保存' }));
  await waitFor(() => {
    expect(api.post).toHaveBeenLastCalledWith('/task/t2/quiz-review', {
      username: 'alice',
      action: 'save_only',
      review_id: 'rev-101',
      editedAnswers: {},
      saveCorrections: false,
    });
  });
});

it('submits skip action cleanly without writeback', async () => {
  mockStatusWithReview();
  api.post.mockResolvedValueOnce(ok({ task_id: 't3', review_id: 'rev-101', action: 'skip' }));

  render(<StudyProgress taskId="t3" username="alice" onBack={vi.fn()} />);
  const dialog = await screen.findByRole('dialog', { name: '章节测验人工核验' });
  fireEvent.click(within(dialog).getByRole('button', { name: '跳过' }));

  await waitFor(() => {
    expect(api.post).toHaveBeenCalledWith('/task/t3/quiz-review', {
      username: 'alice',
      action: 'skip',
      review_id: 'rev-101',
      editedAnswers: {},
      saveCorrections: false,
    });
  });
});
