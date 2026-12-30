import { memo } from 'react';
import { AlertTriangle, BarChart3 } from 'lucide-react';
import { Badge, Progress } from '../../components/ui';
import { cn } from '../../lib/utils';

export interface CompletionStatItem {
  course_id?: string;
  clazz_id?: string;
  title?: string;
  done_chapters?: number;
  total_chapters?: number;
  percent?: number;
}

export interface ManualReviewTask {
  course_id?: string;
  chapter_id?: string;
  job_id?: string;
  type?: string;
  title?: string;
  course_title?: string;
  reason?: string;
  status?: string;
}

export interface CompletionSourceLike {
  completion_stats?: CompletionStatItem[];
  manual_review_tasks?: ManualReviewTask[];
}

export interface CourseCompletionStatsCardProps {
  completionStats?: CompletionStatItem[];
}

export interface ManualReviewTaskListProps {
  manualReviewTasks?: ManualReviewTask[];
}

const REVIEW_TYPE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  work: '章节测验',
  workid: '章节测验',
  quiz: '章节测验',
  homework: '独立作业',
  video: '视频',
  document: '文档',
  audio: '音频',
  live: '直播',
});

/**
 * Exact 4-tuple key `(course_id, chapter_id, job_id, type)` for manual review items
 * so same-title quizzes in different chapters/jobs never collide.
 */
export function getManualReviewTaskKey(item?: Partial<ManualReviewTask> | null): string {
  return [
    String(item?.course_id ?? ''),
    String(item?.chapter_id ?? ''),
    String(item?.job_id ?? ''),
    String(item?.type ?? ''),
  ].join('::');
}

export function getUnresolvedManualReviewTasks(tasks?: ManualReviewTask[] | null): ManualReviewTask[] {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((item) => item && typeof item === 'object' && item.status !== 'resolved');
}

export function resolveCompletionStats(
  taskStatus?: CompletionSourceLike | null,
  taskDetails?: CompletionSourceLike | null,
): CompletionStatItem[] {
  if (Array.isArray(taskDetails?.completion_stats) && taskDetails.completion_stats.length > 0) {
    return taskDetails.completion_stats;
  }
  if (Array.isArray(taskStatus?.completion_stats) && taskStatus.completion_stats.length > 0) {
    return taskStatus.completion_stats;
  }
  return [];
}

export function resolveManualReviewTasks(
  taskStatus?: CompletionSourceLike | null,
  taskDetails?: CompletionSourceLike | null,
): ManualReviewTask[] {
  if (Array.isArray(taskDetails?.manual_review_tasks)) {
    return taskDetails.manual_review_tasks;
  }
  if (Array.isArray(taskStatus?.manual_review_tasks)) {
    return taskStatus.manual_review_tasks;
  }
  return [];
}

export const CourseCompletionStatsCard = memo(function CourseCompletionStatsCard({
  completionStats = [],
}: CourseCompletionStatsCardProps) {
  if (!Array.isArray(completionStats) || completionStats.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="课程完成率"
      className="space-y-3 rounded-[16px] bg-app-canvas p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-on-surface">
          <BarChart3 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          <span>课程完成率</span>
        </h3>
        <Badge variant="neutral" size="sm" className="tnum">
          {completionStats.length} 门
        </Badge>
      </div>

      <ul className="space-y-2.5" aria-label="各课程完成率列表">
        {completionStats.map((item, idx) => {
          const doneChapters = Math.max(0, Number(item.done_chapters) || 0);
          const totalChapters = Math.max(0, Number(item.total_chapters) || 0);
          const rawPercent = Number(item.percent);
          const percent = Number.isFinite(rawPercent)
            ? Math.min(100, Math.max(0, Math.round(rawPercent)))
            : (totalChapters > 0 ? Math.min(100, Math.round((doneChapters / totalChapters) * 100)) : 0);
          const title = item.title || item.course_id || '未命名课程';
          const courseKey = (item.course_id || item.clazz_id)
            ? `${item.course_id ?? ''}::${item.clazz_id ?? ''}`
            : `course-${idx}`;

          return (
            <li key={courseKey} className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="min-w-0 flex-1 truncate font-medium text-on-surface" title={title}>
                  {title}
                </span>
                <span className="shrink-0 text-[11px] text-on-surface-variant tnum">
                  {doneChapters}/{totalChapters} 章
                </span>
                <span
                  className={cn(
                    'shrink-0 font-semibold tnum',
                    percent >= 100 ? 'text-tertiary' : 'text-primary',
                  )}
                >
                  {percent}%
                </span>
              </div>
              <Progress
                value={percent}
                variant={percent >= 100 ? 'success' : 'primary'}
                size="sm"
                ariaLabel={`${title}完成率`}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
});

export const ManualReviewTaskList = memo(function ManualReviewTaskList({
  manualReviewTasks = [],
}: ManualReviewTaskListProps) {
  const unresolved = getUnresolvedManualReviewTasks(manualReviewTasks);
  if (unresolved.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="需人工处理"
      className="space-y-2.5 rounded-[16px] bg-warning-container/60 p-4 text-on-warning-container"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>需人工处理</span>
        </h3>
        <Badge variant="warning" size="sm" className="tnum">
          {unresolved.length} 项
        </Badge>
      </div>

      <ul className="space-y-2" aria-label="需人工处理测验清单">
        {unresolved.map((item) => {
          const reviewKey = getManualReviewTaskKey(item);
          const isPendingConfirm = item.status === 'pending_confirm';
          const displayTitle = item.title || '未命名测验';
          const rawTypeLabel = item.type ? (REVIEW_TYPE_LABELS[item.type] || item.type) : '';
          const typeLabel = rawTypeLabel && rawTypeLabel !== displayTitle ? rawTypeLabel : '';

          return (
            <li
              key={reviewKey}
              data-review-key={reviewKey}
              className="space-y-1.5 rounded-[12px] bg-app-canvas/95 p-3 text-on-surface"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  {item.course_title && (
                    <p
                      className="truncate text-[11px] text-on-surface-variant"
                      title={item.course_title}
                    >
                      {item.course_title}
                    </p>
                  )}
                  <p
                    className="break-words text-xs font-medium leading-snug text-on-surface"
                    title={displayTitle}
                  >
                    {displayTitle}
                  </p>
                </div>
                <Badge
                  variant={isPendingConfirm ? 'neutral' : 'warning'}
                  size="sm"
                  className="shrink-0"
                >
                  {isPendingConfirm ? '待复核' : '需人工处理'}
                </Badge>
              </div>

              {(item.reason || typeLabel) && (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-on-surface-variant">
                  {typeLabel && (
                    <span className="rounded bg-surface-container px-1.5 py-0.5 font-medium">
                      {typeLabel}
                    </span>
                  )}
                  {item.reason && (
                    <span className="min-w-0 break-words leading-relaxed">{item.reason}</span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
});
