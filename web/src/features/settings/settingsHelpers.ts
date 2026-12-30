import { Cpu, Monitor, SlidersHorizontal, Wrench, type LucideIcon } from 'lucide-react';
import type { NotificationConfig as CoreNotificationConfig, TikuConfig } from '../../lib/courseSelection';
import { isTauriDesktop } from '../../lib/desktopBridge';

export type { TikuConfig };

export type SettingsTabId = 'models' | 'engine' | 'preferences' | 'desktop';
export type AiPriorityMode = 'local_ocs_ai' | 'local_ai_ocs' | 'local_ai_only' | 'ocs_only';

export interface SettingsNavItem {
  id: SettingsTabId;
  path: string;
  label: string;
  shortLabel: string;
  description: string;
  icon: LucideIcon;
  desktopOnly: boolean;
}

export interface PriorityOption {
  id: AiPriorityMode;
  title: string;
  description: string;
}

export interface AiSearchProvider {
  id: string;
  name: string;
  keyField: string;
  website?: string;
}

export interface NotificationProviderOption {
  value: string;
  label: string;
  hint: string;
}

export interface AiModel {
  id: string;
  modelId: string;
  displayName: string;
  platformId?: string;
  enabled?: boolean;
  hasVision?: boolean;
  enableThinking?: boolean;
  thinkingEffort?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface AiPlatform {
  id: string;
  name?: string;
  displayName?: string;
  baseUrl?: string;
  apiProtocol?: string;
  apiKey?: string;
  enabled?: boolean;
  allowLocal?: boolean;
  customHeaders?: Record<string, string>;
  isPreset?: boolean;
  models?: AiModel[];
}

export interface AiEngineConfig {
  enabled?: boolean;
  priority?: AiPriorityMode | string;
  autoSaveToBank?: boolean;
  defaultFolderId?: number;
  enableSameQuestionCheck?: boolean;
  enableVisionForImages?: boolean;
  modelTimeout?: number;
  modelRetryCount?: number;
  batchSize?: number;
  localServerEnabled?: boolean;
  localServerPort?: number;
  localServerToken?: string;
}

export interface AiSearchConfig {
  enabled?: boolean;
  provider?: string;
  tavilyApiKey?: string;
  braveApiKey?: string;
  exaApiKey?: string;
  zhipuApiKey?: string;
  youApiKey?: string;
  deepseekApiKey?: string;
  [key: string]: unknown;
}

export interface AiConfig {
  presetVersion?: number;
  platforms?: AiPlatform[];
  selectedTextModels?: string[];
  selectedSummaryModels?: string[];
  selectedVisionModel?: string | null;
  selectedAgentModel?: string | null;
  search?: AiSearchConfig;
  engine?: AiEngineConfig;
  [key: string]: unknown;
}

export interface AiFolder {
  id: number;
  name: string;
  parentId?: number;
}

export interface NotificationConfig extends Partial<CoreNotificationConfig> {
  provider?: string;
  url?: string;
  tg_chat_id?: string;
  [key: string]: unknown;
}

export interface ChaoxingSettingsDraft {
  speed?: number;
  jobs?: number;
  notopen_action?: string;
  tiku_config?: TikuConfig;
  notification_config?: NotificationConfig;
  ocr_config?: Record<string, unknown>;
  shutdown_on_complete?: boolean;
  include_homework?: boolean;
  parallel_media?: boolean;
  [key: string]: unknown;
}

export interface CooperationPatch {
  parallelMedia?: boolean;
  enabled?: boolean;
  priority?: AiPriorityMode | string;
  batchSize?: number;
}

export interface OcsValidationResult {
  status: 'empty' | 'url' | 'valid' | 'error';
  message: string;
}

export interface DefaultRoleSelection {
  selectedTextModels: string[];
  selectedSummaryModels: string[];
  selectedVisionModel: string | null;
  selectedAgentModel: string | null;
}

export interface CreateModelEntryInput {
  rawModelId: string;
  displayName?: string;
  hasVision?: boolean;
  enableThinking?: boolean;
}

export interface LocalModelScanItem {
  id: string;
  display_name?: string;
  has_vision?: boolean;
  enable_thinking?: boolean;
}

export interface LocalModelScanService {
  service_type?: string;
  name: string;
  host: string;
  port: number;
  base_url: string;
  api_protocol?: string;
  requires_api_key?: boolean;
  default_api_key?: string;
  filtered_out_count?: number;
  models?: LocalModelScanItem[];
}

export interface AiModelTestResult {
  ok?: boolean;
  status?: string;
  latencyMs?: number;
  error?: string;
}

export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = Object.freeze([
  {
    id: 'models',
    path: '/settings/models',
    label: 'AI 模型与角色',
    shortLabel: '模型',
    description: '供应商凭证、4 角色路由与自定义请求头',
    icon: Cpu,
    desktopOnly: false,
  },
  {
    id: 'engine',
    path: '/settings/engine',
    label: '题库与查题引擎',
    shortLabel: '引擎',
    description: '双题库策略、外部 OCS、联网搜题与本地服务',
    icon: SlidersHorizontal,
    desktopOnly: false,
  },
  {
    id: 'preferences',
    path: '/settings/preferences',
    label: '偏好与通知',
    shortLabel: '偏好',
    description: '任务通知、自动关机、下载目录、主题与账号',
    icon: Wrench,
    desktopOnly: false,
  },
  {
    id: 'desktop',
    path: '/settings/desktop',
    label: '桌面与诊断',
    shortLabel: '桌面',
    description: '窗口关闭行为、版本更新与本地验证码引擎',
    icon: Monitor,
    desktopOnly: true,
  },
]);

export const PRIORITY_OPTIONS: readonly PriorityOption[] = Object.freeze([
  {
    id: 'local_ocs_ai',
    title: '本地 SQLite → 外部 OCS → 内置 AI',
    description: '推荐：优先命中本地题库，未命中再查外部 OCS，最后由 AI 解答并入库。',
  },
  {
    id: 'local_ai_ocs',
    title: '本地 SQLite → 内置 AI → 外部 OCS',
    description: '优先使用本地与 AI 多模型推理，再回退到外部 OCS 题库。',
  },
  {
    id: 'local_ai_only',
    title: '仅本地 SQLite + 内置 AI',
    description: '不请求外部第三方 OCS 接口，全部由本地题库与 AI 完成。',
  },
  {
    id: 'ocs_only',
    title: '仅外部 OCS（新答案自动入库）',
    description: '不消耗 AI 模型额度，仅通过外部 OCS 查题并沉淀到本地库。',
  },
]);

export const DEFAULT_SEARCH_PROVIDERS: readonly AiSearchProvider[] = Object.freeze([
  { id: 'tavily', name: 'Tavily', keyField: 'tavilyApiKey', website: 'https://www.tavily.com/' },
  { id: 'brave', name: 'Brave Search', keyField: 'braveApiKey', website: 'https://brave.com/search/api/' },
  { id: 'exa', name: 'Exa', keyField: 'exaApiKey', website: 'https://exa.ai/' },
  { id: 'zhipu', name: '智谱联网搜索', keyField: 'zhipuApiKey', website: 'https://open.bigmodel.cn/' },
  { id: 'you', name: 'You.com', keyField: 'youApiKey', website: 'https://you.com/' },
  { id: 'deepseek', name: 'DeepSeek', keyField: 'deepseekApiKey', website: 'https://api-docs.deepseek.com/' },
]);

export const NOTIFICATION_PROVIDERS: readonly NotificationProviderOption[] = Object.freeze([
  { value: '', label: '不使用通知', hint: '' },
  { value: 'Windows', label: 'Windows 系统通知', hint: '直接推送系统桌面通知，无需填写 URL' },
  { value: 'ServerChan', label: 'Server酱', hint: 'https://sctapi.ftqq.com/YOUR_KEY.send' },
  { value: 'Qmsg', label: 'Qmsg酱', hint: 'https://qmsg.zendee.cn/send/YOUR_KEY' },
  { value: 'Bark', label: 'Bark', hint: 'https://api.day.app/YOUR_KEY/' },
  { value: 'Telegram', label: 'Telegram', hint: 'https://api.telegram.org/botYOUR_TOKEN/sendMessage' },
]);

export const QUICK_SETUP_IDS: readonly string[] = Object.freeze(['deepseek', 'openai', 'gemini', 'siliconflow', 'ollama']);

export function canonicalJson(value: unknown): string {
  const normalize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(normalize);
    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .filter((key) => record[key] !== undefined)
          .map((key) => [key, normalize(record[key])]),
      );
    }
    return node;
  };
  return JSON.stringify(normalize(value));
}

