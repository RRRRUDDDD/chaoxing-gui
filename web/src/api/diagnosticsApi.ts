import api from './axios';

export const GITHUB_REPO_URL = 'https://github.com/RRRRUDDDD/chaoxing-gui';
export const GITHUB_NEW_ISSUE_URL = `${GITHUB_REPO_URL}/issues/new`;
export const MAX_GITHUB_ISSUE_URL_LENGTH = 7000;

export const TRUNCATION_NOTICE = '\n\n> ⚠️ 诊断报告过长，链接中的日志正文已自动截断。请在应用内先点击“复制脱敏诊断报告”，再粘贴完整内容到此处。';

export interface DiagnosticEnvironment {
  version: string;
  os: string;
  python: string;
}

export interface DiagnosticReport {
  title: string;
  markdown: string;
  environment: DiagnosticEnvironment;
  config_summary: Record<string, unknown>;
  recent_problems: string[];
  has_log_file: boolean;
}

export interface GitHubIssueUrlOptions {
  title?: string;
  body?: string;
  maxUrlLength?: number;
}

export interface GitHubIssueUrlResult {
  url: string;
  truncated: boolean;
  body: string;
}

export interface FetchDiagnosticReportOptions {
  includeLogs?: boolean;
  description?: string;
  signal?: AbortSignal;
}

interface ApiErrorLike {
  message?: string;
  response?: {
    data?: {
      msg?: string;
    };
  };
}

