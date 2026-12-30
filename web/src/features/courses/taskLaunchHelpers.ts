import api from '../../api/axios';
import { isAndroidShell } from '../../lib/androidBridge';
import { normalizeCourses, normalizeSubmitMode, restoreCourseSelection, restoreSettings } from '../../lib/courseSelection';
import { startStudyLabel } from '../../lib/uiText';
import {
  COURSE_TOOL_LABELS,
  type AiEngineSettingsHint,
  type CourseItem,
  type CourseSelectionConfig,
  type CourseTaskType,
  type StudySettings,
  type SubmitMode,
  type TikuConfig,
  type ToolOptions,
} from './courseToolHelpers';

export interface FetchAccountCoursesParams {
  username: string;
  password: string;
  useCookies: boolean;
  signal: AbortSignal;
}

export interface FetchAccountCoursesResult {
  courses: CourseItem[];
  selectedIds: string[];
  settings: StudySettings;
}

export interface StartTaskPayload {
  task_type?: string;
  course_list: string[];
  tool_options?: Record<string, unknown>;
  tiku_config?: TikuConfig;
  shutdown_on_complete?: boolean;
  [key: string]: unknown;
}

export interface BuildStartTaskPayloadParams {
  taskType: CourseTaskType;
  settings: StudySettings;
  selectedCourses: string[];
  toolOptions: ToolOptions;
  parsedReadUrls: string[];
  parsedHomeworkUrls: string[];
}

export interface StartButtonModeFlags {
  homeworkUrlMode: boolean;
  videoFullCourseMode: boolean;
  readUrlMode: boolean;
}

export interface TargetSummaryParams {
  isRunning: boolean;
  readUrlMode: boolean;
  homeworkUrlMode: boolean;
  parsedReadUrls: string[];
  parsedHomeworkUrls: string[];
  selectedCount: number;
}

interface ApiResponse<T> {
  status?: boolean;
  msg?: string;
  data?: T;
}

interface ConfigApiData extends CourseSelectionConfig {
  settings?: Partial<StudySettings>;
  aiEngine?: AiEngineSettingsHint;
}

export async function fetchAccountCoursesAndConfig({
  username,
  password,
  useCookies,
  signal,
}: FetchAccountCoursesParams): Promise<FetchAccountCoursesResult | null> {
  const [configResult, courseResult] = await Promise.allSettled([
    api.get<ApiResponse<ConfigApiData>>('/config', { signal }),
    api.post<ApiResponse<CourseItem[]>>('/courses', { username, password, use_cookies: useCookies }, { signal }),
  ]);
  if (signal.aborted) return null;
  if (courseResult.status === 'rejected') throw courseResult.reason;
  if (!courseResult.value.data?.status) {
    throw new Error(courseResult.value.data?.msg || '获取课程列表失败');
  }
  const courses = normalizeCourses(courseResult.value.data.data ?? []) as CourseItem[];
  if (configResult.status === 'rejected') throw new Error('加载已保存配置失败，请重试');
  if (!configResult.value.data?.status) {
    throw new Error(configResult.value.data?.msg || '加载已保存配置失败');
  }
  const config = configResult.value.data.data || {};
  const selection = restoreCourseSelection(config, username, courses);
  const settings = restoreSettings(config.settings, config.aiEngine) as StudySettings;
  return { courses, selectedIds: selection.ids, settings };
}

const SUBMIT_SHORT_LABELS: Record<SubmitMode, string> = {
  save: '仅保存',
  review: '人工核验',
  auto: '自动提交',
};

export function buildStartTaskPayload({
  taskType,
  settings,
  selectedCourses,
  toolOptions,
  parsedReadUrls,
  parsedHomeworkUrls,
}: BuildStartTaskPayloadParams): StartTaskPayload {
  const androidShell = isAndroidShell();
  const shutdownOption = !androidShell && settings.shutdown_on_complete === true ? { shutdown_on_complete: true } : {};
  if (taskType === 'study') {
    return androidShell
      ? { ...settings, shutdown_on_complete: false, course_list: selectedCourses }
      : { ...settings, course_list: selectedCourses };
  }
  if (taskType === 'homework') {
    return toolOptions.homeworkMode === 'url'
      ? {
          task_type: 'homework',
          course_list: [],
          tool_options: { urls: parsedHomeworkUrls },
          tiku_config: settings.tiku_config,
          ...shutdownOption,
        }
      : { task_type: 'homework_list', course_list: selectedCourses, tool_options: {} };
  }
  if (taskType === 'visits') {
    return {
      task_type: 'visits',
      course_list: selectedCourses,
      tool_options: { count: Number(toolOptions.count), interval: Number(toolOptions.interval) },
      ...shutdownOption,
    };
  }
  if (taskType === 'video_time' && toolOptions.videoMode === 'full_course') {
    const rawSpeed = Number(toolOptions.videoSpeed ?? 1.0);
    const speed = Number.isFinite(rawSpeed) ? Math.min(2.0, Math.max(1.0, rawSpeed)) : 1.0;
    return {
      task_type: 'video_time',
      course_list: selectedCourses,
      tool_options: { mode: 'full_course', speed },
      ...shutdownOption,
    };
  }
  if (taskType === 'read_time' && toolOptions.readMode === 'url') {
    return {
      task_type: 'read_time',
      course_list: [],
      tool_options: { urls: parsedReadUrls, minutes: Number(toolOptions.readMinutes) },
      ...shutdownOption,
    };
  }
  return { task_type: 'catalog', course_list: selectedCourses, tool_options: { purpose: taskType } };
}

export function getStartButtonLabel(
  taskType: CourseTaskType,
  { homeworkUrlMode, videoFullCourseMode, readUrlMode }: StartButtonModeFlags,
): string {
  const labels: Record<CourseTaskType, string> = {
    study: startStudyLabel,
    homework: homeworkUrlMode ? '开始处理作业' : '读取作业列表',
    visits: '开始提交次数',
    video_time: videoFullCourseMode ? '开始强制刷满时长' : '读取视频列表',
    read_time: readUrlMode ? '开始累计阅读时长' : '读取阅读列表',
    download: '读取资源列表',
  };
  return labels[taskType];
}

export function getTargetSummaryText({
  isRunning,
  readUrlMode,
  homeworkUrlMode,
  parsedReadUrls,
  parsedHomeworkUrls,
  selectedCount,
}: TargetSummaryParams): string {
  if (isRunning) return '当前任务结束后可开始新任务';
  if (readUrlMode) {
    return parsedReadUrls.length ? `将处理 ${parsedReadUrls.length} 条有效章节链接` : '请粘贴有效的章节链接';
  }
  if (homeworkUrlMode) {
    return parsedHomeworkUrls.length ? `将处理 ${parsedHomeworkUrls.length} 条有效作业链接` : '请粘贴有效的作业链接';
  }
  return selectedCount ? `已勾选 ${selectedCount} 门课程` : '请至少勾选一门课程';
}

export function getMobileConfigSummary(taskType: CourseTaskType, settings: StudySettings): string {
  if (taskType !== 'study') return `${COURSE_TOOL_LABELS[taskType]} · 调整参数`;
  const submitMode = normalizeSubmitMode(settings.tiku_config?.submit) as SubmitMode;
  const submitLabel = SUBMIT_SHORT_LABELS[submitMode];
  return `${Number(settings.speed ?? 1).toFixed(1)}x · ${settings.jobs ?? 1}并发 · ${submitLabel}`;
}