/**
 * Counts top-level and nested changed fields between two plain config objects
 * so UnsavedChangesBar reports a concrete modification count.
 */
export function countChangedFields(
  base: Record<string, unknown> | null | undefined,
  draft: Record<string, unknown> | null | undefined,
): number {
  if (!base || !draft) return 0;
  if (canonicalJson(base) === canonicalJson(draft)) return 0;

  let count = 0;
  const keys = new Set([...Object.keys(base), ...Object.keys(draft)]);
  for (const key of keys) {
    const a = base[key];
    const b = draft[key];
    if (canonicalJson(a) === canonicalJson(b)) continue;
    if (
      a && b
      && typeof a === 'object' && typeof b === 'object'
      && !Array.isArray(a) && !Array.isArray(b)
    ) {
      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;
      const nestedKeys = new Set([...Object.keys(aObj), ...Object.keys(bObj)]);
      let nestedDiff = 0;
      for (const nk of nestedKeys) {
        if (canonicalJson(aObj[nk]) !== canonicalJson(bObj[nk])) nestedDiff += 1;
      }
      count += Math.max(1, nestedDiff);
    } else {
      count += 1;
    }
  }
  return Math.max(1, count);
}

/**
 * Real-time validation for external OCS question bank config:
 * accepts empty text, http(s) subscription URLs, or valid JSON arrays/objects.
 */
