import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useInRouterContext, useNavigate, useParams, type NavigateFunction } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import { BookOpen, Bot, LayoutGrid, MonitorPlay, ScrollText } from 'lucide-react';
import { courseToolLabels } from '../../lib/courseTools';
import {
  Badge,
  Button,
  EmptyState,
  SegmentedButton,
  WorkspaceBar,
  WorkspacePillTrack,
  workspacePillTabClass,
} from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { validTaskId } from '../../lib/sessionStore';
import { isTerminalStatus } from '../../lib/taskPolling';
import { useSessionStore, useTaskStore, useUiStore } from '../../stores';
import { ActiveJobsCard, type ActiveJobEntry } from './ActiveJobsCard';
import type { MonitorCourseDetail } from './ChapterCourseRow';
import { ChapterProgressList, type ChapterFilter } from './ChapterProgressList';
import { CourseToolMonitor } from './CourseToolMonitor';
import type { CourseToolFollowupPayload } from './CourseToolSelection';
import { ExecutionLogViewer } from './ExecutionLogViewer';
import { LivePreviewDrawer, type LivePreviewData } from './LivePreviewDrawer';
import type { LogEntry } from './logViewerUtils';
import {
  makePreviewStatus,
  PREVIEW_DETAILS,
  PREVIEW_LOGS,
  resolveStatusInfo,
  TaskMonitorNotices,
  type MonitorTaskDetails,
  type MonitorTaskStatus,
} from './TaskMonitorNotices';
import {
  MobileCompactProgressCard,
  TaskMonitorSummary,
  type RecentTaskItem,
} from './TaskMonitorSummary';

export interface TaskMonitorPageProps {
  preview?: boolean;
  onBack?: () => void;
  onStartStudy?: (payload: CourseToolFollowupPayload) => unknown | Promise<unknown>;
  starting?: boolean;
  startError?: string;
  actionsDisabled?: boolean;
  onSelectRecentTask?: (taskId: string) => void;
}

type DesktopMonitorTab = 'all' | 'details' | 'logs';
type MobileMonitorTab = 'progress' | 'details' | 'logs';

const TOOL_TASK_TYPES = new Set([
  'visits', 'catalog', 'video_time', 'read_time', 'download', 'homework_list', 'homework',
]);
const EMPTY_COURSES: readonly MonitorCourseDetail[] = Object.freeze([]);
const toolLabelsMap: Record<string, string> = courseToolLabels;

function RouterMonitorBridge({
  navRef,
  preview,
  username,
}: {
  navRef: MutableRefObject<NavigateFunction | null>;
  preview: boolean;
  username: string;
}) {
  const navigate = useNavigate();
  const { taskId: routeTaskId } = useParams();
  const syncedRouteTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);

  useEffect(() => {
    if (preview || !routeTaskId || !validTaskId(routeTaskId)) return;
    if (syncedRouteTaskIdRef.current === routeTaskId) return;
    syncedRouteTaskIdRef.current = routeTaskId;
    const state = useTaskStore.getState();
    if (state.taskId === routeTaskId || state.recovering) return;
    const owner = state.recentTasks.find((t: RecentTaskItem) => t.taskId === routeTaskId)?.username
      || username
      || state.username
      || null;
    state.attachTask(routeTaskId, {
      username: owner,
      persist: false,
      startPolling: true,
    });
  }, [preview, routeTaskId, username]);

  return null;
}

