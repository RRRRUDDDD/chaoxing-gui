import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import Button from './ui/Button';
import Label from './ui/Label';
import Select from './ui/Select';
import NumberInput from './ui/NumberInput';
import { TikuSettings, AppSettings } from './AdvancedSettings';
import CourseToolSettings, {
  TaskTypePicker, courseToolLabels, parseHomeworkUrls, parseReadUrls, validateHomeworkUrlOptions, validateReadUrlOptions, validateVisits,
} from './CourseToolSettings';
import RepositoryLink from './RepositoryLink';
import ThemeToggle from './ThemeToggle';
import {
  BookOpen, SlidersHorizontal, LogOut, Play, Loader2,
  Check, Search, GraduationCap, AlertCircle, BookX, Bot,
} from 'lucide-react';
import api from '../api/axios';
import { configSnapshot, defaultSettings, normalizeCourses, restoreCourseSelection, restoreSettings } from '../lib/courseSelection';
import { configSavedMessage, startStudyLabel } from '../lib/uiText';

export const AUTO_SAVE_DELAY_MS = 500;

const taskHeadings = {
  study: '选择课程并配置学习参数',
  homework: '选择课程或粘贴作业链接以处理独立作业',
  visits: '选择课程并提交学习次数',
  video_time: '选择课程并读取视频列表',
  read_time: '选择课程或粘贴章节链接以累计阅读时长',
  download: '选择课程并读取资源列表',
};

const previewCourses = [
  { courseId: 'preview-001', title: '大学英语（演示课程）' },
  { courseId: 'preview-002', title: '高等数学（演示课程）' },
  { courseId: 'preview-003', title: '计算机基础（演示课程）' },
];

const defaultToolOptions = () => ({
  count: '10', interval: '30', videoMode: 'select', videoSpeed: 1.0,
  readMode: 'catalog', readUrls: '', readMinutes: '30',
  homeworkMode: 'catalog', homeworkUrls: '',
});

