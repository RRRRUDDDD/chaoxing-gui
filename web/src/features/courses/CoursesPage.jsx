import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { ResponsiveSheet } from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { configSnapshot, defaultSettings } from '../../lib/courseSelection';
import { cn } from '../../lib/utils';
import { useSessionStore, useTaskStore, useUiStore } from '../../stores';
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
} from './courseToolHelpers';
import {
  buildStartTaskPayload,
  fetchAccountCoursesAndConfig,
  getMobileConfigSummary,
  getStartButtonLabel,
  getTargetSummaryText,
} from './taskLaunchHelpers';
import { useAutoSaveConfig } from './useAutoSaveConfig';

function RouterNavBridge({ navRef }) {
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
}) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);
  const sizeClass = useWindowSizeClass();
  const isDesktopDual = sizeClass === 'large' || sizeClass === 'expanded';
  const isCompact = sizeClass === 'compact';

  const taskId = useTaskStore((s) => s.taskId);
  const taskData = useTaskStore((s) => s.taskData);
  const lastActiveCourse = useTaskStore((s) => s.lastActiveCourse);
  const isRunning = useTaskStore((s) => s.isRunning);
  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const scheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const taskNotice = useTaskStore((s) => s.taskNotice);
  const storeStarting = useTaskStore((s) => s.starting);
  const storeStartError = useTaskStore((s) => s.startError);
  const expiredTaskMessage = useTaskStore((s) => s.expiredTaskMessage);
  const recoveryError = useTaskStore((s) => s.recoveryError);
  const pollError = useTaskStore((s) => s.pollError);
  const restoreFaceVerify = useTaskStore((s) => s.restoreFaceVerify);
  const restoreQuizReview = useTaskStore((s) => s.restoreQuizReview);

  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);
  const sessionError = useSessionStore((s) => s.sessionError);
  const setSettingsReturnTo = useUiStore((s) => s.setSettingsReturnTo);

  const username = userInfo?.username || '';
  const password = userInfo?.password || '';
  const useCookies = userInfo?.use_cookies === true;

  const [initialDraft] = useState(() => {
    const draft = useTaskStore.getState().coursesDraft;
    if (draft && draft.username === username && draft.preview === preview) {
      return draft;
    }
    return null;
  });

  const [courses, setCourses] = useState(() => (
    initialDraft ? initialDraft.courses : (preview ? [...PREVIEW_COURSES] : [])
  ));
  const [selectedCourses, setSelectedCourses] = useState(() => (
    initialDraft ? initialDraft.selectedCourses : []
  ));
  const [settings, setSettings] = useState(() => (
    initialDraft ? initialDraft.settings : defaultSettings()
  ));
  const [taskType, setTaskType] = useState(() => (
    initialDraft ? initialDraft.taskType : 'study'
  ));
  const [toolOptions, setToolOptions] = useState(() => (
    initialDraft ? initialDraft.toolOptions : defaultToolOptions()
  ));
  const [loading, setLoading] = useState(() => (!preview && !initialDraft));
  const [loadError, setLoadError] = useState('');
  const [loadedAccount, setLoadedAccount] = useState(() => (
    (preview || initialDraft) ? username : null
  ));
  const [invalidFields, setInvalidFields] = useState({});
  const [sheetOpen, setSheetOpen] = useState(false);

  const starting = externalStarting ?? storeStarting;
  const startError = externalStartError || sessionError || storeStartError || expiredTaskMessage || recoveryError || pollError;
  const notice = externalNotice || taskNotice;

  const setFieldValid = useCallback((field, valid) => {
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
    useTaskStore.getState().setShutdownOnComplete(settings.shutdown_on_complete === true);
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
      } catch (err) {
        if (!controller.signal.aborted) {
          setLoadError(err.response?.data?.msg || err.message || '获取课程失败，请重试');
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

  const navigateToSettings = useCallback(async (targetPath) => {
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
    <div className={cn('flex w-full flex-col bg-surface-container text-on-surface', isDesktopDual ? 'h-full min-h-0 p-3 xl:p-4' : 'min-h-full p-2.5 pb-24')}>
      {inRouter && <RouterNavBridge navRef={navRef} />}

      <header className="mb-3 flex shrink-0 items-center justify-between gap-3 px-1">
        <h1 className="min-w-0 truncate text-lg font-semibold tracking-tight text-on-surface sm:text-xl">
          {TASK_HEADINGS[taskType]}
        </h1>
      </header>

      <div className={cn('flex min-h-0 flex-1 gap-3 xl:gap-4', isDesktopDual ? 'flex-row overflow-hidden' : 'flex-col')}>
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
          isLinkMode={isLinkMode}
          linkModeHint={homeworkUrlMode
            ? '当前为按作业链接执行模式，无需勾选课程，请在右侧粘贴作业链接'
            : '当前为按章节链接执行模式，无需勾选课程，请在右侧粘贴章节链接'}
        />

        {isDesktopDual && <StudyConfigPanel {...configPanelProps} className="w-[356px] shrink-0 xl:w-[380px]" />}
      </div>

      {!isDesktopDual && (!loading || isRunning) && (
        <>
          <MobileCoursesBar
            isCompact={isCompact}
            isRunning={isRunning}
            pendingFaceVerify={pendingFaceVerify}
            pendingQuizReview={pendingQuizReview}
            scheduledShutdown={scheduledShutdown}
            taskData={taskData}
            lastActiveCourse={lastActiveCourse}
            summaryText={mobileSummaryText}
            startLabel={startLabel}
            selectedCount={selectedCount}
            isLinkMode={isLinkMode}
            canStart={canStart}
            starting={starting}
            onOpenConfig={() => setSheetOpen(true)}
            onStart={() => void handleStart()}
            onOpenMonitor={navigateToMonitor}
            onRestoreFaceVerify={restoreFaceVerify}
            onRestoreQuizReview={restoreQuizReview}
          />

          <ResponsiveSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            title={`${COURSE_TOOL_LABELS[taskType]}配置`}
            snapPoints={[0.75, 0.95]}
            bodyClassName="p-0"
          >
            <StudyConfigPanel {...configPanelProps} showHeader={false} className="rounded-none bg-transparent" />
          </ResponsiveSheet>
        </>
      )}
    </div>
  );
}

export function CoursesPage(props) {
  const storeUser = useSessionStore((s) => s.userInfo);
  const storePreview = useSessionStore((s) => s.previewMode);
  const [loadVersion, setLoadVersion] = useState(0);

  const userInfo = props.userInfo ?? storeUser ?? { username: '', password: '', use_cookies: true };
  const preview = props.preview ?? Boolean(storePreview);
  const reload = useCallback(() => {
    useTaskStore.getState().setCoursesDraft(null);
    setLoadVersion((value) => value + 1);
  }, []);
  const identity = `${userInfo.username}:${userInfo.use_cookies === true}:${preview}:${loadVersion}`;

  return <CoursesPageContent key={identity} {...props} userInfo={userInfo} preview={preview} onReload={reload} />;
}

export default CoursesPage;
