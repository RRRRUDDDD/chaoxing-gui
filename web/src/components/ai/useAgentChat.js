import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aiApi } from '../../api/aiApi';
import { buildChaoxingAgentPayload } from './aiShared';
import { MAX_ATTACHED_IMAGES, prepareAttachedImages } from './imageUtils';
import { emptyQuestionForm } from './question-bank/QuestionEditorModal';

const AUTO_APPROVE_KEY = 'chaoxing_agent_auto_approve_low_risk';

function readAutoApprovePref() {
  try {
    return localStorage.getItem(AUTO_APPROVE_KEY) === '1';
  } catch {
    return false;
  }
}

export const SLASH_COMMANDS = [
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
];

export function matchSlashCommands(draftText) {
  const raw = String(draftText || '');
  if (!raw.startsWith('/') || /\s/.test(raw)) return [];
  const low = raw.toLowerCase();
  return SLASH_COMMANDS.filter((item) => item.cmd.startsWith(low));
}

export function parseQAToQuestionForm(userQ, assistantA, folderId = 0) {
  const base = emptyQuestionForm(folderId);
  const rawQ = String(userQ || '').trim();
  const rawA = String(assistantA || '').trim();

  // Attempt to separate stem and A/B/C/D options if user pasted an MCQ
  const lines = rawQ.split(/\r?\n/);
  const stemLines = [];
  const optionLines = [];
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

  // Extract structured answer & explanation if assistant reply uses explicit markers
  let answer = rawA;
  let explanation = '';
  const ansMatch = rawA.match(/(?:^|\n)\s*(?:\*\*|【)?(?:参考答案|标准答案|正确答案|答案)(?:\*\*|】)?\s*[:：]\s*([^\n]+)/i);
  const expMatch = rawA.match(/(?:^|\n)\s*(?:\*\*|【)?(?:解析|题目解析|解题思路|核心考点)(?:\*\*|】)?\s*[:：]?\s*([\s\S]+)$/i);
  if (ansMatch) {
    answer = ansMatch[1].replace(/\*\*/g, '').trim();
    if (expMatch) {
      explanation = expMatch[1].trim();
    } else {
      const rest = rawA.slice(rawA.indexOf(ansMatch[0]) + ansMatch[0].length).trim();
      explanation = rest;
    }
  } else if (rawA.length > 160) {
    const firstPara = rawA.split(/\n{2,}/)[0]?.trim() || '';
    if (firstPara && firstPara.length <= 240) {
      answer = firstPara;
      explanation = rawA.slice(firstPara.length).trim();
    }
  }

  let questionType = 'short';
  if (optionLines.length >= 2) {
    questionType = /###|[,，、]/.test(answer) && /^[A-F,，、\s#]+$/i.test(answer) ? 'multiple' : 'single';
  } else if (/^(正确|错误|对|错|√|×|true|false)$/i.test(answer)) {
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

export function formatSessionAsMarkdown(session, { includeTools = false } = {}) {
  const title = session?.title || 'AI 助教学习笔记';
  const lines = [`# ${title}`, ''];
  if (session?.summary) {
    lines.push(`> 早期对话学习背景摘要：${session.summary}`, '');
  }
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  for (const msg of msgs) {
    if (msg.role === 'user') {
      lines.push(`## 提问`, '');
      if (msg.imageCount > 0) {
        lines.push(`*（附带 ${msg.imageCount} 张题目截图）*`, '');
      }
      lines.push(String(msg.content || '').trim(), '');
    } else if (msg.role === 'assistant') {
      const meta = [msg.modelName || 'AI 助教'];
      if (msg.usage?.totalTokens > 0) meta.push(`${msg.usage.totalTokens} tokens`);
      lines.push(`### 助教回复（${meta.join(' · ')}）`, '');
      if (includeTools && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        lines.push('**已执行工具**：');
        for (const tc of msg.toolCalls) {
          lines.push(`- ${tc.ok ? '✅' : '❌'} ${tc.label || tc.name}：${tc.summary || ''}`);
        }
        lines.push('');
      }
      lines.push(String(msg.content || '').trim(), '', '---', '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

export async function exportSessionMarkdown(session) {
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

export function useAgentChat({
  config = null,
  chaoxingContext = null,
  initialDraft = '',
  compactModelLabels = false,
  onAgentEffects,
  onStatsChanged,
  onToast,
} = {}) {
  const [sessions, setSessions] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [subjects, setSubjects] = useState([]);
  const [subjectId, setSubjectId] = useState('');
  const [folders, setFolders] = useState([{ id: 0, name: '默认文件夹' }]);
  const [modelOverride, setModelOverride] = useState('');
  const [includeBank, setIncludeBank] = useState(true);
  const [includeMistakes, setIncludeMistakes] = useState(true);
  const [enableTools, setEnableTools] = useState(true);
  const [autoApproveLowRisk, setAutoApproveLowRisk] = useState(readAutoApprovePref);
  const [draft, setDraft] = useState(initialDraft);
  const [attachedImages, setAttachedImages] = useState([]);
  const [pendingUserMsg, setPendingUserMsg] = useState('');
  const [pendingImages, setPendingImages] = useState([]);
  const [liveProgress, setLiveProgress] = useState(null);
  const [sending, setSending] = useState(false);
  const [lastFailedInput, setLastFailedInput] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [savingQuestion, setSavingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(null);
  const [editingMsgIdx, setEditingMsgIdx] = useState(null);
  const [editingMsgText, setEditingMsgText] = useState('');

  const abortControllerRef = useRef(null);

  useEffect(() => () => {
    abortControllerRef.current?.abort();
  }, []);

  const availableModels = useMemo(() => {
    const out = [];
    for (const plat of config?.platforms || []) {
      if (plat.enabled === false) continue;
      if (!plat.apiKey && plat.id !== 'ollama') continue;
      for (const m of plat.models || []) {
        if (m.enabled === false) continue;
        out.push({
          id: m.id,
          label: compactModelLabels
            ? (m.displayName || m.modelId)
            : `${m.displayName || m.modelId} (${plat.displayName || plat.name})`,
        });
      }
    }
    return out;
  }, [config, compactModelLabels]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeId) || null,
    [sessions, activeId]
  );
  const visibleMessages = useMemo(() => activeSession?.messages || [], [activeSession]);
  const slashMatches = useMemo(() => matchSlashCommands(draft), [draft]);

  const toggleAutoApproveLowRisk = useCallback(() => {
    setAutoApproveLowRisk((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(AUTO_APPROVE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }, []);

  const handleStopGeneration = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const handleAttachFiles = useCallback(async (files) => {
    const { added, error } = await prepareAttachedImages(files, attachedImages);
    if (added.length) {
      setAttachedImages((prev) => [...prev, ...added].slice(0, MAX_ATTACHED_IMAGES));
    }
    if (error) {
      onToast?.(error, 'error');
      setErrorMsg(error);
    }
  }, [attachedImages, onToast]);

  const handlePaste = useCallback((e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const imgFiles = [];
    for (const item of Array.from(dt.items || [])) {
      if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (!imgFiles.length) {
      for (const f of Array.from(dt.files || [])) {
        if (String(f.type || '').startsWith('image/')) imgFiles.push(f);
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault();
      void handleAttachFiles(imgFiles);
    }
  }, [handleAttachFiles]);

  const handleApproveAction = useCallback(async (runId, approvalId, approved) => {
    try {
      await aiApi.approveAgentAction(runId, approvalId, approved);
      onToast?.(approved ? '已允许执行该操作' : '已拒绝该操作', 'info');
    } catch (err) {
      setErrorMsg(err.message || '提交确认结果失败');
    }
  }, [onToast]);

  const sendMessage = useCallback(async (textToSend, overrides = {}) => {
    const regenerate = Boolean(overrides.regenerate);
    const truncateFromIndex = overrides.truncateFromIndex;
    const text = regenerate ? String(textToSend || '').trim() : (textToSend ?? draft).trim();
    const imagesToSend = regenerate || truncateFromIndex !== undefined
      ? []
      : (overrides.imagesOverride !== undefined ? overrides.imagesOverride : attachedImages);
    if ((!text && !regenerate && imagesToSend.length === 0) || sending) return;

    const useSessionId = overrides.sessionId !== undefined ? overrides.sessionId : (activeId || '');
    const useBank = overrides.includeBank !== undefined ? overrides.includeBank : includeBank;
    const useMistakes = overrides.includeMistakes !== undefined ? overrides.includeMistakes : includeMistakes;
    const useSubject = overrides.subjectId !== undefined ? overrides.subjectId : subjectId;
    const useTools = overrides.enableTools !== undefined ? overrides.enableTools : enableTools;

    const chaoxingPayload = buildChaoxingAgentPayload(chaoxingContext);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSending(true);
    setErrorMsg('');
    setLastFailedInput(null);
    setLiveProgress(null);
    setEditingMsgIdx(null);
    if (!regenerate) {
      setPendingUserMsg(text || '请结合图片内容进行解析与解答。');
      setPendingImages(imagesToSend);
      if (textToSend === undefined) {
        setDraft('');
        setAttachedImages([]);
      }
    }
    try {
      const res = await aiApi.chatWithAgent(
        {
          sessionId: useSessionId,
          message: text,
          ...(imagesToSend.length > 0 ? { images: imagesToSend.map((img) => img.dataUrl) } : {}),
          includeBank: useBank,
          includeMistakes: useMistakes,
          subjectId: useSubject ? Number(useSubject) : null,
          enableTools: useTools,
          autoApproveLowRisk,
          ...(modelOverride ? { modelId: modelOverride } : {}),
          ...(regenerate ? { regenerate: true } : {}),
          ...(truncateFromIndex !== undefined ? { truncateFromIndex } : {}),
          ...(chaoxingPayload ? { chaoxing: chaoxingPayload } : {}),
        },
        {
          signal: controller.signal,
          onProgress: (snap) => setLiveProgress(snap),
        }
      );
      const updated = res.session;
      setSessions((prev) => {
        const exists = prev.some((s) => s.id === updated.id);
        return exists ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated, ...prev];
      });
      setActiveId(updated.id);
      setPendingUserMsg('');
      setPendingImages([]);
      setLiveProgress(null);
      if (Array.isArray(res.uiEffects) && res.uiEffects.length > 0) {
        onAgentEffects?.(res.uiEffects);
      }
      onStatsChanged?.();
    } catch (err) {
      setPendingUserMsg('');
      setPendingImages([]);
      setLiveProgress(null);
      if (err?.cancelled || err?.name === 'AbortError' || err?.name === 'CanceledError') {
        if (!regenerate && textToSend === undefined) {
          setDraft(text);
          if (imagesToSend.length > 0) setAttachedImages(imagesToSend);
        }
        onToast?.('已停止本次生成', 'info');
      } else {
        setErrorMsg(err.message || 'AI 助教响应失败');
        setLastFailedInput({ text, overrides: { ...overrides, imagesOverride: imagesToSend } });
        if (!regenerate && textToSend === undefined) {
          setDraft(text);
          if (imagesToSend.length > 0) setAttachedImages(imagesToSend);
        }
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setSending(false);
    }
  }, [
    draft,
    attachedImages,
    sending,
    activeId,
    includeBank,
    includeMistakes,
    subjectId,
    enableTools,
    autoApproveLowRisk,
    modelOverride,
    chaoxingContext,
    onAgentEffects,
    onStatsChanged,
    onToast,
  ]);

  const handleOpenSaveToBank = useCallback((userQ, assistantA) => {
    setQuestionDraft(parseQAToQuestionForm(userQ, assistantA, 0));
    aiApi.listFolders?.()
      .then((res) => {
        if (Array.isArray(res?.items) && res.items.length > 0) {
          setFolders(res.items);
        }
      })
      .catch(() => {});
  }, []);

  const handleConfirmSaveQuestion = useCallback(async (payload) => {
    if (!payload) return;
    setSavingQuestion(true);
    try {
      await aiApi.saveQuestion(payload);
      setQuestionDraft(null);
      onStatsChanged?.();
      onToast?.('已将题目结构化保存到本地题库', 'success');
    } catch (err) {
      setErrorMsg(err.message || '保存题目失败');
    } finally {
      setSavingQuestion(false);
    }
  }, [onStatsChanged, onToast]);

  const handleDeleteMessage = useCallback(async (index) => {
    if (!activeId || sending) return;
    try {
      const updated = await aiApi.deleteAgentMessage(activeId, index);
      setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
      onToast?.('已删除该条问答记录', 'info');
    } catch (err) {
      setErrorMsg(err.message || '删除消息失败');
    }
  }, [activeId, sending, onToast]);

  const handleStartEditMessage = useCallback((index, content) => {
    setEditingMsgIdx(index);
    setEditingMsgText(String(content || ''));
  }, []);

  const handleCancelEditMessage = useCallback(() => {
    setEditingMsgIdx(null);
    setEditingMsgText('');
  }, []);

  const handleSubmitEditMessage = useCallback(() => {
    if (editingMsgIdx === null || !editingMsgText.trim()) return;
    void sendMessage(editingMsgText.trim(), { truncateFromIndex: editingMsgIdx });
  }, [editingMsgIdx, editingMsgText, sendMessage]);

  const handleReviewNodeFromCard = useCallback(async (nodeId, quality, nodeName) => {
    try {
      await aiApi.reviewGraphNode(nodeId, quality);
      onStatsChanged?.();
      const labelMap = { good: '熟练', fair: '模糊', poor: '遗忘' };
      onToast?.(`已为「${nodeName || `节点 #${nodeId}`}」打卡：${labelMap[quality] || quality}`, 'success');
    } catch (err) {
      setErrorMsg(err.message || '记录知识点复习失败');
      throw err;
    }
  }, [onStatsChanged, onToast]);

  const handleSelectSlashCommand = useCallback((item, { autoSend = false } = {}) => {
    if (!item) return;
    if (autoSend) {
      setDraft('');
      void sendMessage(item.prompt);
    } else {
      setDraft(item.prompt);
    }
  }, [sendMessage]);

  return {
    sessions,
    setSessions,
    activeId,
    setActiveId,
    activeSession,
    visibleMessages,
    subjects,
    setSubjects,
    subjectId,
    setSubjectId,
    folders,
    modelOverride,
    setModelOverride,
    availableModels,
    includeBank,
    setIncludeBank,
    includeMistakes,
    setIncludeMistakes,
    enableTools,
    setEnableTools,
    autoApproveLowRisk,
    toggleAutoApproveLowRisk,
    draft,
    setDraft,
    slashMatches,
    attachedImages,
    setAttachedImages,
    pendingUserMsg,
    pendingImages,
    liveProgress,
    sending,
    lastFailedInput,
    setLastFailedInput,
    errorMsg,
    setErrorMsg,
    questionDraft,
    setQuestionDraft,
    savingQuestion,
    editingMsgIdx,
    editingMsgText,
    setEditingMsgText,
    sendMessage,
    handleStopGeneration,
    handleAttachFiles,
    handlePaste,
    handleApproveAction,
    handleOpenSaveToBank,
    handleConfirmSaveQuestion,
    handleDeleteMessage,
    handleStartEditMessage,
    handleCancelEditMessage,
    handleSubmitEditMessage,
    handleReviewNodeFromCard,
    handleSelectSlashCommand,
  };
}
