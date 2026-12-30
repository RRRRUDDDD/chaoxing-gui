import type {
  AgentChatSession,
  ChaoxingAgentContext,
  ChaoxingAgentPayload,
  ExportMarkdownResult,
  MatchedSessionItem,
  QuestionFormDraft,
  QuestionType,
  QuickPrompt,
  SessionRecencyGroup,
  SlashCommandItem,
} from './types';

export const SLASH_COMMANDS: readonly SlashCommandItem[] = Object.freeze([
  {
    cmd: '/courses',
    label: '查看学习通课程',
    description: '列出当前学习通账号全部课程与默认选课状态',
    prompt: '帮我列出当前学习通账号的全部课程，并查看当前是否有正在运行的刷课任务',
  },
  {
    cmd: '/status',
    label: '查询刷课进度',
    description: '查看实时刷课任务进度、播放中视频与最近日志',
    prompt: '查看当前学习通刷课任务的最新进度、正在播放的视频任务和最近日志',
  },
  {
    cmd: '/homeworks',
    label: '查看独立作业',
    description: '扫描课程独立作业清单并检查截止状态',
    prompt: '帮我列出课程并扫描当前待完成的独立作业清单与截止状态',
  },
  {
    cmd: '/mistakes',
    label: '诊断薄弱错题',
    description: '统计刷题正确率并分析薄弱错题与待修正题目',
    prompt: '帮我统计刷题正确率、分析薄弱错题规律，并列出需要核对的待修正题目',
  },
  {
    cmd: '/review',
    label: '今日复习计划',
    description: '按艾宾浩斯遗忘曲线生成今日到期知识点复习计划',
    prompt: '查看我的学习总览和知识图谱到期与低留存知识点，制定今天的艾宾浩斯复习计划',
  },
  {
    cmd: '/graph',
    label: '梳理知识图谱',
    description: '检查现有学科知识图谱结构并给出待强化节点建议',
    prompt: '查看我当前的学科知识图谱与节点掌握情况，梳理薄弱分支并给出下一步强化建议',
  },
  {
    cmd: '/logs',
    label: '排查查题日志',
    description: '检视最近查题记录与失败请求，定位配置或题库问题',
    prompt: '查看最近的查题请求日志和失败原因，帮我排查模型连通性或题库匹配问题',
  },
]);

export function matchSlashCommands(draftText: string | null | undefined): SlashCommandItem[] {
  const raw = String(draftText || '');
  if (!raw.startsWith('/') || /\s/.test(raw)) return [];
  const low = raw.toLowerCase();
  return SLASH_COMMANDS.filter((item) => item.cmd.startsWith(low));
}

export function emptyQuestionForm(folderId = 0): QuestionFormDraft {
  return {
    id: null,
    question: '',
    options: '',
    questionType: 'single',
    answer: '',
    explanation: '',
    folderId,
    isAi: false,
    isPendingCorrection: false,
    difficulty: 0,
    importance: 0,
    mastery: 0,
  };
}

export function parseQAToQuestionForm(
  userQ: string | null | undefined,
  assistantA: string | null | undefined,
  folderId = 0,
): QuestionFormDraft {
  const base = emptyQuestionForm(folderId);
  const rawQ = String(userQ || '').trim();
  const rawA = String(assistantA || '').trim();

  const lines = rawQ.split(/\r?\n/);
  const stemLines: string[] = [];
  const optionLines: string[] = [];
  for (const line of lines) {
    if (/^\s*[A-F][.、)）:：\s]+/.test(line)) {
      optionLines.push(line.trim());
    } else if (optionLines.length === 0) {
      stemLines.push(line);
    } else {
      optionLines.push(line.trim());
    }
  }
  const stem = (stemLines.join('\n').trim() || rawQ).slice(0, 1000);
  const options = optionLines.join('\n').slice(0, 1000);

  let answer = rawA;
  let explanation = '';
  const ansMatch = rawA.match(/(?:^|\n)\s*(?:\*\*|【)?(?:参考答案|标准答案|正确答案|答案)(?:\*\*|】)?\s*[:：]\s*([^\n]+)/i);
  const expMatch = rawA.match(/(?:^|\n)\s*(?:\*\*|【)?(?:解析|题目解析|解题思路|核心考点)(?:\*\*|】)?\s*[:：]?\s*([\s\S]+)$/i);
  if (ansMatch) {
    answer = ansMatch[1].replace(/\*\*/g, '').trim();
    if (expMatch) {
      explanation = expMatch[1].trim();
    } else {
      explanation = rawA.slice(rawA.indexOf(ansMatch[0]) + ansMatch[0].length).trim();
    }
  } else if (rawA.length > 160) {
    const firstPara = rawA.split(/\n{2,}/)[0]?.trim() || '';
    if (firstPara && firstPara.length <= 240) {
      answer = firstPara;
      explanation = rawA.slice(firstPara.length).trim();
    }
  }

  let questionType: QuestionType = 'short';
  if (optionLines.length >= 2) {
    questionType = /###|[,，、]/.test(answer) && /^[A-F,，、\s#]+$/i.test(answer) ? 'multiple' : 'single';
  } else if (/^(正确|错误|对|错|true|false)$/i.test(answer)) {
    questionType = 'judgement';
  } else if (/_{2,}|（\s*）|\(\s*\)/.test(stem)) {
    questionType = 'completion';
  }

  return {
    ...base,
    question: stem,
    options,
    questionType,
    answer: answer.slice(0, 1200),
    explanation: explanation.slice(0, 2000),
    isAi: true,
  };
}

