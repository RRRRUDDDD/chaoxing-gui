import { memo, useState } from 'react';
import { AlertCircle, ArrowLeft, ChevronDown, Clock, History } from 'lucide-react';
import CountUp from '../../components/CountUp';
import { courseToolLabels } from '../../lib/courseTools';
import { ShutdownStatusText } from '../../components/ShutdownBanner';
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Progress,
} from '../../components/ui';
import { cn } from '../../lib/utils';
import { formatToolAmount } from './CourseToolResults';
import {
  CourseCompletionStatsCard,
  ManualReviewTaskList,
  resolveCompletionStats,
  resolveManualReviewTasks,
} from './TaskCompletionSummaryCards';
import {
  MobileCompactProgressCard,
  StopTaskButton,
  type MonitorStatusInfo,
} from './TaskMonitorHeaderCards';
import type {
  MonitorTaskDetails,
  MonitorTaskStatus,
  ShutdownFlags,
} from './TaskMonitorNotices';

export { MobileCompactProgressCard };

export interface RecentTaskItem {
  taskId: string;
  username?: string | null;
  taskType?: string | null;
  status?: string | null;
  updatedAt?: number;
}

export interface TaskMonitorSummaryProps {
  taskId: string | null;
  taskStatus?: MonitorTaskStatus | null;
  taskDetails?: MonitorTaskDetails | null;
  statusInfo: MonitorStatusInfo;
  isToolTask: boolean;
  isCatalogLike: boolean;
  isHomeworkList: boolean;
  knownTotal: boolean;
  progress: number;
  terminal: boolean;
  canStop: boolean;
  stopPending: boolean;
  onStop?: () => void;
  onBack?: () => void;
  catalogReadyForSelection: boolean;
  onJumpToIssues?: () => void;
  recentTasks?: RecentTaskItem[];
  onSelectRecentTask?: (taskId: string) => void;
  shutdownFlags: ShutdownFlags;
  hideProgressCard?: boolean;
}

const toolLabelsMap: Record<string, string> = courseToolLabels;

