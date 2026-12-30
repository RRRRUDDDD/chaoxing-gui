import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskMonitorSummary, type TaskMonitorSummaryProps } from './TaskMonitorSummary';
import { getManualReviewTaskKey } from './TaskCompletionSummaryCards';
import type { ShutdownFlags } from './TaskMonitorNotices';

afterEach(() => {
  cleanup();
});

const baseShutdownFlags: ShutdownFlags = {
  shutdownInfo: null,
  shutdownScheduled: false,
  shutdownCancelled: false,
  shutdownFailed: false,
  shutdownArmed: false,
};

const baseProps: Omit<TaskMonitorSummaryProps, 'taskStatus' | 'taskDetails'> = {
  taskId: 'task-100',
  statusInfo: { text: '已完成', badgeVariant: 'success' },
  isToolTask: false,
  isCatalogLike: false,
  isHomeworkList: false,
  knownTotal: true,
  progress: 100,
  terminal: true,
  canStop: false,
  stopPending: false,
  catalogReadyForSelection: false,
  shutdownFlags: baseShutdownFlags,
};

describe('TaskMonitorSummary completion_stats & manual_review_tasks', () => {
  it('renders per-course completion_stats percentages and chapter progress bars', () => {
    const completionStats = [
      {
        course_id: 'c-math',
        clazz_id: 'cl-1',
        title: '高等数学',
        done_chapters: 8,
        total_chapters: 10,
        percent: 80,
      },
      {
        course_id: 'c-eng',
        clazz_id: 'cl-2',
        title: '大学英语',
        done_chapters: 6,
        total_chapters: 6,
        percent: 100,
      },
    ];

    render(
      <TaskMonitorSummary
        {...baseProps}
        taskStatus={{
          status: 'completed',
          progress: 2,
          total: 2,
          stats: { completed_chapters: 14, total_chapters: 16, completed_tasks: 20, total_tasks: 22 },
          completion_stats: completionStats,
        }}
        taskDetails={{ courses: [] }}
      />,
    );

    const section = screen.getByRole('region', { name: '课程完成率' });
    expect(within(section).getByText('2 门')).toBeTruthy();
    expect(within(section).getByText('高等数学')).toBeTruthy();
    expect(within(section).getByText('8/10 章')).toBeTruthy();
    expect(within(section).getByText('80%')).toBeTruthy();
    expect(within(section).getByRole('progressbar', { name: '高等数学完成率' }).getAttribute('aria-valuenow')).toBe('80');

    expect(within(section).getByText('大学英语')).toBeTruthy();
    expect(within(section).getByText('6/6 章')).toBeTruthy();
    expect(within(section).getByText('100%')).toBeTruthy();
    expect(within(section).getByRole('progressbar', { name: '大学英语完成率' }).getAttribute('aria-valuenow')).toBe('100');
  });

  it('lists unresolved manual_review_tasks keyed by 4-tuple, badges pending_confirm vs manual_required, and filters resolved items', () => {
    const manualReviewTasks = [
      {
        course_id: 'c1',
        chapter_id: 'ch1',
        job_id: 'job-a',
        type: 'work',
        title: '章节测验',
        course_title: '高等数学',
        reason: '题库覆盖率不足（45%）',
        status: 'manual_required',
      },
      {
        course_id: 'c1',
        chapter_id: 'ch2',
        job_id: 'job-b',
        type: 'work',
        title: '章节测验',
        course_title: '高等数学',
        reason: '提交后等待章节复核确认',
        status: 'pending_confirm',
      },
      {
        course_id: 'c1',
        chapter_id: 'ch3',
        job_id: 'job-c',
        type: 'work',
        title: '章节测验',
        course_title: '高等数学',
        reason: '已补漏通过',
        status: 'resolved',
      },
    ];

    render(
      <TaskMonitorSummary
        {...baseProps}
        taskStatus={{
          status: 'partial',
          progress: 1,
          total: 1,
          stats: { completed_chapters: 2, total_chapters: 3, completed_tasks: 4, total_tasks: 5 },
        }}
        taskDetails={{
          courses: [],
          manual_review_tasks: manualReviewTasks,
        }}
      />,
    );

    const section = screen.getByRole('region', { name: '需人工处理' });
    expect(within(section).getByText('2 项')).toBeTruthy();

    const items = within(section).getAllByRole('listitem');
    expect(items).toHaveLength(2);

    // Exact 4-tuple keying prevents collision across same-title quizzes
    expect(items[0].getAttribute('data-review-key')).toBe(getManualReviewTaskKey(manualReviewTasks[0]));
    expect(items[0].getAttribute('data-review-key')).toBe('c1::ch1::job-a::work');
    expect(within(items[0]).getByText('高等数学')).toBeTruthy();
    expect(within(items[0]).getByText('章节测验')).toBeTruthy();
    expect(within(items[0]).getByText('题库覆盖率不足（45%）')).toBeTruthy();
    expect(within(items[0]).getByText('需人工处理')).toBeTruthy();

    expect(items[1].getAttribute('data-review-key')).toBe('c1::ch2::job-b::work');
    expect(within(items[1]).getByText('提交后等待章节复核确认')).toBeTruthy();
    expect(within(items[1]).getByText('待复核')).toBeTruthy();

    // Resolved item is filtered out completely
    expect(within(section).queryByText('已补漏通过')).toBeNull();
  });

  it('renders backend type "workid" with localized label "章节测验"', () => {
    render(
      <TaskMonitorSummary
        {...baseProps}
        taskStatus={{
          status: 'partial',
          progress: 1,
          total: 1,
          manual_review_tasks: [
            {
              course_id: 'c1',
              chapter_id: 'ch1',
              job_id: 'job-workid',
              type: 'workid',
              title: '第二章测验',
              course_title: '线性代数',
              reason: 'HTTP 502',
              status: 'manual_required',
            },
          ],
        }}
        taskDetails={{ courses: [] }}
      />,
    );

    const section = screen.getByRole('region', { name: '需人工处理' });
    expect(within(section).getByText('章节测验')).toBeTruthy();
    expect(within(section).queryByText('workid')).toBeNull();
  });

  it('hides manual review card when all manual_review_tasks are resolved or empty', () => {
    const { rerender } = render(
      <TaskMonitorSummary
        {...baseProps}
        taskStatus={{
          status: 'completed',
          progress: 1,
          total: 1,
          manual_review_tasks: [
            {
              course_id: 'c1',
              chapter_id: 'ch1',
              job_id: 'job-a',
              type: 'work',
              title: '第一章测验',
              course_title: '高等数学',
              reason: '题库覆盖率不足',
              status: 'manual_required',
            },
          ],
        }}
        taskDetails={{
          courses: [],
          manual_review_tasks: [
            {
              course_id: 'c1',
              chapter_id: 'ch1',
              job_id: 'job-a',
              type: 'work',
              title: '第一章测验',
              course_title: '高等数学',
              reason: '题库覆盖率不足',
              status: 'resolved',
            },
          ],
        }}
      />,
    );

    // taskDetails resolved list supersedes stale taskStatus list
    expect(screen.queryByRole('region', { name: '需人工处理' })).toBeNull();

    rerender(
      <TaskMonitorSummary
        {...baseProps}
        taskStatus={{ status: 'completed', progress: 1, total: 1, manual_review_tasks: [] }}
        taskDetails={{ courses: [], manual_review_tasks: [] }}
      />,
    );
    expect(screen.queryByRole('region', { name: '需人工处理' })).toBeNull();
  });
});