export function TaskMonitorPage({
  preview: previewProp,
  onBack,
  onStartStudy,
  starting: externalStarting,
  startError: externalStartError = '',
  actionsDisabled: externalActionsDisabled,
  onSelectRecentTask,
}: TaskMonitorPageProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';

  const {
    taskId: storeTaskId,
    username: storeUsername,
    status,
    taskData: storeTaskData,
    details: storeDetails,
    livePreview: storeLivePreview,
    logs: storeLogs,
    logsTruncated: storeLogsTruncated,
    finalDetailsReady,
    recovering,
    recoveryError,
    pollError,
    taskNotice,
    starting: storeStarting,
    startError: storeStartError,
    stopping,
    stopError,
    cancellingShutdown,
    cancelShutdownError,
    recentTasks,
  } = useTaskStore(useShallow((s) => ({
    taskId: s.taskId,
    username: s.username,
    status: s.status,
    taskData: s.taskData as MonitorTaskStatus | null,
    details: s.details as MonitorTaskDetails | null,
    livePreview: s.livePreview as LivePreviewData | null,
    logs: s.logs as LogEntry[],
    logsTruncated: s.logsTruncated,
    finalDetailsReady: s.finalDetailsReady,
    recovering: s.recovering,
    recoveryError: s.recoveryError,
    pollError: s.pollError,
    taskNotice: s.taskNotice,
    starting: s.starting,
    startError: s.startError,
    stopping: s.stopping,
    stopError: s.stopError,
    cancellingShutdown: s.cancellingShutdown,
    cancelShutdownError: s.cancelShutdownError,
    recentTasks: s.recentTasks as RecentTaskItem[],
  })));
  const sessionUser = useSessionStore((s) => s.userInfo);
  const storePreview = useSessionStore((s) => s.previewMode);
  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);

  const preview = previewProp ?? Boolean(storePreview);
  const taskId = preview ? (storeTaskId || 'preview-task') : storeTaskId;
  const starting = externalStarting ?? storeStarting;
  const startError = externalStartError || storeStartError;
  const actionsDisabled = externalActionsDisabled ?? isLoggingOut;

  const [desktopTab, setDesktopTab] = useState<DesktopMonitorTab>('all');
  const [mobileTab, setMobileTab] = useState<MobileMonitorTab>('progress');
  const [chapterFilter, setChapterFilter] = useState<ChapterFilter>('all');
  const [expandedCourses, setExpandedCourses] = useState<Set<string>>(() => new Set());
  const [previewStatusObj] = useState<MonitorTaskStatus | null>(() => (preview ? makePreviewStatus() : null));

  // Subscribe to detail + incremental log polling on mount; preserve logs on unmount
  useEffect(() => {
    if (preview) return undefined;
    useTaskStore.getState().setDetailSubscription(true);
    return () => {
      useTaskStore.getState().setDetailSubscription(false);
    };
  }, [preview]);

  const username = storeUsername || sessionUser?.username || '';
  const taskStatus = preview ? previewStatusObj : storeTaskData;
  const taskDetails = preview ? PREVIEW_DETAILS : storeDetails;
  const logs = preview ? PREVIEW_LOGS : storeLogs;
  const logsTruncated = preview ? false : storeLogsTruncated;
  const missing = !preview && status === 'missing';
  const catalogReady = preview ? true : finalDetailsReady;

  const isToolTask = Boolean(taskStatus?.task_type && TOOL_TASK_TYPES.has(taskStatus.task_type));
  const isCatalogLike = taskStatus?.task_type === 'catalog' || taskStatus?.task_type === 'homework_list';
  const isHomeworkList = taskStatus?.task_type === 'homework_list';
  const terminal = isTerminalStatus(taskStatus?.status) || missing;
  const stopPending = stopping || taskStatus?.cancel_requested === true;
  const canStop = !preview && !terminal && !recovering && !recoveryError
    && (taskStatus?.status === 'running' || taskStatus?.status === 'interrupted');

  const knownTotal = typeof taskStatus?.total === 'number' && Number.isFinite(taskStatus.total) && taskStatus.total > 0;
  const progress = knownTotal && taskStatus?.total
    ? Math.max(0, Math.min(100, ((taskStatus.progress || 0) / taskStatus.total) * 100))
    : 0;

  const rawActiveJobs = taskDetails?.active_jobs;
  const activeJobs = useMemo<ActiveJobEntry[]>(
    () => (!terminal && rawActiveJobs ? Object.entries(rawActiveJobs) : []),
    [terminal, rawActiveJobs],
  );
  const livePreview = !preview && !missing && !terminal
    ? (taskStatus?.live_preview || taskDetails?.live_preview || storeLivePreview || null)
    : null;
  const showLivePreview = !preview && !isToolTask && !missing && !terminal;

  const statusInfo = useMemo(
    () => resolveStatusInfo({ recovering, recoveryError, missing, taskStatus, stopPending, isToolTask }),
    [recovering, recoveryError, missing, taskStatus, stopPending, isToolTask],
  );
  const pageTitle = isToolTask
    ? `${taskStatus?.task_label || (taskStatus?.task_type && toolLabelsMap[taskStatus.task_type]) || '课程工具'}进度`
    : '实时任务监控';

  const pendingFaceVerify = !preview && !missing && !terminal ? (taskStatus?.pending_face_verify || null) : null;
  const pendingQuizReview = !preview && !missing && !terminal ? (taskStatus?.pending_quiz_review || null) : null;
  const shutdownInfo = taskStatus?.shutdown || null;
  const shutdownOnComplete = taskStatus?.shutdown_on_complete === true;
  const shutdownFlags = useMemo(() => ({
    shutdownInfo,
    shutdownScheduled: !missing && shutdownInfo?.state === 'scheduled',
    shutdownCancelled: !missing && shutdownInfo?.state === 'cancelled',
    shutdownFailed: !missing && shutdownInfo?.state === 'failed',
    shutdownArmed: !missing && !terminal && shutdownOnComplete && shutdownInfo?.state !== 'cancelled',
  }), [missing, terminal, shutdownOnComplete, shutdownInfo]);
  const catalogReadyForSelection = isCatalogLike
    && catalogReady
    && (taskStatus?.status === 'completed' || taskStatus?.status === 'partial');
  const detailCourses = taskDetails?.courses || EMPTY_COURSES;

  const toggleCourse = useCallback((courseId: string) => {
    setExpandedCourses((prev) => {
      const next = new Set(prev);
      if (next.has(courseId)) next.delete(courseId);
      else next.add(courseId);
      return next;
    });
  }, []);

  const handleStop = useCallback(() => { useTaskStore.getState().stopTask().catch(() => {}); }, []);
  const handleRetryRecovery = useCallback(() => {
    if (username) useTaskStore.getState().recoverActiveTask(username, { taskId: taskId || undefined }).catch(() => {});
  }, [username, taskId]);
  const handleCancelShutdown = useCallback(() => { useTaskStore.getState().cancelShutdown().catch(() => {}); }, []);
  const handleRestoreFaceVerify = useCallback(() => { useTaskStore.getState().restoreFaceVerify(); }, []);
  const handleRestoreQuizReview = useCallback(() => { useTaskStore.getState().restoreQuizReview(); }, []);
  const handleSelectRecentTask = useCallback((nextTaskId: string) => {
    if (typeof onSelectRecentTask === 'function') {
      onSelectRecentTask(nextTaskId);
      return;
    }
    if (!validTaskId(nextTaskId) || nextTaskId === taskId) return;
    const owner = recentTasks.find((item) => item.taskId === nextTaskId)?.username || username || null;
    useTaskStore.getState().attachTask(nextTaskId, {
      username: owner,
      persist: false,
      startPolling: true,
    });
    if (navRef.current) {
      navRef.current(`/monitor/${encodeURIComponent(nextTaskId)}`);
    }
  }, [onSelectRecentTask, taskId, recentTasks, username]);
  const handleJumpToIssues = useCallback(() => {
    setChapterFilter('issues');
    setDesktopTab('details');
    setMobileTab('details');
  }, []);
  const handleBackNav = useCallback(() => {
    if (onBack) onBack();
    else if (navRef.current) navRef.current('/courses');
    else if (typeof window !== 'undefined') window.location.hash = '#/courses';
  }, [onBack]);
  const handleStartFollowup = useCallback(async (payload: CourseToolFollowupPayload) => {
    if (typeof onStartStudy === 'function') {
      return onStartStudy(payload);
    }
    if (preview) {
      navRef.current?.('/monitor');
      return { ok: true, taskId: 'preview-task' };
    }
    const user = sessionUser || (username ? { username, password: '', use_cookies: true } : null);
    if (!user) return { ok: false, skipped: true };
    const result = await useTaskStore.getState().startTask(payload, user);
    if (result?.ok && result.taskId) {
      navRef.current?.(`/monitor/${encodeURIComponent(result.taskId)}`);
    }
    return result;
  }, [onStartStudy, preview, sessionUser, username]);
  const handleOpenCopilot = useCallback(() => {
    useUiStore.getState().openCopilot({
      sourceChips: taskId
        ? [{
          id: `task-monitor:${taskId}`,
          type: 'task',
          label: `${pageTitle} · ${statusInfo.text}`,
          payload: { taskId, status: taskStatus?.status, currentCourse: taskStatus?.current_course },
        }]
        : [],
    });
  }, [taskId, pageTitle, statusInfo.text, taskStatus?.status, taskStatus?.current_course]);

  if (!preview && !taskId && !recovering) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center p-4">
        {inRouter && <RouterMonitorBridge navRef={navRef} preview={preview} username={username} />}
        <EmptyState
          icon={<MonitorPlay className="h-6 w-6" />}
          title="当前没有正在运行的任务"
          description="前往课程与启动台选择课程或课程工具后，可在此实时查看进度与执行日志。"
          action={<Button type="button" variant="filled" onClick={handleBackNav}>前往选择课程</Button>}
        />
      </div>
    );
  }

  const noticesEl = (
    <TaskMonitorNotices
      recovering={recovering}
      recoveryError={recoveryError}
      onRetryRecovery={handleRetryRecovery}
      taskNotice={taskNotice}
      stopError={stopError}
      stopPending={stopPending}
      taskStatus={taskStatus}
      pendingFaceVerify={pendingFaceVerify}
      onRestoreFaceVerify={handleRestoreFaceVerify}
      pendingQuizReview={pendingQuizReview}
      onRestoreQuizReview={handleRestoreQuizReview}
      shutdownFlags={shutdownFlags}
      cancellingShutdown={cancellingShutdown}
      cancelShutdownError={cancelShutdownError}
      actionsDisabled={actionsDisabled}
      onCancelShutdown={handleCancelShutdown}
      missing={missing}
      pollError={pollError}
      isToolTask={isToolTask}
      isCatalogLike={isCatalogLike}
      isHomeworkList={isHomeworkList}
      catalogReadyForSelection={catalogReadyForSelection}
    />
  );

  const summaryProps = {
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
    stopPending,
    onStop: handleStop,
    onBack: handleBackNav,
    catalogReadyForSelection,
    onJumpToIssues: handleJumpToIssues,
    recentTasks,
    onSelectRecentTask: handleSelectRecentTask,
    shutdownFlags,
  };

  const toolMonitorEl = isToolTask ? (
    <CourseToolMonitor
      taskId={taskId}
      username={username}
      taskStatus={taskStatus}
      tool={taskDetails?.tool}
      catalogReady={catalogReady}
      onStartStudy={handleStartFollowup}
      starting={starting}
      startError={startError}
      disabled={actionsDisabled || recovering || Boolean(recoveryError) || missing}
    />
  ) : null;

  const chapterListEl = (
    <ChapterProgressList
      courses={detailCourses}
      expandedCourses={expandedCourses}
      onToggleCourse={toggleCourse}
      currentCourse={taskStatus?.current_course || ''}
      currentChapter={taskStatus?.current_chapter || ''}
      filter={chapterFilter}
      onFilterChange={setChapterFilter}
    />
  );

  if (isCompact) {
    const progressText = knownTotal
      ? `${taskStatus?.progress || 0} / ${taskStatus?.total} ${isToolTask ? '条目' : '课程'}`
      : '等待进度';

    return (
      <div className="flex min-h-[calc(100dvh-132px)] flex-col gap-3 p-3">
        {inRouter && <RouterMonitorBridge navRef={navRef} preview={preview} username={username} />}
        <MobileCompactProgressCard
          title={pageTitle}
          statusInfo={statusInfo}
          knownTotal={knownTotal}
          progress={progress}
          progressText={progressText}
          currentCourse={taskStatus?.current_course}
          currentChapter={taskStatus?.current_chapter}
          canStop={canStop}
          stopPending={stopPending}
          onStop={handleStop}
        />

        {noticesEl}

        <SegmentedButton
          fullWidth
          size="sm"
          ariaLabel="任务视图切换"
          value={mobileTab}
          onChange={(value) => {
            if (value === 'progress' || value === 'details' || value === 'logs') {
              setMobileTab(value);
            }
          }}
          options={[
            { value: 'progress', label: catalogReadyForSelection ? '进度 •' : '进度' },
            { value: 'details', label: '明细' },
            { value: 'logs', label: `日志 (${logs.length})` },
          ]}
        />

        {mobileTab === 'progress' && (
          <div className="space-y-3 pb-4">
            {toolMonitorEl}
            <ActiveJobsCard activeJobs={activeJobs} />
            {showLivePreview && (
              <LivePreviewDrawer livePreview={livePreview} taskStatus={taskStatus?.status} />
            )}
            <TaskMonitorSummary {...summaryProps} canStop={false} hideProgressCard />
          </div>
        )}

        {mobileTab === 'details' && (
          <div>{chapterListEl}</div>
        )}

        {mobileTab === 'logs' && (
          <div
            data-testid="mobile-log-viewer-container"
            className="flex h-[calc(100dvh-var(--app-bottom-dock-offset,92px)-240px)] min-h-[260px] max-h-[64dvh] flex-col"
          >
            <ExecutionLogViewer logs={logs} truncated={logsTruncated} fillHeight />
          </div>
        )}
      </div>
    );
  }

  const desktopViewTabs: ReadonlyArray<{
    value: DesktopMonitorTab;
    label: string;
    icon: typeof LayoutGrid;
  }> = [
    { value: 'all', label: '全部视图', icon: LayoutGrid },
    { value: 'details', label: `课程明细 (${taskDetails?.courses?.length || 0})`, icon: BookOpen },
    { value: 'logs', label: `执行日志 (${logs.length})`, icon: ScrollText },
  ];

  return (
    <div className="flex min-h-full w-full flex-col" data-testid="task-monitor-page">
      {inRouter && <RouterMonitorBridge navRef={navRef} preview={preview} username={username} />}

      {/* Unified Sticky Workspace Bar (52px) */}
      <WorkspaceBar data-testid="monitor-workspace-bar">
        <div
          role="radiogroup"
          aria-label="明细与日志切换"
          className="no-scrollbar flex max-w-full min-w-0 items-center overflow-x-auto"
        >
          <WorkspacePillTrack>
            {desktopViewTabs.map((item) => {
              const Icon = item.icon;
              const active = desktopTab === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setDesktopTab(item.value)}
                  className={workspacePillTabClass(active, 'tnum')}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </WorkspacePillTrack>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div className="hidden items-center gap-2 md:flex">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-on-surface-variant">
              <MonitorPlay className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate">{pageTitle}</span>
            </span>
            <Badge variant={statusInfo.badgeVariant} size="sm">{statusInfo.text}</Badge>
          </div>

          <Button
            type="button"
            variant="tonal"
            size="sm"
            onClick={handleOpenCopilot}
            className="h-7 px-2.5 text-xs"
          >
            <Bot className="h-3.5 w-3.5" aria-hidden="true" />
            <span>AI 助手</span>
          </Button>
        </div>
      </WorkspaceBar>

      <div className="flex w-full flex-col gap-4 p-4 sm:p-5 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1 space-y-4">
          {noticesEl}
          {toolMonitorEl}
          <ActiveJobsCard activeJobs={activeJobs} />
          {showLivePreview && (
            <LivePreviewDrawer livePreview={livePreview} taskStatus={taskStatus?.status} />
          )}

          {(desktopTab === 'all' || desktopTab === 'details') && chapterListEl}
          {(desktopTab === 'all' || desktopTab === 'logs') && (
            <ExecutionLogViewer logs={logs} truncated={logsTruncated} />
          )}
        </div>

        <TaskMonitorSummary {...summaryProps} canStop={canStop} />
      </div>
    </div>
  );
}

export default TaskMonitorPage;
