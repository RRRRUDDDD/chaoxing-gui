import { normalizeSubmitMode } from '../../lib/courseSelection';

export const COURSE_TOOL_LABELS = Object.freeze({
  study: '自动学习',
  homework: '独立作业',
  visits: '学习次数',
  video_time: '视频时长',
  read_time: '阅读时长',
  download: '资源下载',
  catalog: '资源读取',
  homework_list: '作业读取',
});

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

const READ_HOST_PATTERN = /^mooc\d+(?:-\d+|-ans)?\.chaoxing\.com$/i;
const MOBILELEARN_HOST_PATTERN = /^mobilelearn\.chaoxing\.com$/i;
const READ_PATH_PATTERN = /^\/(?:mooc-ans\/)?mycourse\/studentstudy$/;
const DOWORK_PATH_PATTERN = /^\/(?:mooc-ans\/)?(?:mooc2\/)?work\/(?:dowork|doHomeWorkNew)$/;
const COURSE_SHELL_PATH_PATTERN = /^\/(?:visit\/stucoursemiddle|(?:mooc2-ans\/|mooc-ans\/)?mycourse\/(?:stu|studentcourse))$/;
const WORK_LIST_PATH_PATTERN = /^\/(?:mooc-ans\/)?(?:mooc2\/)?work\/(?:list|stuworklist|getAllWork)$/;
const MOBILELEARN_QUIZ_PATH_PATTERN = /^\/page\/quiz\/stu\/(?:answerQuestion2|quizStudentQuestion|answerQuestion)$/;
const MOBILELEARN_ACTIVE_LIST_PATH_PATTERN = /^\/(?:page\/active\/stuActiveList|v2\/apis\/active\/student\/activelist)$/;
const NUMERIC_ID_PATTERN = /^\d{1,20}$/;

export const MAX_TOOL_URLS = 50;

export function validateVisits(options) {
  const count = Number(options?.count);
  const interval = Number(options?.interval);
  return {
    count: Number.isInteger(count) && count >= 1 && count <= 1000 ? '' : '次数须为 1–1000 的整数',
    interval: Number.isInteger(interval) && interval >= 1 && interval <= 3600 ? '' : '间隔须为 1–3600 秒的整数',
  };
}

export function validateMinutes(value) {
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes >= 0.1 && minutes <= 1440
    ? ''
    : '时长须在 0.1–1440 分钟之间';
}

export function parseUniqueLines(text) {
  if (typeof text !== 'string') return [];
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return [...new Set(lines)];
}

export function isValidStudentStudyUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) return false;
  if (parsed.username || parsed.password || parsed.hash || (parsed.port && parsed.port !== '443')) return false;
  if (!READ_HOST_PATTERN.test(parsed.hostname) || !READ_PATH_PATTERN.test(parsed.pathname)) return false;
  const params = new Map();
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (!params.has(lower)) params.set(lower, value.trim());
  }
  return NUMERIC_ID_PATTERN.test(params.get('courseid') || '')
    && NUMERIC_ID_PATTERN.test(params.get('clazzid') || '')
    && NUMERIC_ID_PATTERN.test(params.get('chapterid') || '');
}

export function isValidHomeworkUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) return false;
  if (parsed.username || parsed.password || parsed.hash || (parsed.port && parsed.port !== '443')) return false;
  const isMoocHost = READ_HOST_PATTERN.test(parsed.hostname);
  const isMobilelearnHost = MOBILELEARN_HOST_PATTERN.test(parsed.hostname);
  if (!isMoocHost && !isMobilelearnHost) return false;
  const params = new Map();
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (!params.has(lower)) params.set(lower, value.trim());
  }
  const courseId = params.get('courseid') || '';
  const classId = params.get('classid') || params.get('clazzid') || '';
  const cpi = params.get('cpi') || '';
  const fid = params.get('fid') || '';
  if (!NUMERIC_ID_PATTERN.test(courseId) || !NUMERIC_ID_PATTERN.test(classId)) return false;
  if (cpi && !NUMERIC_ID_PATTERN.test(cpi)) return false;
  if (fid && !NUMERIC_ID_PATTERN.test(fid)) return false;

  if (isMobilelearnHost) {
    if (MOBILELEARN_QUIZ_PATH_PATTERN.test(parsed.pathname)) {
      return NUMERIC_ID_PATTERN.test(params.get('activeid') || '');
    }
    return MOBILELEARN_ACTIVE_LIST_PATH_PATTERN.test(parsed.pathname);
  }
  if (DOWORK_PATH_PATTERN.test(parsed.pathname)) {
    const workId = params.get('workid') || params.get('workrelationid') || '';
    const answerId = params.get('answerid') || params.get('workanswerid') || '';
    return NUMERIC_ID_PATTERN.test(workId) && (!answerId || NUMERIC_ID_PATTERN.test(answerId));
  }
  if (COURSE_SHELL_PATH_PATTERN.test(parsed.pathname) || WORK_LIST_PATH_PATTERN.test(parsed.pathname)) {
    return NUMERIC_ID_PATTERN.test(cpi);
  }
  return false;
}

