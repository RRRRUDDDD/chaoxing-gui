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
} from 'lucide-react';

export const NAV_GROUPS = Object.freeze([
  {
    id: 'learning',
    label: '学习与任务',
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
    id: 'ai',
    label: 'AI 伴学与知识',
    items: [
      {
        id: 'ai-hub',
        path: '/ai/hub',
        matchPrefixes: ['/ai/hub'],
        label: '在线查题',
        railLabel: '查题',
        description: '查题测试、状态概览与查题日志',
        icon: SearchCheck,
        keywords: ['hub', '查题', '概览', 'ai'],
      },
      {
        id: 'bank',
        path: '/bank',
        matchPrefixes: ['/bank'],
        label: '题库管理',
        railLabel: '题库',
        description: '管理目录树、本地题目与待修正核对',
        icon: Database,
        keywords: ['bank', 'questions', '题库', '目录', '纠错'],
      },
      {
        id: 'practice',
        path: '/practice',
        matchPrefixes: ['/practice'],
        label: '刷题练习',
        railLabel: '刷题',
        description: '按薄弱项、错题或随机模式专项练习',
        icon: ClipboardList,
        keywords: ['practice', 'quiz', '刷题', '练习', '错题'],
      },
      {
        id: 'graph',
        path: '/graph',
        matchPrefixes: ['/graph'],
        label: '知识图谱',
        railLabel: '图谱',
        description: '知识网络画布与艾宾浩斯遗忘曲线复习',
        icon: Network,
        keywords: ['graph', 'fsrs', '图谱', '知识', '记忆', '复习'],
      },
      {
        id: 'tutor',
        path: '/tutor',
        matchPrefixes: ['/tutor'],
        label: 'AI 对话',
        railLabel: '对话',
        description: '多会话伴学对话与 Agent 工具调用',
        icon: MessageSquare,
        keywords: ['tutor', 'chat', 'agent', '对话', '助手'],
      },
    ],
  },
  {
    id: 'system',
    label: '系统',
    items: [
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

export const ALL_NAV_ITEMS = Object.freeze(
  NAV_GROUPS.flatMap((group) => group.items.map((item) => ({ ...item, groupId: group.id, groupLabel: group.label }))),
);

export const SETTINGS_SUB_ROUTES = Object.freeze([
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

export const MOBILE_NAV_TABS = Object.freeze([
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
    id: 'knowledge',
    label: '知识',
    path: '/practice',
    matchPrefixes: ['/practice', '/bank', '/graph'],
    icon: Layers,
  },
  {
    id: 'ai',
    label: 'AI',
    path: '/tutor',
    matchPrefixes: ['/tutor', '/ai/hub'],
    icon: MessageSquare,
  },
  {
    id: 'settings',
    label: '设置',
    path: '/settings',
    matchPrefixes: ['/settings'],
    icon: Settings,
  },
]);

export const COMPACT_SECONDARY_NAV_GROUPS = Object.freeze([
  {
    id: 'knowledge',
    label: '知识模块切换',
    matchPrefixes: ['/practice', '/bank', '/graph'],
    items: [
      { id: 'practice', path: '/practice', label: '刷题练习', matchPrefixes: ['/practice'] },
      { id: 'bank', path: '/bank', label: '题库管理', matchPrefixes: ['/bank'] },
      { id: 'graph', path: '/graph', label: '知识图谱', matchPrefixes: ['/graph'] },
    ],
  },
  {
    id: 'ai',
    label: 'AI 模块切换',
    matchPrefixes: ['/tutor', '/ai/hub'],
    items: [
      { id: 'tutor', path: '/tutor', label: 'AI 对话', matchPrefixes: ['/tutor'] },
      { id: 'ai-hub', path: '/ai/hub', label: '在线查题', matchPrefixes: ['/ai/hub'] },
    ],
  },
]);

export function getCompactSecondaryNavGroup(pathname = '') {
  return COMPACT_SECONDARY_NAV_GROUPS.find((group) => matchesRoutePrefixes(pathname, group.matchPrefixes)) || null;
}

export function matchesRoutePrefixes(pathname, prefixes = []) {
  if (!pathname) return false;
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export function getRouteMeta(pathname = '/courses') {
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

  const navMatch = ALL_NAV_ITEMS.find((item) => matchesRoutePrefixes(pathname, item.matchPrefixes));
  if (navMatch) {
    return {
      id: navMatch.id,
      title: navMatch.label,
      shortTitle: navMatch.railLabel,
      fullHeightMobile: navMatch.id === 'tutor' || navMatch.id === 'graph',
    };
  }

  return {
    id: 'courses',
    title: '超星学习通',
    shortTitle: '学习通',
    fullHeightMobile: false,
  };
}
