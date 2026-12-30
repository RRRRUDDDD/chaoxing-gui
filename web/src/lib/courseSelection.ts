import { getCapabilitiesSnapshot } from './capabilities';

export interface TikuWrapper {
  name?: string;
  url?: string;
  handler?: string;
  [key: string]: unknown;
}

export interface TikuConfig {
  config?: string;
  submit?: boolean | number | string;
  cover_rate?: number;
  delay?: number;
  true_list?: string;
  false_list?: string;
  verify_ssl?: boolean;
  wrappers?: TikuWrapper[];
  subscription?: string;
  ai_enabled?: boolean;
  ai_priority?: string;
  auto_retry_on_fail?: boolean;
  max_retry_attempts?: number;
  batch_size?: number;
  [key: string]: unknown;
}

export interface NotificationConfig {
  provider: string;
  [key: string]: unknown;
}

export type NotOpenAction = 'retry' | 'continue';
export type SubmitMode = 'auto' | 'review' | 'save';

export interface StudySettings {
  speed: number;
  jobs: number;
  notopen_action: NotOpenAction;
  tiku_config: TikuConfig;
  notification_config: NotificationConfig;
  ocr_config: Record<string, unknown>;
  shutdown_on_complete: boolean;
  include_homework: boolean;
  parallel_media: boolean;
  force_video_time?: unknown;
  [key: string]: unknown;
}

export interface AiEngineSettingsHint {
  enabled?: boolean;
  priority?: string;
  [key: string]: unknown;
}

export interface CourseLike {
  courseId: string | number;
  [key: string]: unknown;
}

export type NormalizedCourse<T extends CourseLike = CourseLike> = Omit<T, 'courseId'> & {
  courseId: string;
};

export interface CourseSelectionConfig {
  selectedCoursesByAccount?: Record<string, Array<string | number>>;
  selectedCourses?: Array<string | number>;
  [key: string]: unknown;
}

export interface RestoredCourseSelection {
  ids: string[];
  saved: boolean;
}

function defaultNotificationProvider(): string {
  return getCapabilitiesSnapshot().capabilities.windows_toast ? 'Windows' : '';
}

export function defaultSettings(): StudySettings {
  return {
    speed: 1.0,
    jobs: 1,
    notopen_action: 'retry',
    tiku_config: {},
    notification_config: { provider: defaultNotificationProvider() },
    ocr_config: {},
    shutdown_on_complete: false,
    include_homework: false,
    parallel_media: false,
  };
}

export function restoreSettings(
  saved?: Partial<StudySettings> | null,
  aiEngine?: AiEngineSettingsHint | null,
): StudySettings {
  const settings: StudySettings = { ...defaultSettings(), ...(saved ?? {}) };
  if (aiEngine && typeof aiEngine === 'object') {
    const tiku: TikuConfig = { ...(settings.tiku_config || {}) };
    if (typeof aiEngine.enabled === 'boolean') tiku.ai_enabled = aiEngine.enabled;
    if (typeof aiEngine.priority === 'string' && aiEngine.priority) tiku.ai_priority = aiEngine.priority;
    settings.tiku_config = tiku;
  }
  if (typeof settings.notification_config?.provider !== 'string') {
    settings.notification_config = { ...settings.notification_config, provider: defaultNotificationProvider() };
  }
  if (!['retry', 'continue'].includes(settings.notopen_action)) settings.notopen_action = 'retry';
  settings.shutdown_on_complete = settings.shutdown_on_complete === true;
  settings.include_homework = settings.include_homework === true;
  settings.parallel_media = settings.parallel_media === true;
  delete settings.force_video_time;
  return settings;
}

export function normalizeCourses<T extends CourseLike>(courses: readonly T[]): Array<NormalizedCourse<T>> {
  if (!Array.isArray(courses)) throw new Error('课程列表格式错误，请重新加载');
  return courses.map((course) => ({ ...course, courseId: String(course.courseId) }));
}

export function restoreCourseSelection(
  config: CourseSelectionConfig | null | undefined,
  username: string,
  courses: readonly CourseLike[],
): RestoredCourseSelection {
  const ids = courses.map((course) => String(course.courseId));
  const accounts = config?.selectedCoursesByAccount;
  const saved = !!accounts && Object.hasOwn(accounts, username);
  if (!saved) return { ids: [], saved: false };
  const valid = new Set(ids);
  const selection = Array.isArray(accounts[username]) ? accounts[username] : [];
  return { ids: [...new Set(selection.map(String))].filter((id) => valid.has(id)), saved: true };
}

// Compare the actual save payload, ignoring course click order and object key order.
export function configSnapshot(
  settings: Partial<StudySettings> | Record<string, unknown>,
  username: string,
  selectedCourses: readonly Array<string | number>[number][],
): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .filter((key) => record[key] !== undefined)
          .map((key) => [key, canonical(record[key])]),
      );
    }
    return value;
  };
  return JSON.stringify(canonical({
    settings,
    selectedCoursesByAccount: { [username]: [...new Set(selectedCourses.map(String))].sort() },
  }));
}

export function normalizeSubmitMode(value: unknown): SubmitMode {
  if (value === true || value === 1) return 'auto';
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'auto' || text === 'true' || text === '1' || text === 'yes') return 'auto';
  if (text === 'review') return 'review';
  return 'save';
}

const PRESERVED_TIKU_KEYS = [
  'config', 'submit', 'cover_rate', 'delay', 'true_list', 'false_list',
  'verify_ssl', 'wrappers', 'subscription', 'ai_enabled', 'ai_priority',
  'auto_retry_on_fail', 'max_retry_attempts', 'batch_size',
] as const;

export function updateTikuSettings<T extends { tiku_config?: TikuConfig }>(
  settings: T,
  field: keyof TikuConfig | string,
  value: unknown,
): T & { tiku_config: TikuConfig } {
  const previous: TikuConfig = settings.tiku_config || {};
  const next: TikuConfig = {};
  for (const key of PRESERVED_TIKU_KEYS) {
    if (previous[key] !== undefined) {
      (next as Record<string, unknown>)[key] = previous[key];
    }
  }
  return { ...settings, tiku_config: { ...next, [field]: value } };
}