/**
 * Real-time line-by-line URL inspection returning exact 1-based invalid & duplicate line numbers.
 */
export function analyzeUrlLines(text, validator, maxCount = MAX_TOOL_URLS) {
  const rawLines = typeof text === 'string' ? text.split(/\r?\n/) : [];
  const validUrls = [];
  const seen = new Set();
  const invalidLines = [];
  const duplicateLines = [];
  let totalNonEmpty = 0;

  rawLines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    totalNonEmpty += 1;
    const lineNumber = index + 1;
    if (!validator(trimmed)) {
      invalidLines.push({ lineNumber, text: trimmed });
      return;
    }
    if (seen.has(trimmed)) {
      duplicateLines.push({ lineNumber, text: trimmed });
      return;
    }
    seen.add(trimmed);
    validUrls.push(trimmed);
  });

  const exceedsLimit = validUrls.length > maxCount;
  return {
    validUrls,
    invalidLines,
    duplicateLines,
    totalNonEmpty,
    exceedsLimit,
    maxCount,
    hasIssues: invalidLines.length > 0 || duplicateLines.length > 0 || exceedsLimit,
    isValidForRun: validUrls.length > 0 && invalidLines.length === 0 && !exceedsLimit,
  };
}

export function cleanUrlLines(text, validator, maxCount = MAX_TOOL_URLS) {
  const analysis = analyzeUrlLines(text, validator, maxCount);
  return analysis.validUrls.slice(0, maxCount).join('\n');
}

export function validateReadUrlOptions(options) {
  const analysis = analyzeUrlLines(options?.readUrls ?? '', isValidStudentStudyUrl, MAX_TOOL_URLS);
  let urlsError = '';
  if (analysis.totalNonEmpty === 0) {
    urlsError = '请粘贴至少一条有效的超星章节链接';
  } else if (analysis.invalidLines.length > 0) {
    const nums = analysis.invalidLines.map((item) => item.lineNumber).join('、');
    urlsError = `第 ${nums} 行格式无效，需为超星 studentstudy 链接并包含 courseId、clazzid、chapterId`;
  } else if (analysis.exceedsLimit) {
    urlsError = `单次最多支持 ${MAX_TOOL_URLS} 条章节链接（当前 ${analysis.validUrls.length} 条）`;
  }
  return {
    urls: urlsError,
    minutes: validateMinutes(options?.readMinutes ?? ''),
    analysis,
  };
}

export function validateHomeworkUrlOptions(options) {
  const analysis = analyzeUrlLines(options?.homeworkUrls ?? '', isValidHomeworkUrl, MAX_TOOL_URLS);
  let urlsError = '';
  if (analysis.totalNonEmpty === 0) {
    urlsError = '请粘贴至少一条有效的超星作业链接、随堂测验链接或课程列表链接';
  } else if (analysis.invalidLines.length > 0) {
    const nums = analysis.invalidLines.map((item) => item.lineNumber).join('、');
    urlsError = `第 ${nums} 行格式无效，需为 dowork / mycourse/stu / mobilelearn 链接`;
  } else if (analysis.exceedsLimit) {
    urlsError = `单次最多支持 ${MAX_TOOL_URLS} 条作业链接（当前 ${analysis.validUrls.length} 条）`;
  }
  return {
    urls: urlsError,
    analysis,
  };
}