const CourseSelectionContent = ({ userInfo, onStartStudy, onLogout, onReload, onOpenAI, onOpenTutor, syncedAiEngine = null, configSyncVersion = 0, starting, loggingOut = false, startError, notice = '', activeTaskId, taskRunning = false, onReturnToTask, onShutdownChange, shutdownBanner = null, preview = false, active = true }) => {
  const username = userInfo.username;
  const displayName = (typeof userInfo?.display_name === 'string' && userInfo.display_name.trim()) || username;
  const password = userInfo.password;
  const useCookies = userInfo.use_cookies === true;
  const [courses, setCourses] = useState(() => (preview ? previewCourses : []));
  const [selectedCourses, setSelectedCourses] = useState([]);
  const [loading, setLoading] = useState(!preview);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null);
  const [savedSnapshot, setSavedSnapshot] = useState(() => (preview ? configSnapshot(defaultSettings(), username, []) : null));
  const [query, setQuery] = useState('');
  const [settings, setSettings] = useState(defaultSettings);
  const [taskType, setTaskType] = useState('study');
  const [toolOptions, setToolOptions] = useState(defaultToolOptions);
  const [loadError, setLoadError] = useState('');
  const [invalidFields, setInvalidFields] = useState({});
  const setFieldValid = useCallback((field, valid) => {
    setInvalidFields((current) => {
      if (Boolean(current[field]) === !valid) return current;
      const next = { ...current };
      if (valid) delete next[field];
      else next[field] = true;
      return next;
    });
  }, []);
  const [loadedAccount, setLoadedAccount] = useState(() => (preview ? username : null));
  const saveController = useRef(null);
  const savePromiseRef = useRef(null);
  const settingsRef = useRef(settings);
  const selectedCoursesRef = useRef(selectedCourses);
  const savedSnapshotRef = useRef(savedSnapshot);
  const lastSyncedAiTsRef = useRef(0);
  const lastConfigSyncVersionRef = useRef(configSyncVersion);

  useEffect(() => {
    settingsRef.current = settings;
    selectedCoursesRef.current = selectedCourses;
    savedSnapshotRef.current = savedSnapshot;
  }, [settings, selectedCourses, savedSnapshot]);

  useEffect(() => {
    if (preview) return () => { saveController.current?.abort(); };
    const controller = new AbortController();
    const load = async () => {
      try {
        const results = await Promise.allSettled([
          api.get('/config', { signal: controller.signal }),
          api.post('/courses', { username, password, use_cookies: useCookies }, { signal: controller.signal }),
        ]);
        if (controller.signal.aborted) return;
        const [configResult, courseResult] = results;
        if (courseResult.status === 'rejected') throw courseResult.reason;
        if (!courseResult.value.data.status) throw new Error(courseResult.value.data.msg || '获取课程列表失败');
        const nextCourses = normalizeCourses(courseResult.value.data.data);
        setCourses(nextCourses);
        if (configResult.status === 'rejected') throw new Error('加载已保存配置失败，请重试');
        if (!configResult.value.data.status) throw new Error(configResult.value.data.msg || '加载已保存配置失败');
        const config = configResult.value.data.data || {};
        const selection = restoreCourseSelection(config, username, nextCourses);
        const restoredSettings = restoreSettings(config.settings, config.aiEngine);
        setSettings(restoredSettings);
        setSavedSnapshot(configSnapshot(restoredSettings, username, selection.ids));
        setSelectedCourses(selection.ids);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error.response?.data?.msg || error.message || '获取课程失败，请重试');
      } finally {
        if (!controller.signal.aborted) { setLoadedAccount(username); setLoading(false); }
      }
    };
    load();
    return () => { controller.abort(); saveController.current?.abort(); };
  }, [username, password, useCookies, preview]);

  // Keep outer tiku_config ai_enabled/ai_priority aligned when AIWorkspace saves engine settings.
  useEffect(() => {
    if (!syncedAiEngine?._ts || syncedAiEngine._ts === lastSyncedAiTsRef.current || loadedAccount !== username) return;
    lastSyncedAiTsRef.current = syncedAiEngine._ts;
    const prev = settingsRef.current;
    const prevTiku = prev.tiku_config || {};
    const nextEnabled = typeof syncedAiEngine.enabled === 'boolean' ? syncedAiEngine.enabled : prevTiku.ai_enabled;
    const nextPriority = typeof syncedAiEngine.priority === 'string' && syncedAiEngine.priority ? syncedAiEngine.priority : prevTiku.ai_priority;
    if (prevTiku.ai_enabled === nextEnabled && prevTiku.ai_priority === nextPriority) return;
    const nextSettings = {
      ...prev,
      tiku_config: {
        ...prevTiku,
        ai_enabled: nextEnabled,
        ai_priority: nextPriority,
      },
    };
    const wasClean = savedSnapshotRef.current === configSnapshot(prev, username, selectedCoursesRef.current);
    setSettings(nextSettings);
    if (wasClean) {
      setSavedSnapshot(configSnapshot(nextSettings, username, selectedCoursesRef.current));
    }
  }, [syncedAiEngine, loadedAccount, username]);

  // Re-sync settings when an AI Agent tool updates Chaoxing/AI settings directly on the backend.
  useEffect(() => {
    if (preview || configSyncVersion <= lastConfigSyncVersionRef.current || loadedAccount !== username) return undefined;
    lastConfigSyncVersionRef.current = configSyncVersion;
    const controller = new AbortController();
    api.get('/config', { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted || !res.data?.status) return;
        const cfg = res.data.data || {};
        const restored = restoreSettings(cfg.settings, cfg.aiEngine);
        const prev = settingsRef.current;
        const nextSettings = {
          ...prev,
          speed: restored.speed,
          jobs: restored.jobs,
          notopen_action: restored.notopen_action,
          include_homework: restored.include_homework,
          tiku_config: {
            ...(prev.tiku_config || {}),
            ...(restored.tiku_config?.ai_enabled !== undefined ? { ai_enabled: restored.tiku_config.ai_enabled } : {}),
            ...(restored.tiku_config?.ai_priority !== undefined ? { ai_priority: restored.tiku_config.ai_priority } : {}),
          },
        };
        const wasClean = savedSnapshotRef.current === configSnapshot(prev, username, selectedCoursesRef.current);
        setSettings(nextSettings);
        if (wasClean) {
          setSavedSnapshot(configSnapshot(nextSettings, username, selectedCoursesRef.current));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [configSyncVersion, loadedAccount, username, preview]);

  const currentSnapshot = useMemo(() => configSnapshot(settings, username, selectedCourses), [settings, username, selectedCourses]);
  const dirty = savedSnapshot !== null && currentSnapshot !== savedSnapshot;
  const visibleSaveStatus = saveStatus && saveStatus.snapshot === currentSnapshot ? saveStatus : null;
  useEffect(() => { onShutdownChange?.(settings.shutdown_on_complete === true); }, [settings.shutdown_on_complete, onShutdownChange]);

  const toggleCourse = (courseId) => {
    setSelectedCourses((prev) =>
      prev.includes(courseId)
        ? prev.filter((id) => id !== courseId)
        : [...prev, courseId]
    );
  };

  const filteredCourses = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return courses;
    return courses.filter(
      (c) => c.title?.toLowerCase().includes(q) || String(c.courseId).includes(q)
    );
  }, [courses, query]);

  const selectedCourseSet = useMemo(() => new Set(selectedCourses), [selectedCourses]);
  const selectedCount = selectedCourses.length;
  const videoFullCourseMode = taskType === 'video_time' && toolOptions.videoMode === 'full_course';
  const readUrlMode = taskType === 'read_time' && toolOptions.readMode === 'url';
  const homeworkUrlMode = taskType === 'homework' && toolOptions.homeworkMode === 'url';
  const parsedReadUrls = useMemo(() => parseReadUrls(toolOptions.readUrls), [toolOptions.readUrls]);
  const parsedHomeworkUrls = useMemo(() => parseHomeworkUrls(toolOptions.homeworkUrls), [toolOptions.homeworkUrls]);
  // 页面被 App 隐藏保留草稿时，不允许任何选择或保存动作继续生效。
  const canSelect = active && !loading && loadedAccount === username && !loadError && !loggingOut;
  const validOptions = taskType === 'visits'
    ? Object.values(validateVisits(toolOptions)).every((error) => !error)
    : readUrlMode
      ? Object.values(validateReadUrlOptions(toolOptions)).every((error) => !error)
      : homeworkUrlMode
        ? Object.values(validateHomeworkUrlOptions(toolOptions)).every((error) => !error)
        : true;
  const hasInvalidFields = Object.keys(invalidFields).length > 0;
  const hasTarget = readUrlMode
    ? parsedReadUrls.length > 0
    : homeworkUrlMode
      ? parsedHomeworkUrls.length > 0
      : courses.length > 0 && selectedCount > 0;
  const canStart = canSelect && hasTarget && validOptions && !hasInvalidFields && !starting && !taskRunning;
  const startLabel = {
    study: startStudyLabel,
    homework: homeworkUrlMode ? '开始处理作业' : '读取作业列表',
    visits: '开始提交次数',
    video_time: videoFullCourseMode ? '开始强制刷满时长' : '读取视频列表',
    read_time: readUrlMode ? '开始累计阅读时长' : '读取阅读列表',
    download: '读取资源列表',
  }[taskType];

  const selectAllVisible = useCallback(() => {
    if (canSelect) setSelectedCourses((selected) => [...new Set([...selected, ...filteredCourses.map((course) => course.courseId)])]);
  }, [canSelect, filteredCourses]);

  useEffect(() => {
    if (!active || !canSelect || !filteredCourses.length) return undefined;
    const onKeyDown = (event) => {
      if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
      if (event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return;
      event.preventDefault();
      selectAllVisible();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active, canSelect, filteredCourses.length, selectAllVisible]);

  const persistConfig = useCallback(async (snapshot, nextSettings, nextSelectedCourses) => {
    if (loggingOut || loading || loadError || loadedAccount !== username) return;
    if (preview) {
      setSavedSnapshot(snapshot);
      setSaveStatus({ type: 'success', message: '演示配置已保存', snapshot });
      return;
    }
    if (saveController.current && !saveController.current.signal.aborted) return savePromiseRef.current;
    const controller = new AbortController();
    saveController.current = controller;
    const run = (async () => {
      try {
        setSaving(true);
        setSaveStatus(null);
        const payload = { settings: nextSettings, selectedCoursesByAccount: { [username]: nextSelectedCourses } };
        const response = await api.post('/config', payload, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.data.status) {
          setSaveStatus({ type: 'error', message: response.data.msg || '保存失败，请重试', snapshot });
        } else {
          setSavedSnapshot(snapshot);
          setSaveStatus({ type: 'success', message: configSavedMessage, snapshot });
        }
      } catch {
        if (!controller.signal.aborted) setSaveStatus({ type: 'error', message: '保存请求失败，请重试', snapshot });
      } finally {
        if (!controller.signal.aborted) setSaving(false);
        if (saveController.current === controller) saveController.current = null;
        if (savePromiseRef.current === run) savePromiseRef.current = null;
      }
    })();
    savePromiseRef.current = run;
    return run;
  }, [loggingOut, loading, loadError, loadedAccount, username, preview]);

  const handleOpenAI = useCallback((tab = 'dashboard') => {
    if (!onOpenAI) return;
    const inflight = savePromiseRef.current;
    if (inflight) {
      void inflight.finally(() => onOpenAI(tab));
      return;
    }
    if (dirty && !hasInvalidFields && !loggingOut && !loading && !loadError && loadedAccount === username) {
      void persistConfig(currentSnapshot, settings, selectedCourses).finally(() => onOpenAI(tab));
      return;
    }
    onOpenAI(tab);
  }, [onOpenAI, dirty, hasInvalidFields, loggingOut, loading, loadError, loadedAccount, username, persistConfig, currentSnapshot, settings, selectedCourses]);

  const saveFailedForCurrent = saveStatus?.type === 'error' && saveStatus.snapshot === currentSnapshot;
  const canAutoSave = active && !loggingOut && !loading && !loadError && loadedAccount === username && !hasInvalidFields;

  useEffect(() => {
    if (!canAutoSave || !dirty || saving || saveFailedForCurrent) return undefined;
    const timer = window.setTimeout(() => {
      void persistConfig(currentSnapshot, settings, selectedCourses);
    }, AUTO_SAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [canAutoSave, dirty, saving, saveFailedForCurrent, currentSnapshot, settings, selectedCourses, persistConfig]);

  const handleStartStudy = () => {
    if (!active || !canStart) return;
    if (dirty && !saving && !hasInvalidFields) {
      void persistConfig(currentSnapshot, settings, selectedCourses);
    }
    const shutdownOption = settings.shutdown_on_complete === true ? { shutdown_on_complete: true } : {};
    if (taskType === 'study') {
      onStartStudy({ ...settings, course_list: selectedCourses });
    } else if (taskType === 'homework') {
      if (homeworkUrlMode) {
        onStartStudy({
          task_type: 'homework',
          course_list: [],
          tool_options: { urls: parsedHomeworkUrls },
          tiku_config: settings.tiku_config,
          ...shutdownOption,
        });
      } else {
        onStartStudy({
          task_type: 'homework_list',
          course_list: selectedCourses,
          tool_options: {},
        });
      }
    } else if (taskType === 'visits') {
      onStartStudy({
        task_type: 'visits', course_list: selectedCourses,
        tool_options: { count: Number(toolOptions.count), interval: Number(toolOptions.interval) },
        ...shutdownOption,
      });
    } else if (videoFullCourseMode) {
      const rawSpeed = Number(toolOptions.videoSpeed ?? 1.0);
      const speed = Number.isFinite(rawSpeed) ? Math.min(2.0, Math.max(1.0, rawSpeed)) : 1.0;
      onStartStudy({
        task_type: 'video_time',
        course_list: selectedCourses,
        tool_options: { mode: 'full_course', speed },
        ...shutdownOption,
      });
    } else if (readUrlMode) {
      onStartStudy({
        task_type: 'read_time',
        course_list: [],
        tool_options: { urls: parsedReadUrls, minutes: Number(toolOptions.readMinutes) },
        ...shutdownOption,
      });
    } else {
      onStartStudy({ task_type: 'catalog', course_list: selectedCourses, tool_options: { purpose: taskType } });
    }
  };

  /* ---------- 载入态 ---------- */
  if (loading || loadedAccount !== username) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4">
        <Loader2 className="h-7 w-7 animate-spin text-brand" aria-hidden="true" />
        <p className="text-sm text-faint">正在获取课程列表</p>
        {activeTaskId && <Button variant="outline" onClick={onReturnToTask} disabled={loggingOut}>返回任务进度</Button>}
      </div>
    );
  }

  /* ---------- 主视图 ---------- */
  return (
    <div className="course-page min-h-screen bg-canvas">
      {/* 顶栏 */}
      <header className="sticky top-0 z-20 border-b border-line bg-surface/90 backdrop-blur-md">
        <div className="page-shell flex h-14 items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand shadow-xs">
              <GraduationCap className="h-4.5 w-4.5 text-white" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold leading-tight text-ink">超星学习通</p>
              <p className="text-[11px] leading-tight text-faint">课程管理</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {onOpenTutor && (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-brand hover:bg-soft hover:text-brand"
                onClick={() => onOpenTutor()}
                disabled={loggingOut}
                aria-label="快捷 AI 助教"
                title="打开快捷 AI 助教与学习通 Agent"
              >
                <Bot className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}
            <ThemeToggle />
            <RepositoryLink />
            {displayName && (
              <span
                className="hidden max-w-[10rem] truncate rounded-md bg-soft/70 px-2 py-1 text-xs text-body sm:inline"
                title={displayName}
              >
                {displayName}
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={onLogout} disabled={loggingOut}>
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              {loggingOut ? '退出中' : '退出登录'}
            </Button>
          </div>
        </div>
      </header>

      <main className="course-main page-shell py-5">
        {/* 页首：标题随所选功能变化，功能选择放在工作区上方 */}
        <div className="course-heading mb-4 flex shrink-0 flex-wrap items-center justify-between gap-x-8 gap-y-3 animate-stagger-up">
          <h1 className="min-w-0 text-2xl font-semibold tracking-tight">{taskHeadings[taskType]}</h1>
          <TaskTypePicker
            taskType={taskType}
            onTaskTypeChange={setTaskType}
            disabled={starting || loggingOut || !!loadError}
          />
        </div>

        {shutdownBanner}
        {activeTaskId && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand/20 bg-brand-soft/60 px-5 py-4">
            <p className="text-sm text-body">{taskRunning ? '已有任务运行中，可继续查看进度' : '上次任务已结束，可查看执行结果'}</p>
            <Button size="sm" variant="outline" onClick={onReturnToTask} disabled={loggingOut}>{taskRunning ? '返回运行任务' : '查看上次任务'}</Button>
          </div>
        )}
        {loadError && (
          <div role="alert" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-danger/5 px-5 py-4 text-sm text-danger">
            <span>{loadError}</span>
            <Button size="sm" variant="outline" onClick={onReload}>重新加载</Button>
          </div>
        )}

        <div className="course-body grid grid-cols-1 gap-5 md:grid-cols-[minmax(0,1fr)_clamp(19.5rem,32vw,30rem)] 2xl:gap-8">
          {/* 左:课程列表 */}
          <section
            aria-label="课程列表"
            className="course-list flex min-h-0 flex-col rounded-xl border border-line bg-surface shadow-card animate-stagger-up"
            style={{ animationDelay: '80ms' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3.5">
              <h2 className="flex items-center gap-2 text-[15px] font-semibold">
                <BookOpen className="h-4 w-4 text-brand" aria-hidden="true" />
                课程列表
                <span className="ml-1 rounded-full bg-soft px-2 py-0.5 text-xs text-faint tnum">
                  已选 {selectedCount} / 共 {courses.length}
                </span>
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="ghost" size="sm" onClick={selectAllVisible} disabled={!canSelect || !filteredCourses.length} title="Ctrl+A / ⌘A 全选当前列表" aria-keyshortcuts="Control+A Meta+A">全选</Button>
                <Button variant="ghost" size="sm" onClick={() => setSelectedCourses([])} disabled={!canSelect || !selectedCount}>清空</Button>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索课程"
                    aria-label="搜索课程"
                    className="h-8 w-44 rounded-lg border border-line bg-surface pl-8 pr-3 text-[13px] text-ink placeholder:text-faint transition-[border-color,box-shadow] duration-150 hover:border-faint/50 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
                  />
                </div>
              </div>
            </div>

            {courses.length === 0 ? (
              <div className="px-8 py-16 text-center">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-soft">
                  <BookX className="h-5 w-5 text-faint" aria-hidden="true" />
                </div>
                <p className="mt-4 text-[15px] font-medium">暂无课程</p>
                <p className="mt-1 text-[13px] text-faint">
                  未能从学习通获取课程，请确认账号后再试
                </p>
              </div>
            ) : (
              <ul className="min-h-0 divide-y divide-line overflow-y-auto overscroll-contain px-2 py-1.5">
                {filteredCourses.map((course) => {
                  const selected = selectedCourseSet.has(course.courseId);
                  return (
                    <li key={course.courseId}>
                      <button
                        type="button"
                        onClick={() => toggleCourse(course.courseId)}
                        aria-pressed={selected}
                        disabled={!canSelect}
                        title={course.title}
                        className={`group flex w-full items-center gap-3.5 rounded-lg px-3 py-3 text-left transition-colors duration-150 hover:bg-soft focus-visible:bg-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand ${
                          selected ? 'bg-brand-soft/60' : ''
                        }`}
                      >
                        <span
                          className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150 ${
                            selected
                              ? 'border-brand bg-brand text-white'
                              : 'border-faint/40 text-transparent group-hover:border-faint'
                          }`}
                          aria-hidden="true"
                        >
                          {selected && <Check className="h-3 w-3" strokeWidth={3.5} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block break-words text-sm font-medium text-ink">
                            {course.title}
                          </span>
                          <span className="mt-0.5 block font-mono text-xs text-faint tnum">
                            ID: {course.courseId}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
                {filteredCourses.length === 0 && (
                  <li className="py-10 text-center text-[13px] text-faint">
                    未找到与「{query}」匹配的课程
                  </li>
                )}
              </ul>
            )}
          </section>

          {/* 右:配置面板，配置区限高滚动，操作卡始终可见 */}
          <aside
            aria-label="任务配置"
            className="course-config flex min-h-0 flex-col gap-3 animate-stagger-up"
            style={{ animationDelay: '160ms' }}
          >
            <div className="course-parameters flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-surface shadow-card">
              <div className="flex shrink-0 items-center gap-2 border-b border-line px-5 py-3.5">
                <SlidersHorizontal className="h-4 w-4 text-brand" aria-hidden="true" />
                <h2 className="text-[15px] font-semibold">本次任务 · {courseToolLabels[taskType]}</h2>
              </div>

              <div className="min-h-0 overflow-y-auto overscroll-contain" role="region" tabIndex={0} aria-label="任务参数">
                <div className="space-y-5 p-5">
                  <CourseToolSettings
                    taskType={taskType}
                    options={toolOptions} onOptionsChange={setToolOptions}
                    disabled={starting || loggingOut || !!loadError}
                  />

                  {taskType === 'study' && <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="speed">播放倍速</Label>
                      <span className="font-mono text-xs font-medium text-brand tnum">
                        {Number(settings.speed).toFixed(1)}x
                      </span>
                    </div>
                    <input
                      id="speed"
                      type="range"
                      min="1"
                      max="2"
                      step="0.1"
                      value={settings.speed}
                      onChange={(e) => setSettings({ ...settings, speed: parseFloat(e.target.value) })}
                      className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-line accent-brand focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/15"
                    />
                    <p className="text-xs text-faint">范围 1.0–2.0</p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="jobs">并发章节数</Label>
                    <NumberInput
                      id="jobs"
                      min={1}
                      max={10}
                      step="1"
                      integer
                      value={settings.jobs}
                      onValueChange={(jobs) => setSettings({ ...settings, jobs })}
                      onValidityChange={(valid) => setFieldValid('jobs', valid)}
                      hint="同时处理的章节数量，默认 1，建议不超过 4"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="notopen">未开放章节处理</Label>
                    <Select
                      id="notopen"
                      value={settings.notopen_action}
                      onChange={(e) => setSettings({ ...settings, notopen_action: e.target.value })}
                    >
                      <option value="retry">重试</option>
                      <option value="continue">跳过</option>
                    </Select>
                  </div>

                  <TikuSettings settings={settings} onChange={setSettings} onFieldValidity={setFieldValid} onOpenAI={onOpenAI ? handleOpenAI : undefined} />
                  </>}

                  {taskType === 'homework' && (
                    <TikuSettings settings={settings} onChange={setSettings} onFieldValidity={setFieldValid} onOpenAI={onOpenAI ? handleOpenAI : undefined} />
                  )}

                  <div className="border-t border-line pt-5">
                    <AppSettings settings={settings} onChange={setSettings} onOpenAI={onOpenAI ? handleOpenAI : undefined} aiDisabled={loggingOut} />
                  </div>
                </div>
              </div>
            </div>

            <div className="course-actions shrink-0 space-y-2.5 rounded-xl border border-line bg-surface p-4 shadow-card">
              <Button className="w-full" size="lg" onClick={handleStartStudy} disabled={!canStart}>
                {starting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    任务启动中
                  </>
                ) : (
                  <>
                    <Play className="h-4 w-4" aria-hidden="true" />
                    {startLabel}
                  </>
                )}
              </Button>
              <p className="text-center text-xs text-faint">
                {taskRunning
                  ? '当前任务结束后可开始新任务'
                  : readUrlMode
                    ? (parsedReadUrls.length ? `将按实际时间处理 ${parsedReadUrls.length} 条章节链接` : '请粘贴有效的章节链接')
                    : homeworkUrlMode
                      ? (parsedHomeworkUrls.length ? `将按当前答题设置处理 ${parsedHomeworkUrls.length} 条作业链接` : '请粘贴有效的作业链接')
                      : selectedCount
                        ? `将${taskType === 'study' ? '学习' : '处理'}已勾选的 ${selectedCount} 门课程`
                        : '请至少勾选一门课程'}
              </p>
              {startError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg bg-danger/5 px-3 py-2.5 text-xs leading-relaxed text-danger animate-fade-in"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{startError}</span>
                </div>
              )}
              {notice && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg bg-warning/10 px-3 py-2.5 text-xs leading-relaxed text-body animate-fade-in"
                >
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning-ink" aria-hidden="true" />
                  <span>{notice}</span>
                </div>
              )}
              {saving && (
                <p role="status" className="text-center text-xs text-faint">正在自动保存…</p>
              )}
              {!saving && visibleSaveStatus?.type === 'success' && (
                <p className="text-center text-xs text-success-ink animate-fade-in" role="status">
                  {visibleSaveStatus.message}
                </p>
              )}
              {!saving && visibleSaveStatus?.type === 'error' && (
                <div role="alert" className="flex items-center justify-center gap-2 text-xs text-danger animate-fade-in">
                  <span>{visibleSaveStatus.message}</span>
                  <button
                    type="button"
                    onClick={() => void persistConfig(currentSnapshot, settings, selectedCourses)}
                    className="font-medium underline underline-offset-2 hover:text-ink"
                  >
                    重试
                  </button>
                </div>
              )}
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
};

// 账号或凭证变更、点击重新加载时通过 key 重挂载，避免在 effect 中同步重置大量状态。
const CourseSelection = (props) => {
  const [loadVersion, setLoadVersion] = useState(0);
  const reload = useCallback(() => setLoadVersion((value) => value + 1), []);
  const identity = `${props.userInfo.username}:${props.userInfo.password}:${props.userInfo.use_cookies === true}:${props.preview === true}:${loadVersion}`;
  return <CourseSelectionContent key={identity} onReload={reload} {...props} />;
};

export default CourseSelection;