export const TaskMonitorSummary = memo(function TaskMonitorSummary({
  taskId,
  taskStatus,
  taskDetails,
  statusInfo,
  isToolTask,
  isCatalogLike,
  isHomeworkList,
  knownTotal,
  progress,
  terminal,
  canStop,
  stopPending,
  onStop,
  onBack,
  catalogReadyForSelection,
  onJumpToIssues,
  recentTasks = [],
  onSelectRecentTask,
  shutdownFlags,
  hideProgressCard = false,
}: TaskMonitorSummaryProps) {
  const [metaOpen, setMetaOpen] = useState(false);

  const stats = taskStatus?.stats || null;
  const totalHomeworks = stats?.total_homeworks || 0;
  const savedHomeworks = (stats?.saved_homeworks || 0) + (stats?.partial_homeworks || 0);
  const submittedHomeworks = stats?.submitted_homeworks || 0;
  const issueCount = stats
    ? (stats.failed_chapters || 0)
      + (stats.skipped_chapters || 0)
      + (stats.failed_tasks || 0)
      + (stats.skipped_tasks || 0)
      + (stats.failed_courses || 0)
      + (stats.failed_homeworks || 0)
      + (stats.skipped_homeworks || 0)
      + (stats.partial_homeworks || 0)
    : 0;

  const { shutdownArmed, shutdownScheduled, shutdownCancelled, shutdownFailed, shutdownInfo } = shutdownFlags;
  const completionStats = resolveCompletionStats(taskStatus, taskDetails);
  const manualReviewTasks = resolveManualReviewTasks(taskStatus, taskDetails);

  const detailStatRows: [string, number | undefined][] = stats ? [
    ['无任务章节', stats.empty_chapters],
    ['失败章节', stats.failed_chapters],
    ['跳过章节', stats.skipped_chapters],
    ['失败任务', stats.failed_tasks],
    ['跳过任务', stats.skipped_tasks],
    ['已提交作业', submittedHomeworks],
    ['部分处理作业', stats.partial_homeworks],
    ['失败作业', stats.failed_homeworks],
  ] : [];

  return (
    <aside
      aria-label="任务摘要面板"
      className="flex w-full shrink-0 flex-col gap-4 rounded-[16px] bg-app-card-tonal p-4 sm:p-5 lg:sticky lg:top-[68px] lg:w-[328px] xl:w-[344px]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold text-on-surface">当前进度</h2>
          <Badge variant={statusInfo.badgeVariant} size="sm">{statusInfo.text}</Badge>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="text" size="sm" aria-label="近期任务历史">
              <History className="h-3.5 w-3.5" aria-hidden="true" />
              近期任务
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel>本会话近期任务</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {recentTasks.length === 0 ? (
              <DropdownMenuItem disabled>暂无历史任务记录</DropdownMenuItem>
            ) : (
              recentTasks.slice(0, 5).map((item) => (
                <DropdownMenuItem
                  key={item.taskId}
                  disabled={!onSelectRecentTask || item.taskId === taskId}
                  onSelect={() => onSelectRecentTask?.(item.taskId)}
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-xs font-medium">
                      {(item.taskType && toolLabelsMap[item.taskType]) || '学习任务'} · {item.taskId.slice(0, 8)}
                    </span>
                    <span className="text-[11px] text-on-surface-variant">
                      {item.taskId === taskId ? '当前查看中' : (item.status || '未知状态')}
                    </span>
                  </div>
                </DropdownMenuItem>
              ))
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {!hideProgressCard && (
        <div className="space-y-2 rounded-[16px] bg-app-canvas p-4">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs text-on-surface-variant tnum">
              {knownTotal ? `${taskStatus?.progress || 0} / ${taskStatus?.total} ${isToolTask ? '条目' : '课程'}` : '等待进度总量'}
            </span>
            <span className="text-lg font-semibold text-primary tnum">
              {knownTotal ? `${Math.round(progress)}%` : '--'}
            </span>
          </div>

          <Progress value={knownTotal ? progress : null} indeterminate={!knownTotal} size="md" ariaLabel={isToolTask ? '整体任务进度' : '整体学习进度'} />

          {taskId && (
            <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-on-surface-variant">
              <span className="shrink-0">任务 ID</span>
              <div className="flex min-w-0 items-center gap-1">
                <span className="selectable-content truncate font-mono text-on-surface" title={taskId}>
                  {taskId}
                </span>
                <CopyButton text={taskId} label="复制" copiedLabel="已复制" size="xs" />
              </div>
            </div>
          )}

          {!terminal && taskStatus?.current_course && (
            <div className="mt-3 rounded-[12px] bg-surface-container p-3">
              <p className="text-[11px] font-medium text-primary">{isToolTask ? '正在处理' : '正在学习'}</p>
              <p className="mt-0.5 truncate text-sm font-medium text-on-surface" title={taskStatus.current_course}>
                {taskStatus.current_course}
              </p>
              {taskStatus.current_chapter && (
                <p className="mt-0.5 line-clamp-2 text-xs text-on-surface-variant" title={taskStatus.current_chapter}>
                  {taskStatus.current_chapter}
                </p>
              )}
              {isToolTask && taskStatus.current_task && (
                <p className="mt-1 break-words text-[11px] text-on-surface-variant">{taskStatus.current_task}</p>
              )}
            </div>
          )}

          {taskStatus?.error && (
            <div role="alert" className="mt-3 flex items-start gap-2 rounded-[12px] bg-error-container p-3 text-xs text-on-error-container">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <p className="min-w-0 break-words leading-relaxed">{taskStatus.error}</p>
            </div>
          )}
        </div>
      )}

      {hideProgressCard && (taskId || taskStatus?.error) && (
        <div className="space-y-2 rounded-[16px] bg-app-canvas px-4 py-3">
          {taskId && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-on-surface-variant">
              <span className="shrink-0">任务 ID</span>
              <div className="flex min-w-0 items-center gap-1">
                <span className="selectable-content truncate font-mono text-on-surface" title={taskId}>
                  {taskId}
                </span>
                <CopyButton text={taskId} label="复制" copiedLabel="已复制" size="xs" />
              </div>
            </div>
          )}
          {taskStatus?.error && (
            <div role="alert" className="flex items-start gap-2 rounded-[12px] bg-error-container p-3 text-xs text-on-error-container">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <p className="min-w-0 break-words leading-relaxed">{taskStatus.error}</p>
            </div>
          )}
        </div>
      )}

      {!isToolTask && stats && (
        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-[16px] bg-app-canvas p-3.5">
            <p className="text-xs text-on-surface-variant">已完成章节</p>
            <p className="mt-1 text-base font-semibold text-on-surface tnum">
              <CountUp value={stats.completed_chapters || 0} />
              <span className="ml-1 text-xs font-normal text-on-surface-variant">/ {stats.total_chapters || 0}</span>
            </p>
          </div>
          <div className="rounded-[16px] bg-app-canvas p-3.5">
            <p className="text-xs text-on-surface-variant">已完成任务</p>
            <p className="mt-1 text-base font-semibold text-on-surface tnum">
              <CountUp value={stats.completed_tasks || 0} />
              <span className="ml-1 text-xs font-normal text-on-surface-variant">/ {stats.total_tasks || 0}</span>
            </p>
          </div>
          <div className="rounded-[16px] bg-app-canvas p-3.5">
            <p className="text-xs text-on-surface-variant">独立作业</p>
            <p className="mt-1 text-base font-semibold text-on-surface tnum">
              <CountUp value={savedHomeworks} />
              <span className="ml-1 text-xs font-normal text-on-surface-variant">/ {totalHomeworks}</span>
            </p>
          </div>
          <button
            type="button"
            disabled={issueCount === 0 || !onJumpToIssues}
            onClick={onJumpToIssues}
            className={cn(
              'md-state-layer rounded-[16px] p-3.5 text-left transition-colors',
              issueCount > 0 ? 'bg-warning-container text-on-warning-container' : 'bg-app-canvas text-on-surface',
            )}
          >
            <p className={cn('text-xs', issueCount > 0 ? 'text-on-warning-container' : 'text-on-surface-variant')}>异常与跳过</p>
            <p className="mt-1 text-base font-semibold tnum"><CountUp value={issueCount} /></p>
          </button>
        </div>
      )}

      {!isToolTask && <CourseCompletionStatsCard completionStats={completionStats} />}
      <ManualReviewTaskList manualReviewTasks={manualReviewTasks} />

      <Collapsible open={metaOpen} onOpenChange={setMetaOpen}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="md-state-layer flex w-full items-center justify-between rounded-[14px] bg-app-canvas px-4 py-2.5 text-xs font-medium text-on-surface-variant hover:text-on-surface"
          >
            <span className="flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              任务元信息与详细统计
            </span>
            <ChevronDown className={cn('h-4 w-4 transition-transform', metaOpen && 'rotate-180')} aria-hidden="true" />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-2 rounded-[16px] bg-app-canvas p-4 text-xs">
          <dl className="space-y-2.5">
            {isToolTask && (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-on-surface-variant">
                  {isHomeworkList ? '已读取作业' : taskStatus?.task_type === 'catalog' ? '已读取资源' : '累计执行量'}
                </dt>
                <dd className="font-medium text-on-surface tnum">
                  {isCatalogLike
                    ? taskDetails?.tool?.resources?.length || 0
                    : formatToolAmount(taskDetails?.tool?.completed_units ?? 0, taskDetails?.tool?.unit)}
                </dd>
              </div>
            )}

            {taskId && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-on-surface-variant">任务 ID</dt>
                  <CopyButton text={taskId} label="复制" copiedLabel="已复制" size="xs" />
                </div>
                <dd className="selectable-content break-all rounded-[8px] bg-surface-container px-2.5 py-1.5 font-mono text-[11px] text-on-surface">
                  {taskId}
                </dd>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <dt className="text-on-surface-variant">开始时间</dt>
              <dd className="font-medium text-on-surface tnum">
                {taskStatus?.start_time ? new Date(taskStatus.start_time * 1000).toLocaleString('zh-CN') : '-'}
              </dd>
            </div>

            {(shutdownArmed || shutdownScheduled || shutdownCancelled || shutdownFailed) && (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-on-surface-variant">完成后关机</dt>
                <dd className="font-medium text-warning tnum">
                  <ShutdownStatusText
                    shutdownScheduled={shutdownScheduled}
                    shutdownArmed={shutdownArmed}
                    shutdownCancelled={shutdownCancelled}
                    shutdownInfo={shutdownInfo}
                  />
                </dd>
              </div>
            )}

            {!isToolTask && stats && (
              <div className="space-y-1.5 border-t border-outline-variant/60 pt-2.5">
                {detailStatRows.filter(([, val]) => Number(val) > 0).map(([label, val]) => (
                  <div key={label} className="flex items-center justify-between">
                    <dt className="text-on-surface-variant">{label}</dt>
                    <dd className="font-semibold text-on-surface tnum">{val}</dd>
                  </div>
                ))}
              </div>
            )}
          </dl>
        </CollapsibleContent>
      </Collapsible>

      <div className="flex flex-col gap-2 pt-1">
        <StopTaskButton canStop={canStop} stopPending={stopPending} onStop={onStop} size="md" className="w-full" />
        {onBack && (
          <Button type="button" variant={terminal && !catalogReadyForSelection ? 'tonal' : 'outlined'} size="md" className="w-full" onClick={onBack}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            返回课程选择
          </Button>
        )}
      </div>
    </aside>
  );
});

export default TaskMonitorSummary;
