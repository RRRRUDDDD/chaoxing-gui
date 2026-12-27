import { normalizeSubmitMode } from '../../lib/courseSelection';
export {
  COURSE_TOOL_LABELS,
  MAX_TOOL_URLS,
  analyzeUrlLines,
  cleanUrlLines,
  courseToolLabels,
  isValidHomeworkUrl,
  isValidStudentStudyUrl,
  parseUniqueLines,
  validateHomeworkUrlOptions,
  validateMinutes,
  validateReadUrlOptions,
  validateVisits,
} from '../../lib/courseTools';

export const TASK_TYPE_ORDER = Object.freeze([
  'study',
  'homework',
  'visits',
  'video_time',
  'read_time',
  'download',
]);

export const TASK_HEADINGS = Object.freeze({
  study: '选择课程并配置学习参数',
  homework: '选择课程或粘贴作业链接以处理独立作业',
  visits: '选择课程并提交学习次数',
  video_time: '选择课程并读取视频列表',
  read_time: '选择课程或粘贴章节链接以累计阅读时长',
  download: '选择课程并读取资源列表',
});

export const PREVIEW_COURSES = Object.freeze([
  { courseId: 'preview-001', title: '大学英语（演示课程）' },
  { courseId: 'preview-002', title: '高等数学（演示课程）' },
  { courseId: 'preview-003', title: '计算机基础（演示课程）' },
]);

export const defaultToolOptions = () => ({
  count: '10',
  interval: '30',
  videoMode: 'select',
  videoSpeed: 1.0,
  readMode: 'catalog',
  readUrls: '',
  readMinutes: '30',
  homeworkMode: 'catalog',
  homeworkUrls: '',
});

export const STUDY_PRESETS = Object.freeze({
  safe: Object.freeze({
    id: 'safe',
    label: '稳妥',
    speed: 1.0,
    jobs: 1,
    submit: 'save',
    summary: '1.0x · 1 并发 · 仅保存',
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '均衡',
    speed: 1.5,
    jobs: 2,
    submit: 'review',
    summary: '1.5x · 2 并发 · 人工核验',
  }),
  fast: Object.freeze({
    id: 'fast',
    label: '极速',
    speed: 2.0,
    jobs: 4,
    submit: 'auto',
    summary: '2.0x · 4 并发 · 自动提交',
  }),
});

export function detectStudyPreset(settings) {
  const speed = Number(settings?.speed ?? 1.0);
  const jobs = Number(settings?.jobs ?? 1);
  const submit = normalizeSubmitMode(settings?.tiku_config?.submit);
  for (const preset of Object.values(STUDY_PRESETS)) {
    if (
      Math.abs(speed - preset.speed) < 0.001
      && jobs === preset.jobs
      && submit === preset.submit
    ) {
      return preset.id;
    }
  }
  return '';
}

export function getBankHealthSummary(tiku = {}) {
  const hasOcs = typeof tiku.config === 'string' && tiku.config.trim() !== '';
  const hasAI = tiku.ai_enabled === true || String(tiku.ai_enabled) === 'true';
  const configured = hasAI || hasOcs;
  const coverNum = Number(tiku.cover_rate ?? 0.9);
  const coverPercent = Number.isFinite(coverNum) ? Math.round(coverNum * 100) : 90;
  const delayNum = Number(tiku.delay ?? 1.0);
  const delayText = Number.isFinite(delayNum) ? delayNum.toFixed(1) : '1.0';

  if (!configured) {
    return {
      configured: false,
      label: '未配置',
      detail: '未配置题库，答题功能将跳过',
    };
  }
  const sourceLabel = hasAI && hasOcs
    ? 'AI+OCS'
    : hasAI
      ? '内置 AI 题库'
      : '外部 OCS 题库';

  return {
    configured: true,
    label: sourceLabel,
    detail: `覆盖率 ${coverPercent}% · 间隔 ${delayText}s`,
  };
}

export const NOTIFICATION_PROVIDER_LABELS = Object.freeze({
  '': '未开启',
  Windows: 'Windows 系统通知',
  ServerChan: 'Server酱',
  Qmsg: 'Qmsg酱',
  Bark: 'Bark',
  Telegram: 'Telegram',
});
