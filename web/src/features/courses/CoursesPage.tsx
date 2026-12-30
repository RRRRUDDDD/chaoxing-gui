import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useInRouterContext, useNavigate, type NavigateFunction } from 'react-router-dom';
import { AlertCircle, ChevronRight, Loader2, Play } from 'lucide-react';
import { toast } from 'sonner';
import { Button, ResponsiveSheet } from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { isAndroidShell } from '../../lib/androidBridge';
import { configSnapshot, defaultSettings } from '../../lib/courseSelection';
import { cn } from '../../lib/utils';
import { useSessionStore, useTaskStore, useUiStore } from '../../stores';
import { getAuthErrorMessage, isTransientNetworkError } from '../../stores/useSessionStore';
import { CourseListPanel } from './CourseListPanel';
import { MobileCoursesBar } from './MobileCoursesBar';
import { StudyConfigPanel } from './StudyConfigPanel';
import {
  COURSE_TOOL_LABELS,
  PREVIEW_COURSES,
  TASK_HEADINGS,
  defaultToolOptions,
  validateHomeworkUrlOptions,
  validateReadUrlOptions,
  validateVisits,
  type CourseItem,
  type CourseTaskType,
  type StudySettings,
  type ToolOptions,
} from './courseToolHelpers';
import {
  buildStartTaskPayload,
  fetchAccountCoursesAndConfig,
  getMobileConfigSummary,
  getStartButtonLabel,
  getTargetSummaryText,
  type StartTaskPayload,
} from './taskLaunchHelpers';
import { useAutoSaveConfig, type SaveStatus } from './useAutoSaveConfig';

export interface CoursesUserInfo {
  username: string;
  password?: string;
  use_cookies?: boolean;
  display_name?: string;
}

export interface CoursesPageProps {
  userInfo?: CoursesUserInfo | null;
  preview?: boolean;
  active?: boolean;
  onStartStudy?: (payload: StartTaskPayload) => void | Promise<unknown>;
  starting?: boolean;
  startError?: string;
  notice?: string;
}

interface CoursesPageContentProps extends CoursesPageProps {
  userInfo: CoursesUserInfo;
  preview: boolean;
  onReload: () => void;
}

interface CoursesDraft {
  username: string;
  preview: boolean;
  courses: CourseItem[];
  selectedCourses: string[];
  settings: StudySettings;
  taskType: CourseTaskType;
  toolOptions: ToolOptions;
  savedSnapshot: string | null;
  saveStatus: SaveStatus | null;
}

function RouterNavBridge({ navRef }: { navRef: MutableRefObject<NavigateFunction | null> }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);
  return null;
}