export function formatSessionAsMarkdown(
  session: AgentChatSession | null | undefined,
  { includeTools = false }: { includeTools?: boolean } = {},
): string {
  const title = session?.title || 'AI 助手学习笔记';
  const lines = [`# ${title}`, ''];
  if (session?.summary) {
    lines.push(`> 早期对话学习背景摘要：${session.summary}`, '');
  }
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  for (const msg of msgs) {
    if (msg.role === 'user') {
      lines.push('## 提问', '');
      if ((msg.imageCount ?? 0) > 0) {
        lines.push(`*（附带 ${msg.imageCount} 张题目截图）*`, '');
      }
      lines.push(String(msg.content || '').trim(), '');
    } else if (msg.role === 'assistant') {
      const meta = [msg.modelName || 'AI 助手'];
      if ((msg.usage?.totalTokens ?? 0) > 0) meta.push(`${msg.usage?.totalTokens} tokens`);
      lines.push(`### 助手回复（${meta.join(' · ')}）`, '');
      if (includeTools && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        lines.push('**已执行操作**：');
        for (const tc of msg.toolCalls) {
          lines.push(`- [${tc.ok ? '成功' : '失败'}] ${tc.label || tc.name}：${tc.summary || ''}`);
        }
        lines.push('');
      }
      lines.push(String(msg.content || '').trim(), '', '---', '');
    }
  }
  return `${lines.join('\n').trim()}\n`;
}

export async function exportSessionMarkdown(
  session: AgentChatSession | null | undefined,
): Promise<ExportMarkdownResult> {
  const md = formatSessionAsMarkdown(session);
  const safeName = String(session?.title || 'ai-notes')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .slice(0, 48) || 'ai-notes';
  try {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof document !== 'undefined') {
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { method: 'download', markdown: md };
    }
  } catch {
    // Fallback to clipboard below
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(md);
    return { method: 'clipboard', markdown: md };
  }
  return { method: 'memory', markdown: md };
}

export function buildChaoxingAgentPayload(
  chaoxingContext: ChaoxingAgentContext | null | undefined,
): ChaoxingAgentPayload | null {
  const cxUser = chaoxingContext?.userInfo;
  if (!cxUser?.username) return null;
  return {
    username: cxUser.username,
    password: cxUser.password || '',
    use_cookies: cxUser.use_cookies === true,
    activeTaskId: chaoxingContext?.activeTaskId || null,
    taskStatus: chaoxingContext?.taskStatus || null,
  };
}

export function buildQuickPrompts(
  chaoxingContext: ChaoxingAgentContext | null | undefined,
  { compact = false }: { compact?: boolean } = {},
): QuickPrompt[] {
  const loggedIn = Boolean(chaoxingContext?.userInfo?.username);
  const taskRunning = Boolean(
    chaoxingContext?.activeTaskId
    && !['completed', 'partial', 'error', 'cancelled', 'missing'].includes(chaoxingContext?.taskStatus ?? ''),
  );
  if (loggedIn && taskRunning) {
    return [
      {
        title: '查看当前刷课进度',
        text: '查看当前学习通刷课任务的最新进度、正在播放的视频任务和最近日志',
      },
      {
        title: '诊断薄弱错题',
        text: '帮我统计刷题正确率、分析薄弱错题规律，并指出最容易丢分的知识点',
      },
      {
        title: '生成今日复习计划',
        text: '查看我的学习总览和到期知识点，制定今天的艾宾浩斯复习计划',
      },
    ];
  }
  if (loggedIn) {
    return [
      {
        title: compact ? '查看学习通课程' : '查看学习通课程与进度',
        text: '帮我列出当前学习通账号的全部课程，并查看当前是否有正在运行的刷课任务',
      },
      {
        title: '核对待修正错题',
        text: '帮我检索本地题库里的待修正错题，逐题核对答案并给出修正建议',
      },
      {
        title: '今日复习计划',
        text: '查看我的学习总览与知识图谱留存情况，制定今天的艾宾浩斯复习计划',
      },
    ];
  }
  return [
    {
      title: '诊断薄弱错题',
      text: '帮我分析当前题库的薄弱错题与待修正题目，总结最容易丢分的知识点',
    },
    {
      title: '今日复习计划',
      text: '查看我的学习总览和知识图谱留存率，制定今天的艾宾浩斯复习计划',
    },
    {
      title: '薄弱点针对自测',
      text: '结合我的薄弱错题或学科图谱，给我出 3 道针对性练习题，每题附带答案和解析',
    },
  ];
}

export function groupSessionsByRecency(matchedItems: MatchedSessionItem[]): SessionRecencyGroup[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 6 * 24 * 60 * 60 * 1000;

  const groups: SessionRecencyGroup[] = [
    { id: 'today', label: '今天', items: [] },
    { id: 'week', label: '近 7 天', items: [] },
    { id: 'older', label: '更早', items: [] },
  ];

  for (const entry of matchedItems) {
    const rawTs = entry.session?.updatedAt || entry.session?.createdAt;
    const ts = rawTs ? Date.parse(rawTs) : NaN;
    if (!Number.isFinite(ts) || ts >= startOfToday) {
      groups[0].items.push(entry);
    } else if (ts >= sevenDaysAgo) {
      groups[1].items.push(entry);
    } else {
      groups[2].items.push(entry);
    }
  }

  return groups.filter((g) => g.items.length > 0);
}