export function validateOcsConfigInput(rawText: string | null | undefined): OcsValidationResult {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { status: 'empty', message: '留空则不请求外部 OCS 题库' };
  }
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return { status: 'url', message: '已识别为 OCS 题库订阅链接（保存时不会主动请求）' };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return {
        status: 'valid',
        message: `JSON 语法正确，共包含 ${parsed.length} 条题库规则`,
      };
    }
    if (parsed && typeof parsed === 'object') {
      return { status: 'valid', message: 'JSON 对象语法正确' };
    }
    return { status: 'error', message: 'OCS 配置应为 JSON 数组或以 http(s):// 开头的订阅链接' };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '';
    return {
      status: 'error',
      message: `JSON 语法错误：${errMsg || '请检查括号、引号与逗号'}`,
    };
  }
}

export function isRemoteOrMobileOcsHost(isCompactViewport = false): boolean {
  if (isCompactViewport) return true;
  if (isTauriDesktop()) return false;
  if (typeof window === 'undefined') return false;
  const host = String(window.location?.hostname || '').toLowerCase();
  return host !== '127.0.0.1' && host !== 'localhost';
}

export function generateLocalServerToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const length = 32;
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(length);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  }
  let fallback = '';
  for (let i = 0; i < length; i += 1) {
    fallback += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return fallback;
}

export function hasConfiguredAiKey(aiConfig: AiConfig | null | undefined): boolean {
  const platforms = aiConfig?.platforms || [];
  return platforms.some((p) => {
    if (p.enabled === false) return false;
    if (p.id === 'ollama') return true;
    return Boolean(String(p.apiKey || '').trim());
  });
}

export function pickDefaultRolesForPlatform(platform: AiPlatform | null | undefined): DefaultRoleSelection {
  const models = (platform?.models || []).filter((m) => m.enabled !== false);
  if (!models.length) {
    return {
      selectedTextModels: [],
      selectedSummaryModels: [],
      selectedVisionModel: null,
      selectedAgentModel: null,
    };
  }
  const primary = models[0];
  const thinking = models.find((m) => m.enableThinking) || primary;
  const vision = models.find((m) => m.hasVision) || null;
  return {
    selectedTextModels: [primary.id],
    selectedSummaryModels: [thinking.id],
    selectedVisionModel: vision ? vision.id : null,
    selectedAgentModel: primary.id,
  };
}

export function normalizeCustomHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = String(key || '').trim();
    if (!k) continue;
    result[k] = String(value ?? '');
  }
  return result;
}

export function createCustomPlatform(id = `custom_${Date.now()}`): AiPlatform {
  return {
    id,
    name: '自定义平台',
    displayName: '自定义 OpenAI 兼容平台',
    baseUrl: 'https://api.example.com/v1',
    apiProtocol: 'openai_chat',
    apiKey: '',
    enabled: true,
    customHeaders: {},
    isPreset: false,
    models: [],
  };
}

export function createModelEntry(
  platformId: string,
  { rawModelId, displayName, hasVision, enableThinking }: CreateModelEntryInput,
): AiModel {
  return {
    id: `${platformId}/${rawModelId}`,
    modelId: rawModelId,
    displayName: displayName || rawModelId,
    platformId,
    enabled: true,
    hasVision: Boolean(hasVision),
    enableThinking: Boolean(enableThinking),
    thinkingEffort: 'medium',
    temperature: 0.2,
    maxTokens: 4096,
  };
}
