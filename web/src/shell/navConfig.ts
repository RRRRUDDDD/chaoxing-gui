import {
  Activity,
  BookOpen,
  ClipboardList,
  Database,
  Layers,
  MessageSquare,
  Network,
  SearchCheck,
  Settings,
  Sliders,
  Cpu,
  Bell,
  Monitor,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  id: string;
  path: string;
  matchPrefixes: readonly string[];
  label: string;
  railLabel: string;
  description: string;
  icon: LucideIcon;
  keywords: readonly string[];
}

export interface NavItemWithGroup extends NavItem {
  groupId: string;
  groupLabel: string;
}

export interface NavGroup {
  id: string;
  label: string;
  items: readonly NavItem[];
}

export interface CompanionSubRoute {
  id: string;
  tab: string;
  path: string;
  legacyPaths: readonly string[];
  label: string;
  shortLabel: string;
  description: string;
  icon: LucideIcon;
  fullHeightMobile: boolean;
  keywords: readonly string[];
}

export interface SettingsSubRoute {
  id: string;
  tab: string;
  path: string;
  label: string;
  description: string;
  icon: LucideIcon;
  desktopOnly?: boolean;
  keywords: readonly string[];
}

export interface MobileNavTab {
  id: string;
  label: string;
  path: string;
  matchPrefixes: readonly string[];
  icon: LucideIcon;
}

export interface RouteMeta {
  id: string;
  tab?: string;
  title: string;
  shortTitle: string;
  fullHeightMobile: boolean;
}

export const NAV_GROUPS: readonly NavGroup[] = Object.freeze([
  {
    id: 'learning',
    label: '刷课与任务',
    items: [
      {
        id: 'courses',
        path: '/courses',
        matchPrefixes: ['/courses'],
        label: '课程与任务',
        railLabel: '课程',
        description: '选择课程、配置任务模式与参数',
        icon: BookOpen,
        keywords: ['courses', '选课', '刷课', '学习', '作业', '下载'],
      },
      {
        id: 'monitor',
        path: '/monitor',
        matchPrefixes: ['/monitor'],
        label: '任务进度',
        railLabel: '进度',
        description: '查看任务进度、课程明细与执行日志',
        icon: Activity,
        keywords: ['monitor', 'progress', '进度', '日志', '监控'],
      },
    ],
  },
  {
    id: 'auxiliary',
    label: '辅助与设置',
    items: [
      {
        id: 'companion',
        path: '/companion/query',
        matchPrefixes: ['/companion', '/ai/hub', '/bank', '/practice', '/graph', '/tutor'],
        label: '伴学工具',
        railLabel: '伴学',
        description: '查题、题库、刷题、图谱与 AI 对话',
        icon: Layers,
        keywords: ['companion', 'ai', '伴学', '工具', '查题', '题库', '刷题', '图谱', '对话'],
      },
      {
        id: 'settings',
        path: '/settings/models',
        matchPrefixes: ['/settings'],
        label: '设置中心',
        railLabel: '设置',
        description: '模型、引擎、题库、通知与桌面偏好设置',
        icon: Settings,
        keywords: ['settings', 'config', '设置', '偏好', '配置'],
      },
    ],
  },
]);

export const ALL_NAV_ITEMS: readonly NavItemWithGroup[] = Object.freeze(
  NAV_GROUPS.flatMap((group) => group.items.map((item) => ({ ...item, groupId: group.id, groupLabel: group.label }))),
);

export const COMPANION_SUB_ROUTES: readonly CompanionSubRoute[] = Object.freeze([
  {
    id: 'companion-query',
    tab: 'query',
    path: '/companion/query',
    legacyPaths: ['/ai/hub'],
    label: '在线查题',
    shortLabel: '查题',
    description: '查题测试、状态概览与查题日志',
    icon: SearchCheck,
    fullHeightMobile: false,
    keywords: ['hub', 'query', '查题', '概览', 'ai', '日志'],
  },
  {
    id: 'companion-bank',
    tab: 'bank',
    path: '/companion/bank',
    legacyPaths: ['/bank'],
    label: '题库管理',
    shortLabel: '题库',
    description: '管理目录树、本地题目与待修正核对',
    icon: Database,
    fullHeightMobile: false,
    keywords: ['bank', 'questions', '题库', '目录', '纠错'],
  },
  {
    id: 'companion-practice',
    tab: 'practice',
    path: '/companion/practice',
    legacyPaths: ['/practice'],
    label: '刷题练习',
    shortLabel: '刷题',
    description: '按薄弱项、错题或随机模式专项练习',
    icon: ClipboardList,
    fullHeightMobile: false,
    keywords: ['practice', 'quiz', '刷题', '练习', '错题'],
  },
  {
    id: 'companion-graph',
    tab: 'graph',
    path: '/companion/graph',
    legacyPaths: ['/graph'],
    label: '知识图谱',
    shortLabel: '图谱',
    description: '知识网络画布与艾宾浩斯遗忘曲线复习',
    icon: Network,
    fullHeightMobile: true,
    keywords: ['graph', 'fsrs', '图谱', '知识', '记忆', '复习'],
  },
  {
    id: 'companion-chat',
    tab: 'chat',
    path: '/companion/chat',
    legacyPaths: ['/tutor'],
    label: 'AI 对话',
    shortLabel: '对话',
    description: '多会话伴学对话与 Agent 工具调用',
    icon: MessageSquare,
    fullHeightMobile: true,
    keywords: ['tutor', 'chat', 'agent', '对话', '助手'],
  },
]);