const COOKIE_JAR_RE = /<RequestsCookieJar\[[\s\S]*?\]>/g;
const COOKIE_LINE_RE = /(["']?(?<![A-Za-z0-9_-])(?:(?:[a-z0-9]+-)*cookies?|set-cookie)["']?\s*[:=][ \t]*)(?![ \t]*\[redacted(?: [^\]]+)?\])[^\r\n]+/gi;
const URL_CREDENTIALS_RE = /((?:https?|socks[45]h?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const AUTH_SCHEME_RE = /(\b(?:Bearer|Basic|Digest|ApiKey)[ \t]+)(?![ \t]*\[redacted\])[^\s,;"'`]+/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const SENSITIVE_ASSIGNMENT_RE = /(["']?(?<![A-Za-z0-9_-])(?:password|passwd|pwd|authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|tokens?|secret|proxy[_-]?(?:pass|password|auth)|webhook[_-]?url|push[_-]?url|siliconflow_key|go_authorization|tg_chat_id)["']?\s*[:=][ \t]*)(?![ \t]*\[redacted(?: [^\]]+)?\])(?:(?:Bearer|Basic|Token|Digest|ApiKey)[ \t]+\S+|"[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

/**
 * Defense-in-depth client-side redaction so no raw credentials, cookies,
 * API keys, or proxy auth strings can leak into the preview modal or GitHub URL.
 */
export function sanitizeDiagnosticText(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  text = text.replace(COOKIE_JAR_RE, '[redacted cookies]');
  text = text.replace(COOKIE_LINE_RE, '$1[redacted cookies]');
  text = text.replace(URL_CREDENTIALS_RE, '$1[redacted]:[redacted]@');
  text = text.replace(SENSITIVE_ASSIGNMENT_RE, '$1[redacted]');
  text = text.replace(AUTH_SCHEME_RE, '$1[redacted]');
  text = text.replace(SK_KEY_RE, '[redacted]');
  text = text.replace(PHONE_RE, '[redacted account]');
  return text;
}

function sanitizeReportPayload(raw: unknown): DiagnosticReport {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const env = data.environment && typeof data.environment === 'object'
    ? (data.environment as Record<string, unknown>)
    : {};
  const problems = Array.isArray(data.recent_problems)
    ? data.recent_problems.map((line) => sanitizeDiagnosticText(line))
    : [];

  return {
    title: sanitizeDiagnosticText(data.title || '问题反馈') || '问题反馈',
    markdown: sanitizeDiagnosticText(data.markdown || ''),
    environment: {
      version: sanitizeDiagnosticText(env.version || ''),
      os: sanitizeDiagnosticText(env.os || ''),
      python: sanitizeDiagnosticText(env.python || ''),
    },
    config_summary: data.config_summary && typeof data.config_summary === 'object'
      ? (data.config_summary as Record<string, unknown>)
      : {},
    recent_problems: problems,
    has_log_file: Boolean(data.has_log_file),
  };
}

function buildIssueHref(title: string, body: string): string {
  const url = new URL(GITHUB_NEW_ISSUE_URL);
  url.searchParams.set('title', title);
  url.searchParams.set('body', body);
  return url.toString();
}

/**
 * Build a pre-filled GitHub New Issue URL from a sanitized diagnostic report.
 * Automatically truncates the body when the encoded URL would exceed `maxUrlLength`,
 * returning `truncated: true` so the UI can prompt the user to copy the full report first.
 */
export function buildGitHubIssueUrl({
  title = '问题反馈',
  body = '',
  maxUrlLength = MAX_GITHUB_ISSUE_URL_LENGTH,
}: GitHubIssueUrlOptions = {}): GitHubIssueUrlResult {
  const safeTitle = sanitizeDiagnosticText(title).trim() || '问题反馈';
  const safeBody = sanitizeDiagnosticText(body);

  const fullUrl = buildIssueHref(safeTitle, safeBody);
  if (fullUrl.length <= maxUrlLength) {
    return {
      url: fullUrl,
      truncated: false,
      body: safeBody,
    };
  }

  const suffix = `\n...${TRUNCATION_NOTICE}`;
  let low = 0;
  let high = safeBody.length;
  let bestBody = TRUNCATION_NOTICE.trim();
  let bestUrl = buildIssueHref(safeTitle, bestBody);

  while (low <= high) {
    let mid = Math.floor((low + high) / 2);
    if (mid > 0) {
      const lastCode = safeBody.charCodeAt(mid - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        mid -= 1;
      }
    }
    const candidateBody = `${safeBody.slice(0, mid).trimEnd()}${suffix}`;
    const candidateUrl = buildIssueHref(safeTitle, candidateBody);
    if (candidateUrl.length <= maxUrlLength) {
      bestBody = candidateBody;
      bestUrl = candidateUrl;
      low = Math.floor((low + high) / 2) + 1;
    } else {
      high = Math.floor((low + high) / 2) - 1;
    }
  }

  return {
    url: bestUrl,
    truncated: true,
    body: bestBody,
  };
}

function extractApiError(error: unknown, fallback: string): string {
  const err = error && typeof error === 'object' ? (error as ApiErrorLike) : null;
  const serverMsg = err?.response?.data?.msg;
  if (typeof serverMsg === 'string' && serverMsg.trim()) return serverMsg.trim();
  if (typeof err?.message === 'string' && err.message.trim()) return err.message.trim();
  return fallback;
}

/**
 * Fetch the sanitized diagnostic report from `GET /api/diagnostics/report`.
 */
export async function fetchDiagnosticReport({
  includeLogs = true,
  description = '',
  signal,
}: FetchDiagnosticReportOptions = {}): Promise<DiagnosticReport> {
  const params: Record<string, string> = {
    include_logs: includeLogs ? 'true' : 'false',
  };
  if (typeof description === 'string' && description.trim()) {
    params.description = description.trim();
  }

  try {
    const response = await api.get<{ status?: boolean; msg?: string; data?: unknown }>('/diagnostics/report', { params, signal });
    const body = response?.data;
    if (!body || body.status !== true || !body.data || typeof body.data !== 'object') {
      throw new Error(body?.msg || '获取脱敏诊断报告失败');
    }
    return sanitizeReportPayload(body.data);
  } catch (error) {
    throw new Error(extractApiError(error, '获取脱敏诊断报告失败'), { cause: error });
  }
}

export const diagnosticsApi = Object.freeze({
  getReport: fetchDiagnosticReport,
});

export default diagnosticsApi;