function CoursesPageContent({
  userInfo,
  preview = false,
  active = true,
  onStartStudy,
  onReload,
  starting: externalStarting,
  startError: externalStartError = '',
  notice: externalNotice = '',
}: CoursesPageContentProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const sizeClass = useWindowSizeClass();
  const isDesktopDual = sizeClass === 'large' || sizeClass === 'expanded';
  const isCompact = sizeClass === 'compact';

  const taskId = useTaskStore((s) => s.taskId);
  const isRunning = useTaskStore((s) => s.isRunning);
  const taskNotice = useTaskStore((s) => s.taskNotice);
  const storeStarting = useTaskStore((s) => s.starting);
  const storeStartError = useTaskStore((s) => s.startError);
  const expiredTaskMessage = useTaskStore((s) => s.expiredTaskMessage);
  const recoveryError = useTaskStore((s) => s.recoveryError);
  const pollError = useTaskStore((s) => s.pollError);

  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);
  const sessionError = useSessionStore((s) => s.sessionError);
  const setSettingsReturnTo = useUiStore((s) => s.setSettingsReturnTo);

  const username = userInfo?.username || '';
  const password = userInfo?.password || '';
  const useCookies = userInfo?.use_cookies === true;

  const [initialDraft] = useState<CoursesDraft | null>(() => {
    const draft = useTaskStore.getState().coursesDraft as CoursesDraft | null | undefined;
    if (draft && draft.username === username && draft.preview === preview) {
      return draft;
    }
    return null;
  });

  const [courses, setCourses] = useState<CourseItem[]>(() => (
    initialDraft ? initialDraft.courses : (preview ? [...PREVIEW_COURSES] : [])
  ));
  const [selectedCourses, setSelectedCourses] = useState<string[]>(() => (
    initialDraft ? initialDraft.selectedCourses : []
  ));
  const [settings, setSettings] = useState<StudySettings>(() => (
    initialDraft ? initialDraft.settings : (defaultSettings() as StudySettings)
  ));
  const [taskType, setTaskType] = useState<CourseTaskType>(() => (
    initialDraft ? initialDraft.taskType : 'study'
  ));
  const [toolOptions, setToolOptions] = useState<ToolOptions>(() => (
    initialDraft ? initialDraft.toolOptions : defaultToolOptions()
  ));
  const [loading, setLoading] = useState(() => (!preview && !initialDraft));
  const [loadError, setLoadError] = useState('');
  const [loadedAccount, setLoadedAccount] = useState<string | null>(() => (
    (preview || initialDraft) ? username : null
  ));
  const [invalidFields, setInvalidFields] = useState<Record<string, boolean>>({});
  const [sheetOpen, setSheetOpen] = useState(false);

  const starting = externalStarting ?? storeStarting;
  const startError = externalStartError || sessionError || storeStartError || expiredTaskMessage || recoveryError || pollError;
  const notice = externalNotice || taskNotice;

  const setFieldValid = useCallback((field: string, valid: boolean) => {
    setInvalidFields((current) => {
      if (Boolean(current[field]) === !valid) return current;
      const next = { ...current };
      if (valid) delete next[field];
      else next[field] = true;
      return next;
    });
  }, []);

  const hasInvalidFields = Object.keys(invalidFields).length > 0;
  const canPersist = !isLoggingOut && !loading && !loadError && loadedAccount === username;
  const canAutoSave = active && canPersist && !hasInvalidFields;

  const {
    savedSnapshot,
    setSavedSnapshot,
    saving,
    saveStatus,
    retry: retrySave,
    flush: flushAutoSave,
  } = useAutoSaveConfig({
    username,
    settings,
    selectedCourses,
    initialSavedSnapshot: initialDraft
      ? initialDraft.savedSnapshot
      : (preview ? configSnapshot(defaultSettings(), username, []) : null),
    initialSaveStatus: initialDraft ? initialDraft.saveStatus : null,
    enabled: canAutoSave,
    canPersist,
    preview,
  });

  useEffect(() => {
    useTaskStore.getState().setShutdownOnComplete(!isAndroidShell() && settings.shutdown_on_complete === true);
  }, [settings.shutdown_on_complete]);

  useEffect(() => {
    if (!username || loading || loadError || loadedAccount !== username) return;
    useTaskStore.getState().setCoursesDraft({
      username,
      preview,
      courses,
      selectedCourses,
      settings,
      taskType,
      toolOptions,
      savedSnapshot,
      saveStatus,
    });
  }, [
    username,
    preview,
    loading,
    loadError,
    loadedAccount,
    courses,
    selectedCourses,
    settings,
    taskType,
    toolOptions,
    savedSnapshot,
    saveStatus,
  ]);

  useEffect(() => {
    if (preview || !username || initialDraft) return undefined;
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await fetchAccountCoursesAndConfig({
          username,
          password,
          useCookies,
          signal: controller.signal,
        });
        if (!result || controller.signal.aborted) return;
        setCourses(result.courses);
        setSettings(result.settings);
        setSelectedCourses(result.selectedIds);
        setSavedSnapshot(configSnapshot(result.settings, username, result.selectedIds));
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          if (isTransientNetworkError(err)) {
            const { message } = useSessionStore.getState().recordAuthError(err);
            setLoadError(message);
          } else {
            const errMsg = err instanceof Error ? err.message : '';
            setLoadError(getAuthErrorMessage(err, errMsg || '获取课程失败，请重试'));
          }
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoadedAccount(username);
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [username, password, useCookies, preview, initialDraft, setSavedSnapshot]);

  const videoFullCourseMode = taskType === 'video_time' && toolOptions.videoMode === 'full_course';
  const readUrlMode = taskType === 'read_time' && toolOptions.readMode === 'url';
  const homeworkUrlMode = taskType === 'homework' && toolOptions.homeworkMode === 'url';
  const isLinkMode = readUrlMode || homeworkUrlMode;

  const readValidation = useMemo(() => (readUrlMode ? validateReadUrlOptions(toolOptions) : null), [readUrlMode, toolOptions]);
  const homeworkValidation = useMemo(() => (homeworkUrlMode ? validateHomeworkUrlOptions(toolOptions) : null), [homeworkUrlMode, toolOptions]);

  const validOptions = taskType === 'visits'
    ? Object.values(validateVisits(toolOptions)).every((err) => !err)
    : readUrlMode
      ? Boolean(readValidation?.analysis?.isValidForRun && !readValidation?.minutes)
      : homeworkUrlMode
        ? Boolean(homeworkValidation?.analysis?.isValidForRun)
        : true;

  const parsedReadUrls = readValidation?.analysis?.validUrls ?? [];
  const parsedHomeworkUrls = homeworkValidation?.analysis?.validUrls ?? [];
  const selectedCount = selectedCourses.length;
  const canSelect = active && canPersist;
  const hasTarget = readUrlMode ? parsedReadUrls.length > 0 : homeworkUrlMode ? parsedHomeworkUrls.length > 0 : courses.length > 0 && selectedCount > 0;
  const canStart = canSelect && hasTarget && validOptions && !hasInvalidFields && !starting && !isRunning;

  const startLabel = getStartButtonLabel(taskType, { homeworkUrlMode, videoFullCourseMode, readUrlMode });
  const targetSummary = getTargetSummaryText({ isRunning, readUrlMode, homeworkUrlMode, parsedReadUrls, parsedHomeworkUrls, selectedCount });
  const mobileSummaryText = getMobileConfigSummary(taskType, settings);

  const navigateToSettings = useCallback(async (targetPath: string) => {
    await flushAutoSave();
    setSettingsReturnTo('/courses');
    setSheetOpen(false);
    navRef.current?.(targetPath);
  }, [flushAutoSave, setSettingsReturnTo]);

  const navigateToMonitor = useCallback(() => {
    setSheetOpen(false);
    navRef.current?.(taskId ? `/monitor/${encodeURIComponent(taskId)}` : '/monitor');
  }, [taskId]);

  const handleStart = async () => {
    if (!canStart) return;
    void flushAutoSave();
    const taskPayload = buildStartTaskPayload({ taskType, settings, selectedCourses, toolOptions, parsedReadUrls, parsedHomeworkUrls });
    if (typeof onStartStudy === 'function') {
      setSheetOpen(false);
      onStartStudy(taskPayload);
      return;
    }
    if (preview) {
      setSheetOpen(false);
      navRef.current?.('/monitor');
      return;
    }
    const willNavigate = Boolean(navRef.current);
    const result = await useTaskStore.getState().startTask(taskPayload, userInfo, {
      waitForDetailSubscription: willNavigate,
    });
    if (result?.ok && result.taskId) {
      setSheetOpen(false);
      if (navRef.current) {
        navRef.current(`/monitor/${encodeURIComponent(result.taskId)}`);
      } else if (willNavigate) {
        useTaskStore.getState().ensurePolling();
      }
    } else if (!isDesktopDual) {
      const errMsg = useTaskStore.getState().startError || useSessionStore.getState().sessionError;
      if (errMsg) toast.error(errMsg);
    }
  };

  const configPanelProps = {
    taskType,
    settings,
    onSettingsChange: setSettings,
    toolOptions,
    onToolOptionsChange: setToolOptions,
    onFieldValidity: setFieldValid,
    onOpenEngineSettings: () => void navigateToSettings('/settings/engine'),
    onOpenNotificationSettings: () => void navigateToSettings('/settings/preferences'),
    onStart: () => void handleStart(),
    startLabel,
    targetSummary,
    canStart,
    starting,
    taskRunning: isRunning,
    hasActiveTask: Boolean(taskId),
    onViewRunningTask: navigateToMonitor,
    startError,
    notice,
    saving,
    saveStatus,
    onRetrySave: () => void retrySave(),
    loading,
    disabled: starting || isLoggingOut || Boolean(loadError),
  };

  return (
    <div className={cn('flex w-full min-w-0 flex-col bg-surface-container text-on-surface', isDesktopDual ? 'h-full min-h-0 p-3 xl:p-4' : 'min-h-full p-2.5 pb-24')}>
      {inRouter && <RouterNavBridge navRef={navRef} />}

      <header className="mb-2 flex shrink-0 items-center justify-between gap-3 px-1 sm:mb-3">
        <h1 className="min-w-0 truncate text-base font-semibold tracking-tight text-on-surface sm:text-xl">
          {TASK_HEADINGS[taskType]}
        </h1>
      </header>

      {!isDesktopDual && (startError || notice) && (
        <div className="mb-2.5 space-y-2 px-0.5">
          {startError && (
            <div
              role="alert"
              data-testid="mobile-start-error"
              className="flex items-start gap-2 rounded-[14px] bg-error-container px-3.5 py-2.5 text-xs leading-relaxed text-on-error-container"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{startError}</span>
            </div>
          )}
          {notice && (
            <div
              role="status"
              data-testid="mobile-start-notice"
              className="flex items-start gap-2 rounded-[14px] bg-warning-container px-3.5 py-2.5 text-xs leading-relaxed text-on-warning-container"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">{notice}</span>
            </div>
          )}
        </div>
      )}

      <div className={cn('flex min-h-0 min-w-0 flex-1 gap-3 xl:gap-4', isDesktopDual ? 'flex-row overflow-hidden' : 'flex-col')}>
        <CourseListPanel
          courses={courses}
          selectedCourses={selectedCourses}
          onSelectedCoursesChange={setSelectedCourses}
          taskType={taskType}
          onTaskTypeChange={setTaskType}
          disabled={starting || isLoggingOut || Boolean(loadError)}
          canSelect={canSelect}
          loading={loading}
          loadError={loadError}
          onReload={onReload}
          isDesktopDual={isDesktopDual}
          isLinkMode={isLinkMode}
          onOpenLinkConfig={!isDesktopDual ? () => setSheetOpen(true) : undefined}
          linkModeHint={homeworkUrlMode
            ? (isDesktopDual
              ? '当前为按作业链接执行模式，无需勾选课程，请在右侧粘贴作业链接'
              : '当前为按作业链接执行模式，无需勾选课程，点击右侧按钮或下方参数栏粘贴作业链接')
            : (isDesktopDual
              ? '当前为按章节链接执行模式，无需勾选课程，请在右侧粘贴章节链接'
              : '当前为按章节链接执行模式，无需勾选课程，点击右侧按钮或下方参数栏粘贴章节链接')}
        />

        {isDesktopDual && <StudyConfigPanel {...configPanelProps} className="w-[356px] shrink-0 xl:w-[380px]" />}
      </div>

      {!isDesktopDual && (!loading || isRunning) && (
        <>
          <MobileCoursesBar
            isCompact={isCompact}
            isRunning={isRunning}
            summaryText={mobileSummaryText}
            startLabel={startLabel}
            selectedCount={selectedCount}
            isLinkMode={isLinkMode}
            canStart={canStart}
            starting={starting}
            onOpenConfig={() => setSheetOpen(true)}
            onStart={() => void handleStart()}
            onOpenMonitor={navigateToMonitor}
          />

          <ResponsiveSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            title={`${COURSE_TOOL_LABELS[taskType]}配置`}
            bodyClassName="p-0"
            footer={(
              <div className="space-y-2">
                {(isRunning || Boolean(taskId)) && (
                  <Button
                    type="button"
                    variant={isRunning ? 'tonal' : 'outlined'}
                    size="default"
                    className="w-full"
                    onClick={navigateToMonitor}
                  >
                    <span>{isRunning ? '返回运行任务' : '查看上次任务'}</span>
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}

                <Button type="button" variant="filled" size="lg" className="h-12 w-full" disabled={!canStart} onClick={() => void handleStart()}>
                  {starting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      <span>任务启动中</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-4 w-4" aria-hidden="true" />
                      <span>{startLabel}</span>
                    </>
                  )}
                </Button>

                {targetSummary && <p className="text-center text-xs text-on-surface-variant tnum">{targetSummary}</p>}

                {startError && (
                  <div role="alert" className="flex items-start gap-2 rounded-[12px] bg-error-container px-3 py-2 text-xs leading-relaxed text-on-error-container">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words">{startError}</span>
                  </div>
                )}

                {notice && (
                  <div role="alert" className="flex items-start gap-2 rounded-[12px] bg-warning-container px-3 py-2 text-xs leading-relaxed text-on-warning-container">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words">{notice}</span>
                  </div>
                )}
              </div>
            )}
          >
            <StudyConfigPanel
              {...configPanelProps}
              showHeader={false}
              showFooter={false}
              embeddedInSheet
              className="rounded-none bg-transparent"
            />
          </ResponsiveSheet>
        </>
      )}
    </div>
  );
}

export function CoursesPage(props: CoursesPageProps) {
  const storeUser = useSessionStore((s) => s.userInfo);
  const storePreview = useSessionStore((s) => s.previewMode);
  const [loadVersion, setLoadVersion] = useState(0);

  const userInfo: CoursesUserInfo = props.userInfo ?? storeUser ?? { username: '', password: '', use_cookies: true };
  const preview = props.preview ?? Boolean(storePreview);
  const reload = useCallback(() => {
    useTaskStore.getState().setCoursesDraft(null);
    setLoadVersion((value) => value + 1);
  }, []);
  const identity = `${userInfo.username}:${userInfo.use_cookies === true}:${preview}:${loadVersion}`;

  return <CoursesPageContent key={identity} {...props} userInfo={userInfo} preview={preview} onReload={reload} />;
}

export default CoursesPage;