export const SETTINGS_SUB_ROUTES: readonly SettingsSubRoute[] = Object.freeze([
  {
    id: 'settings-models',
    tab: 'models',
    path: '/settings/models',
    label: '模型与角色',
    description: 'AI 平台供应商、API Key 与四角色路由',
    icon: Cpu,
    keywords: ['models', 'provider', 'key', 'ollama', '模型', '供应商', '角色'],
  },
  {
    id: 'settings-engine',
    tab: 'engine',
    path: '/settings/engine',
    label: '引擎与题库',
    description: '双题库协同、外部 OCS、联网搜题与本地 HTTP 服务',
    icon: Sliders,
    keywords: ['engine', 'ocs', 'tiku', 'search', '题库', '搜题', '本地服务'],
  },
  {
    id: 'settings-preferences',
    tab: 'preferences',
    path: '/settings/preferences',
    label: '通知与偏好',
    description: '任务通知、完成后关机、下载目录与外观主题',
    icon: Bell,
    keywords: ['preferences', 'notify', 'shutdown', 'theme', '通知', '关机', '主题'],
  },
  {
    id: 'settings-desktop',
    tab: 'desktop',
    path: '/settings/desktop',
    label: '桌面与诊断',
    description: '窗口关闭行为、版本更新检查与内置验证码诊断',
    icon: Monitor,
    desktopOnly: true,
    keywords: ['desktop', 'tauri', 'update', 'ocr', '桌面', '更新', '诊断'],
  },
]);

export const MOBILE_NAV_TABS: readonly MobileNavTab[] = Object.freeze([
  {
    id: 'courses',
    label: '课程',
    path: '/courses',
    matchPrefixes: ['/courses'],
    icon: BookOpen,
  },
  {
    id: 'monitor',
    label: '进度',
    path: '/monitor',
    matchPrefixes: ['/monitor'],
    icon: Activity,
  },
  {
    id: 'companion',
    label: '伴学',
    path: '/companion/query',
    matchPrefixes: ['/companion', '/ai/hub', '/bank', '/practice', '/graph', '/tutor'],
    icon: Layers,
  },
  {
    id: 'settings',
    label: '设置',
    path: '/settings',
    matchPrefixes: ['/settings'],
    icon: Settings,
  },
]);

export function matchesRoutePrefixes(pathname: string, prefixes: readonly string[] = []): boolean {
  if (!pathname) return false;
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function isCompanionChatRoute(pathname = ''): boolean {
  return matchesRoutePrefixes(pathname, ['/companion/chat', '/tutor']);
}

export function getRouteMeta(pathname = '/courses'): RouteMeta {
  const settingsMatch = SETTINGS_SUB_ROUTES.find(
    (sub) => pathname === sub.path || pathname.startsWith(`${sub.path}/`),
  );
  if (settingsMatch) {
    return {
      id: settingsMatch.id,
      title: `设置中心 · ${settingsMatch.label}`,
      shortTitle: settingsMatch.label,
      fullHeightMobile: false,
    };
  }

  const companionMatch = COMPANION_SUB_ROUTES.find(
    (sub) => matchesRoutePrefixes(pathname, [sub.path, ...(sub.legacyPaths || [])]),
  );
  if (companionMatch) {
    return {
      id: companionMatch.id,
      tab: companionMatch.tab,
      title: `伴学工具 · ${companionMatch.label}`,
      shortTitle: '伴学',
      fullHeightMobile: Boolean(companionMatch.fullHeightMobile),
    };
  }

  if (pathname === '/companion' || pathname === '/companion/') {
    const defaultSub = COMPANION_SUB_ROUTES[0];
    return {
      id: defaultSub.id,
      tab: defaultSub.tab,
      title: `伴学工具 · ${defaultSub.label}`,
      shortTitle: '伴学',
      fullHeightMobile: Boolean(defaultSub.fullHeightMobile),
    };
  }

  const navMatch = ALL_NAV_ITEMS.find((item) => matchesRoutePrefixes(pathname, item.matchPrefixes));
  if (navMatch) {
    return {
      id: navMatch.id,
      title: navMatch.label,
      shortTitle: navMatch.railLabel,
      fullHeightMobile: false,
    };
  }

  return {
    id: 'courses',
    title: '超星学习通',
    shortTitle: '学习通',
    fullHeightMobile: false,
  };
}
