import { memo } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  Loader2,
  Power,
  ScanFace,
  StopCircle,
} from 'lucide-react';
import { ScheduledShutdownBanner } from '../../components/ShutdownBanner';
import { Button } from '../../components/ui';
import type { ActiveJob } from './ActiveJobsCard';
import type { MonitorCourseDetail } from './ChapterCourseRow';
import type { CourseToolData } from './CourseToolSelection';
import type { FaceVerifyChallenge } from './FaceVerifyModal';
import type { LivePreviewData } from './LivePreviewDrawer';
import type { LogEntry } from './logViewerUtils';
import type { QuizReview } from './QuizReviewSheet';
import type { CompletionStatItem, ManualReviewTask } from './TaskCompletionSummaryCards';
import type { MonitorStatusInfo } from './TaskMonitorHeaderCards';

export interface ShutdownInfo {
  state?: string;
  remaining_seconds?: number;
  scheduled_at?: number;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ShutdownFlags {
  shutdownInfo: ShutdownInfo | null;
  shutdownScheduled: boolean;
  shutdownCancelled: boolean;
  shutdownFailed: boolean;
  shutdownArmed: boolean;
}

export interface TaskStats {
  completed_chapters?: number;
  total_chapters?: number;
  completed_tasks?: number;
  total_tasks?: number;
  failed_chapters?: number;
  skipped_chapters?: number;
  empty_chapters?: number;
  failed_tasks?: number;
  skipped_tasks?: number;
  failed_courses?: number;
  total_homeworks?: number;
  saved_homeworks?: number;
  submitted_homeworks?: number;
  partial_homeworks?: number;
  failed_homeworks?: number;
  skipped_homeworks?: number;
}

export interface MonitorTaskStatus {
  status?: string;
  task_type?: string;
  task_label?: string;
  progress?: number;
  total?: number;
  current_course?: string;
  current_chapter?: string;
  current_task?: string;
  error?: string;
  start_time?: number;
  cancel_requested?: boolean;
  include_homework?: boolean;
  shutdown_on_complete?: boolean;
  shutdown?: ShutdownInfo | null;
  pending_face_verify?: FaceVerifyChallenge | null;
  pending_quiz_review?: QuizReview | null;
  live_preview?: LivePreviewData | null;
  stats?: TaskStats | null;
  completion_stats?: CompletionStatItem[];
  manual_review_tasks?: ManualReviewTask[];
}

export interface MonitorTaskDetails {
  courses?: MonitorCourseDetail[];
  active_jobs?: Record<string, ActiveJob>;
  live_preview?: LivePreviewData | null;
  tool?: CourseToolData | null;
  completion_stats?: CompletionStatItem[];
  manual_review_tasks?: ManualReviewTask[];
}

export interface ResolveStatusInfoParams {
  recovering: boolean;
  recoveryError: string;
  missing: boolean;
  taskStatus: MonitorTaskStatus | null | undefined;
  stopPending: boolean;
  isToolTask: boolean;
}

export interface TaskMonitorNoticesProps {
  recovering: boolean;
  recoveryError: string;
  onRetryRecovery: () => void;
  taskNotice: string;
  stopError: string;
  stopPending: boolean;
  taskStatus: MonitorTaskStatus | null | undefined;
  pendingFaceVerify: FaceVerifyChallenge | null;
  onRestoreFaceVerify: () => void;
  pendingQuizReview: QuizReview | null;
  onRestoreQuizReview: () => void;
  shutdownFlags: ShutdownFlags;
  cancellingShutdown: boolean;
  cancelShutdownError: string;
  actionsDisabled: boolean;
  onCancelShutdown: () => void;
  missing: boolean;
  pollError: string;
  isToolTask: boolean;
  isCatalogLike: boolean;
  isHomeworkList: boolean;
  catalogReadyForSelection: boolean;
}

export const PREVIEW_DETAILS: MonitorTaskDetails = {
  courses: [
    {
      id: 'preview-001',
      title: '大学英语（演示课程）',
      status: 'completed',
      chapters: [
        { id: 'chapter-1', title: '第一章：课程导学', has_finished: true },
        { id: 'chapter-2', title: '第二章：基础内容', has_finished: true },
      ],
    },
    {
      id: 'preview-002',
      title: '高等数学（演示课程）',
      status: 'completed',
      chapters: [
        { id: 'chapter-3', title: '第一章：函数与极限', has_finished: true },
        { id: 'chapter-4', title: '第二章：导数与微分', has_finished: true },
      ],
    },
  ],
};

export function makePreviewStatus(): MonitorTaskStatus {
  const courses = PREVIEW_DETAILS.courses ?? [];
  const chapters = courses.flatMap((c) => c.chapters ?? []);
  return {
    status: 'completed',
    progress: courses.length,
    total: courses.length,
    stats: {
      completed_chapters: chapters.length,
      total_chapters: chapters.length,
      completed_tasks: chapters.length,
      total_tasks: chapters.length,
      failed_tasks: 0,
      skipped_tasks: 0,
    },
    start_time: Date.now() / 1000 - 372,
  };
}

export const PREVIEW_LOGS: LogEntry[] = [
  { seq: 1, timestamp: Date.now() / 1000 - 60, level: 'success', message: '演示任务已完成' },
  { seq: 2, timestamp: Date.now() / 1000 - 30, level: 'info', message: '所有课程均已处理完毕' },
];

export function resolveStatusInfo({
  recovering,
  recoveryError,
  missing,
  taskStatus,
  stopPending,
  isToolTask,
}: ResolveStatusInfoParams): MonitorStatusInfo {
  if (recovering) return { text: '恢复中', badgeVariant: 'primary' };
  if (recoveryError) return { text: '等待恢复', badgeVariant: 'warning' };
  if (missing) return { text: '已过期', badgeVariant: 'neutral' };
  if (!taskStatus) return { text: '加载中', badgeVariant: 'neutral' };

  switch (taskStatus.status) {
    case 'running':
      if (taskStatus.pending_face_verify && !stopPending) return { text: '等待人脸验证', badgeVariant: 'error' };
      if (taskStatus.pending_quiz_review && !stopPending) return { text: '等待核验', badgeVariant: 'warning' };
      return stopPending
        ? { text: '正在停止', badgeVariant: 'neutral' }
        : { text: isToolTask ? '执行中' : '学习中', badgeVariant: 'primary' };
    case 'interrupted':
      return { text: '等待恢复', badgeVariant: 'warning' };
    case 'completed':
      return { text: '已完成', badgeVariant: 'success' };
    case 'error':
      return { text: '出现错误', badgeVariant: 'error' };
    case 'partial':
      return { text: '部分完成', badgeVariant: 'warning' };
    case 'cancelled':
      return { text: '已停止', badgeVariant: 'neutral' };
    default:
      return { text: '未知状态', badgeVariant: 'neutral' };
  }
}

export const TaskMonitorNotices = memo(function TaskMonitorNotices({
  recovering,
  recoveryError,
  onRetryRecovery,
  taskNotice,
  stopError,
  stopPending,
  taskStatus,
  pendingFaceVerify,
  onRestoreFaceVerify,
  pendingQuizReview,
  onRestoreQuizReview,
  shutdownFlags,
  cancellingShutdown,
  cancelShutdownError,
  actionsDisabled,
  onCancelShutdown,
  missing,
  pollError,
  isToolTask,
  isCatalogLike,
  isHomeworkList,
  catalogReadyForSelection,
}: TaskMonitorNoticesProps) {
  const { shutdownArmed, shutdownScheduled, shutdownInfo } = shutdownFlags;
  const totalHomeworks = taskStatus?.stats?.total_homeworks || 0;
  const savedHomeworksCount = (taskStatus?.stats?.saved_homeworks || 0) + (taskStatus?.stats?.partial_homeworks || 0);
  const submittedHomeworksCount = taskStatus?.stats?.submitted_homeworks || 0;
  const savedOnlyHomeworksCount = Math.max(0, savedHomeworksCount - submittedHomeworksCount);
  const hasStudyHomeworkNotice = !isToolTask && (taskStatus?.include_homework === true || totalHomeworks > 0);

  return (
    <div className="space-y-3">
      {recovering && (
        <p role="status" className="rounded-[16px] bg-secondary-container/70 px-4 py-3 text-sm text-on-secondary-container">
          正在恢复上次学习任务，并核对已完成的进度…
        </p>
      )}
      {recoveryError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          <span>{recoveryError}</span>
          <Button type="button" variant="tonal" size="sm" onClick={onRetryRecovery}>重试恢复任务</Button>
        </div>
      )}
      {taskNotice && (
        <div role="alert" className="rounded-[16px] bg-warning-container px-4 py-3 text-sm text-on-warning-container">{taskNotice}</div>
      )}
      {stopError && (
        <div role="alert" className="rounded-[16px] bg-error-container px-4 py-3 text-sm text-on-error-container">{stopError}</div>
      )}
      {stopPending && taskStatus?.status === 'running' && (
        <p role="status" className="rounded-[16px] bg-secondary-container/70 px-4 py-3 text-sm text-on-secondary-container">
          已请求停止，正在结束进行中的任务点…
        </p>
      )}
      {pendingFaceVerify && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-error-container px-4 py-3 text-on-error-container">
          <div className="flex min-w-0 items-center gap-2.5">
            <ScanFace className="h-4.5 w-4.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold">视频播放需要人脸识别验证</p>
              <p className="truncate text-xs opacity-90">
                {[pendingFaceVerify.course_name, pendingFaceVerify.chapter_name].filter(Boolean).join(' · ')}
              </p>
            </div>
          </div>
          <Button type="button" variant="error" size="sm" onClick={onRestoreFaceVerify}>查看验证二维码</Button>
        </div>
      )}
      {pendingQuizReview && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-warning-container px-4 py-3 text-on-warning-container">
          <div className="flex min-w-0 items-center gap-2.5">
            <ClipboardCheck className="h-4.5 w-4.5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold">章节测验等待人工核验</p>
              <p className="truncate text-xs opacity-90">
                {pendingQuizReview.course_name} · 覆盖率 {pendingQuizReview.cover_rate ?? 0}%
              </p>
            </div>
          </div>
          <Button type="button" variant="filled" size="sm" onClick={onRestoreQuizReview}>打开核验抽屉</Button>
        </div>
      )}
      {shutdownScheduled && (
        <ScheduledShutdownBanner
          shutdownInfo={shutdownInfo}
          cancelling={cancellingShutdown}
          cancelError={cancelShutdownError}
          disabled={actionsDisabled}
          onCancel={onCancelShutdown}
        />
      )}
      {shutdownArmed && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-warning-container/70 px-4 py-3 text-xs text-on-warning-container">
          <span className="flex items-center gap-2 font-medium">
            <Power className="h-4 w-4 shrink-0" aria-hidden="true" />
            已预约完成后自动关机，任务结束后将倒计时 60 秒自动关机。
          </span>
          <Button type="button" variant="outlined" size="sm" onClick={onCancelShutdown} disabled={actionsDisabled || cancellingShutdown}>
            {cancellingShutdown && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            取消关机
          </Button>
        </div>
      )}
      {(missing || pollError) && (
        <div role="alert" className="rounded-[16px] bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          {missing ? '任务不存在或已过期，请返回课程选择。' : `${pollError}，正在自动重试获取最新数据。`}
        </div>
      )}
      {taskStatus?.status === 'completed' && !missing && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-tertiary-container px-4 py-3 text-on-tertiary-container">
          <div className="flex items-center gap-2 text-sm font-medium">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{isHomeworkList ? '作业列表已读取，请勾选待做作业' : isCatalogLike ? '资源列表已读取，请勾选目标资源' : '所有任务已完成'}</span>
          </div>
          {catalogReadyForSelection && (
            <Button type="button" variant="filled" size="sm" onClick={() => document.getElementById('resource-selection')?.scrollIntoView?.({ behavior: 'smooth' })}>
              前往选择
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      {taskStatus?.status === 'partial' && !missing && (
        <div role="status" className="flex items-center gap-2 rounded-[16px] bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>任务已结束，部分内容未完成，请核对课程明细和日志。</span>
        </div>
      )}
      {taskStatus?.status === 'cancelled' && !missing && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-[16px] bg-surface-container-high px-4 py-3 text-sm text-on-surface-variant">
          <StopCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="font-medium text-on-surface">任务已手动停止</span>
          <span className="text-xs opacity-90">已完成进度已保留。</span>
        </div>
      )}
      {hasStudyHomeworkNotice && !missing && (
        <div role="note" className="flex items-start gap-2 rounded-[16px] bg-warning-container/60 px-4 py-3 text-xs text-on-warning-container">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {savedHomeworksCount > 0
              ? `本次已处理 ${savedHomeworksCount} 项独立作业（已提交 ${submittedHomeworksCount} 项，仅暂存 ${savedOnlyHomeworksCount} 项）。`
              : '已开启独立作业同步处理，请留意暂存作业并前往学习通核对交卷。'}
          </span>
        </div>
      )}
    </div>
  );
});

export default TaskMonitorNotices;
