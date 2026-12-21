import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import Button from '../ui/Button';
import Select from '../ui/Select';
import { aiApi } from '../../api/aiApi';
import {
  MarkdownContent,
  CopyButton,
  AgentToolCallsBlock,
  AgentLiveProgressCard,
  SlashCommandMenu,
  ToastViewport,
} from './aiShared';
import { MAX_ATTACHED_IMAGES } from './imageUtils';
import QuestionEditorModal from './question-bank/QuestionEditorModal';
import { useAgentChat } from './useAgentChat';
import {
  X, Send, Sparkles, Database, AlertTriangle, BrainCircuit,
  BookmarkPlus, Maximize2, MessageSquarePlus, CornerDownLeft, Bot,
  RotateCcw, Square, ImagePlus, ShieldCheck, Pencil, Trash2,
} from 'lucide-react';

function buildDrawerQuickActions(chaoxingContext) {
  const loggedIn = Boolean(chaoxingContext?.userInfo?.username);
  const taskRunning = Boolean(
    chaoxingContext?.activeTaskId
    && !['completed', 'partial', 'error', 'cancelled', 'missing'].includes(chaoxingContext?.taskStatus)
  );
  if (loggedIn && taskRunning) {
    return [
      { label: '查看当前刷课进度', prompt: '查看当前学习通刷课任务的执行进度、正在播放的视频任务和最新日志' },
      { label: '查看我的学习通课程', prompt: '帮我获取当前学习通账号的所有课程列表' },
      { label: '查看待复习知识点', prompt: '获取我的学习总览，列出到期或记忆留存较低的知识点' },
    ];
  }
  return [
    { label: '查看我的学习通课程', prompt: '帮我获取当前学习通账号的所有课程列表' },
    { label: '查看当前刷课进度', prompt: '查看当前学习通刷课任务的执行进度和最新日志' },
    { label: '检查刷课与题库设置', prompt: '读取我当前的学习通刷课默认参数和 AI 题库协同设置' },
  ];
}

export default function QuickTutorDrawer({
  open,
  request,
  config = null,
  chaoxingContext = null,
  onAgentEffects,
  onViewProgress,
  onNavigate,
  onClose,
  onOpenFullAgent,
  onStatsChanged,
  onToast,
}) {
  const [contextMeta, setContextMeta] = useState(null);
  const [localToasts, setLocalToasts] = useState([]);

  const notifyToast = useCallback((message, type = 'info') => {
    if (onToast) {
      onToast(message, type);
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setLocalToasts((prev) => [...prev.slice(-2), { id, message, type }]);
    setTimeout(() => {
      setLocalToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, [onToast]);

  const chat = useAgentChat({
    config,
    chaoxingContext,
    compactModelLabels: true,
    onAgentEffects,
    onStatsChanged,
    onToast: notifyToast,
  });

  const {
    sessions,
    setSessions,
    activeId,
    setActiveId,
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
  } = chat;

  const endRef = useRef(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const [prevReqTs, setPrevReqTs] = useState(null);
  const handledAutoSendRef = useRef(null);

  const quickActions = useMemo(() => buildDrawerQuickActions(chaoxingContext), [chaoxingContext]);

  // Sync incoming request metadata cleanly during render (no cascading effect setState)
  if (open && request?._ts && request._ts !== prevReqTs) {
    setPrevReqTs(request._ts);
    if (request.subjectId !== undefined) {
      setSubjectId(request.subjectId != null ? String(request.subjectId) : '');
    }
    if (request.includeBank !== undefined) setIncludeBank(Boolean(request.includeBank));
    if (request.includeMistakes !== undefined) setIncludeMistakes(Boolean(request.includeMistakes));
    setContextMeta(
      request.contextTitle || request.contextBadge
        ? { title: request.contextTitle || '', badge: request.contextBadge || '上下文已挂载' }
        : null
    );
    if (request.prompt && !request.autoSend) {
      setDraft(request.prompt);
    }
  }

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    Promise.all([aiApi.listAgentSessions(), aiApi.listSubjects()])
      .then(([sessRes, subjRes]) => {
        if (cancelled) return;
        const fetched = sessRes.items || [];
        setSubjects(subjRes.items || []);
        setSessions((prev) => {
          if (!prev.length) return fetched;
          const map = new Map(fetched.map((s) => [s.id, s]));
          for (const s of prev) {
            const existing = map.get(s.id);
            if (!existing || (s.messages?.length || 0) >= (existing.messages?.length || 0)) {
              map.set(s.id, s);
            }
          }
          return [...map.values()];
        });
        setActiveId((prev) => prev || fetched[0]?.id || null);
      })
      .catch((err) => {
        if (!cancelled) setErrorMsg(err.message || '加载助教会话失败');
      });

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !questionDraft) onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelled = true;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, questionDraft, setSessions, setSubjects, setActiveId, setErrorMsg]);

  // Trigger auto-send or focus composer when drawer opens with a request
  useEffect(() => {
    if (!open || !request?._ts || handledAutoSendRef.current === request._ts) return undefined;
    handledAutoSendRef.current = request._ts;

    if (request.prompt && request.autoSend) {
      const nextSubject = request.subjectId != null ? String(request.subjectId) : '';
      const t = setTimeout(() => {
        void sendMessage(request.prompt, {
          includeBank: request.includeBank !== undefined ? Boolean(request.includeBank) : includeBank,
          includeMistakes: request.includeMistakes !== undefined ? Boolean(request.includeMistakes) : includeMistakes,
          subjectId: request.subjectId !== undefined ? nextSubject : subjectId,
        });
      }, 0);
      return () => clearTimeout(t);
    }
    const t = setTimeout(() => textareaRef.current?.focus(), 80);
    return () => clearTimeout(t);
  }, [open, request, sendMessage, includeBank, includeMistakes, subjectId]);

  useEffect(() => {
    if (open) {
      endRef.current?.scrollIntoView?.({ behavior: 'smooth' });
    }
  }, [open, visibleMessages.length, pendingUserMsg, liveProgress?.toolCalls?.length, liveProgress?.streamContent]);

  const handleNewSession = async () => {
    try {
      const created = await aiApi.createAgentSession('快捷辅导');
      setSessions((prev) => [created, ...prev]);
      setActiveId(created.id);
      setContextMeta(null);
      setErrorMsg('');
      setLastFailedInput(null);
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-scrim/50 backdrop-blur-[2px] animate-fade-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !questionDraft) onClose?.();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="快捷 AI 助教"
    >
      <div className="flex h-full w-full max-w-lg flex-col border-l border-line bg-surface shadow-lift">
        {/* 顶栏 */}
        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <p className="truncate text-sm font-semibold text-ink">快捷 AI 助教</p>
                {enableTools && (
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      chaoxingContext?.userInfo?.username
                        ? 'bg-success/10 text-success-ink'
                        : 'bg-soft text-faint'
                    }`}
                    title={
                      chaoxingContext?.userInfo?.username
                        ? `已绑定学习通账号 ${chaoxingContext.userInfo.display_name || chaoxingContext.userInfo.username}，可直接指令操控刷课与课程`
                        : '未登录学习通时仅支持本地题库与答疑工具；登录后可直接操控学习通课程与刷课'
                    }
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${chaoxingContext?.userInfo?.username ? 'bg-success' : 'bg-faint/40'}`} />
                    {chaoxingContext?.userInfo?.username ? 'Agent 已连学习通' : 'Agent 未登录'}
                  </span>
                )}
              </div>
              <p className="truncate text-[11px] text-faint">答疑辅导 · 直接操控学习通课程、刷课、题库与图谱</p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={handleNewSession}
              title="新建快捷对话"
              className="rounded-lg p-1.5 text-faint transition hover:bg-soft hover:text-ink"
            >
              <MessageSquarePlus className="h-4 w-4" />
            </button>
            {onOpenFullAgent && (
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  onOpenFullAgent(activeId);
                }}
                title="在完整助教页打开"
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-body transition hover:bg-soft hover:text-brand"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                <span>完整页</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭快捷助教"
              className="rounded-lg p-1.5 text-faint transition hover:bg-soft hover:text-ink"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 会话切换 + 上下文开关 */}
        <div className="space-y-2 border-b border-line bg-canvas/60 px-4 py-2.5 text-xs">
          {sessions.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[11px] text-faint">对话</span>
              <Select
                value={activeId || ''}
                onChange={(e) => setActiveId(e.target.value)}
                className="h-7 flex-1 text-xs"
              >
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} ({s.messages?.length || 0}条)
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setEnableTools((v) => !v)}
              title="开启后 AI 可直接查询课程/章节进度、启动或停止学习通刷课任务、修改协同设置及检索保存题库"
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                enableTools
                  ? 'border-accent/30 bg-accent-soft text-accent-ink'
                  : 'border-line bg-surface text-faint hover:text-ink'
              }`}
            >
              <Bot className="h-3 w-3" />
              Agent 操控
            </button>
            <button
              type="button"
              onClick={() => setIncludeBank((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                includeBank
                  ? 'border-brand/30 bg-brand-soft text-brand'
                  : 'border-line bg-surface text-faint hover:text-ink'
              }`}
            >
              <Database className="h-3 w-3" />
              查题库
            </button>
            <button
              type="button"
              onClick={() => setIncludeMistakes((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                includeMistakes
                  ? 'border-warning/30 bg-warning-soft text-warning-ink'
                  : 'border-line bg-surface text-faint hover:text-ink'
              }`}
            >
              <AlertTriangle className="h-3 w-3" />
              附错题
            </button>
            {enableTools && (
              <button
                type="button"
                onClick={toggleAutoApproveLowRisk}
                title="默认开启操作二次确认；自动关机/停止任务/独立作业始终需要人工确认"
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  autoApproveLowRisk
                    ? 'border-line bg-surface text-faint hover:text-ink'
                    : 'border-success/30 bg-success-soft text-success-ink'
                }`}
              >
                <ShieldCheck className="h-3 w-3" />
                {autoApproveLowRisk ? '低危免确认' : '高危确认'}
              </button>
            )}
            {availableModels.length > 0 && (
              <Select
                aria-label="快捷切换模型"
                value={modelOverride}
                onChange={(e) => setModelOverride(e.target.value)}
                className="h-6 w-28 text-[11px]"
              >
                <option value="">默认模型</option>
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </Select>
            )}
            {subjects.length > 0 && (
              <div className="flex items-center gap-1">
                <BrainCircuit className="h-3 w-3 text-success-ink" />
                <Select
                  value={subjectId}
                  onChange={(e) => setSubjectId(e.target.value)}
                  className="h-6 w-28 text-[11px]"
                >
                  <option value="">不挂图谱</option>
                  {subjects.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
              </div>
            )}
          </div>

          {contextMeta && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-brand/20 bg-brand-soft/50 px-2.5 py-1.5 text-[11px]">
              <div className="min-w-0 flex-1 truncate text-brand">
                <span className="font-semibold">{contextMeta.badge}</span>
                {contextMeta.title && <span className="ml-1.5 text-body">{contextMeta.title}</span>}
              </div>
              <button
                type="button"
                onClick={() => setContextMeta(null)}
                className="shrink-0 text-faint hover:text-ink"
                aria-label="清除上下文提示"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {errorMsg && (
          <div role="alert" className="mx-4 mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-danger/25 bg-danger/5 px-3 py-2 text-xs text-danger">
            <span className="truncate">{errorMsg}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              {lastFailedInput && !sending && (
                <button
                  type="button"
                  onClick={() => void sendMessage(lastFailedInput.text, lastFailedInput.overrides)}
                  className="inline-flex items-center gap-1 rounded bg-danger/10 px-1.5 py-0.5 text-[11px] font-medium hover:bg-danger hover:text-white"
                >
                  <RotateCcw className="h-3 w-3" />
                  重试
                </button>
              )}
              <button type="button" onClick={() => setErrorMsg('')} className="shrink-0 underline">关闭</button>
            </div>
          </div>
        )}

        {/* 消息流 */}
        <div className="flex-1 space-y-3.5 overflow-y-auto px-4 py-4">
          {visibleMessages.length === 0 && !pendingUserMsg ? (
            <div className="flex h-full flex-col items-center justify-center space-y-3 py-8 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-brand-soft text-brand">
                <Sparkles className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-semibold text-ink">随时提问，或直接指令操控学习通</p>
                <p className="max-w-xs text-xs leading-relaxed text-faint">
                  支持讲题答疑，也可直接让 Agent 查课程章节、启动/停止/恢复刷课、修正错题或查看到期复习计划。
                </p>
              </div>
              {enableTools && (
                <div className="flex w-full max-w-xs flex-col gap-1.5 pt-1">
                  {quickActions.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => void sendMessage(item.prompt)}
                      className="rounded-xl border border-line bg-canvas/70 px-3 py-2 text-left text-xs font-medium text-body transition hover:border-brand/40 hover:bg-brand-soft/40 hover:text-brand"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {visibleMessages.map((msg, idx) => {
                const isUser = msg.role === 'user';
                const isLastAssistant = !isUser && idx === visibleMessages.length - 1;
                const prevUser = !isUser && idx > 0 && visibleMessages[idx - 1]?.role === 'user'
                  ? visibleMessages[idx - 1].content
                  : '';
                const isEditingThis = isUser && editingMsgIdx === idx;
                return (
                  <div key={idx} className={`group/msg flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                    <div
                      className={`max-w-[90%] rounded-2xl px-3.5 py-2.5 ${
                        isUser
                          ? 'bg-brand text-[13px] leading-relaxed text-white shadow-xs'
                          : 'border border-line bg-canvas/80 text-ink'
                      }`}
                    >
                      {!isUser && msg.toolCalls?.length > 0 && (
                        <AgentToolCallsBlock
                          toolCalls={msg.toolCalls}
                          onViewProgress={onViewProgress}
                          onNavigate={onNavigate}
                          onReviewNode={handleReviewNodeFromCard}
                        />
                      )}
                      {!isUser && msg.reasoning && (
                        <details className="mb-2 rounded-lg bg-surface px-2.5 py-1.5 text-xs text-faint ring-1 ring-inset ring-line/70">
                          <summary className="cursor-pointer font-medium text-body">查看深度思考过程</summary>
                          <p className="mt-1 whitespace-pre-wrap leading-relaxed">{msg.reasoning}</p>
                        </details>
                      )}
                      {isUser ? (
                        isEditingThis ? (
                          <div className="w-64 space-y-2">
                            <textarea
                              rows={3}
                              value={editingMsgText}
                              onChange={(e) => setEditingMsgText(e.target.value)}
                              className="w-full rounded-lg border border-white/30 bg-white/15 px-2 py-1 text-xs text-white focus:outline-none"
                            />
                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={handleCancelEditMessage}
                                className="rounded bg-white/15 px-2 py-0.5 text-[10px] text-white"
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={!editingMsgText.trim() || sending}
                                onClick={handleSubmitEditMessage}
                                className="rounded bg-white px-2 py-0.5 text-[10px] font-semibold text-brand disabled:opacity-50"
                              >
                                保存并重发
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {msg.imageCount > 0 && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-medium">
                                <ImagePlus className="h-3 w-3" />
                                附带 {msg.imageCount} 张截图
                              </span>
                            )}
                            <p className="whitespace-pre-wrap">{msg.content}</p>
                            {!sending && (
                              <div className="flex justify-end gap-1 pt-0.5 opacity-80 transition group-hover/msg:opacity-100">
                                <button
                                  type="button"
                                  onClick={() => handleStartEditMessage(idx, msg.content)}
                                  className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-white/85 hover:bg-white/15"
                                >
                                  <Pencil className="h-2.5 w-2.5" />
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteMessage(idx)}
                                  className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-white/85 hover:bg-white/15"
                                >
                                  <Trash2 className="h-2.5 w-2.5" />
                                  删除
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      ) : (
                        <MarkdownContent content={msg.content} />
                      )}
                      {!isUser && (
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-line/70 pt-1.5 text-[11px] text-faint">
                          <span
                            className="tnum"
                            title={
                              msg.usage?.totalTokens > 0
                                ? `输入 ${msg.usage.promptTokens || 0} / 输出 ${msg.usage.completionTokens || 0} / 合计 ${msg.usage.totalTokens} tokens`
                                : undefined
                            }
                          >
                            {msg.modelName || 'AI 助教'}
                            {msg.durationMs ? ` · ${msg.durationMs}ms` : ''}
                            {msg.usage?.totalTokens > 0 ? ` · ${Number(msg.usage.totalTokens).toLocaleString()} tokens` : ''}
                          </span>
                          <div className="flex items-center gap-1">
                            <CopyButton text={msg.content} label="复制" />
                            {isLastAssistant && !sending && (
                              <button
                                type="button"
                                onClick={() => void sendMessage(prevUser, { regenerate: true })}
                                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-faint hover:bg-soft hover:text-ink"
                                title="重新生成回复"
                              >
                                <RotateCcw className="h-3 w-3" />
                                重生成
                              </button>
                            )}
                            {prevUser && (
                              <button
                                type="button"
                                onClick={() => handleOpenSaveToBank(prevUser, msg.content)}
                                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-brand hover:bg-brand-soft"
                              >
                                <BookmarkPlus className="h-3 w-3" />
                                存题库
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {pendingUserMsg && (
                <div className="flex justify-end animate-fade-in">
                  <div className="max-w-[90%] space-y-1.5 rounded-2xl bg-brand px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-xs">
                    {pendingImages.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {pendingImages.map((img) => (
                          <img
                            key={img.id}
                            src={img.dataUrl}
                            alt={img.name}
                            className="h-12 w-12 rounded-md border border-white/25 object-cover"
                          />
                        ))}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap">{pendingUserMsg}</p>
                  </div>
                </div>
              )}
              {sending && (
                <div className="flex justify-start">
                  <AgentLiveProgressCard
                    progress={liveProgress}
                    enableTools={enableTools}
                    onCancel={handleStopGeneration}
                    onApprove={handleApproveAction}
                  />
                </div>
              )}
            </>
          )}
          <div ref={endRef} />
        </div>

        {/* 输入框 */}
        <form
          onSubmit={(e) => { e.preventDefault(); void sendMessage(); }}
          className="border-t border-line bg-surface p-3"
        >
          {!sending && (
            <SlashCommandMenu
              items={slashMatches}
              onSelect={(item) => handleSelectSlashCommand(item, { autoSend: true })}
            />
          )}
          {attachedImages.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {attachedImages.map((img) => (
                <div key={img.id} className="relative h-12 w-12 overflow-hidden rounded-lg border border-line bg-canvas">
                  <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                  <button
                    type="button"
                    onClick={() => setAttachedImages((prev) => prev.filter((item) => item.id !== img.id))}
                    aria-label={`移除图片 ${img.name}`}
                    className="absolute right-0.5 top-0.5 rounded-full bg-scrim/75 p-0.5 text-white hover:bg-danger"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              ))}
              <span className="text-[10px] text-faint tnum">
                {attachedImages.length}/{MAX_ATTACHED_IMAGES} 张
              </span>
            </div>
          )}
          <div className="flex items-end gap-2 rounded-xl border border-line bg-canvas/60 p-2 focus-within:border-brand focus-within:bg-surface focus-within:ring-4 focus-within:ring-brand/15">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void handleAttachFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />
            <button
              type="button"
              disabled={sending || attachedImages.length >= MAX_ATTACHED_IMAGES}
              onClick={() => fileInputRef.current?.click()}
              title={`上传题目截图（最多 ${MAX_ATTACHED_IMAGES} 张，支持 Ctrl+V 粘贴）`}
              aria-label="上传题目截图"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-faint transition hover:bg-soft hover:text-brand disabled:opacity-40"
            >
              <ImagePlus className="h-4 w-4" />
            </button>
            <textarea
              ref={textareaRef}
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                  e.preventDefault();
                  if (slashMatches.length === 1 && draft.trim().toLowerCase() === slashMatches[0].cmd) {
                    handleSelectSlashCommand(slashMatches[0], { autoSend: true });
                    return;
                  }
                  void sendMessage();
                }
              }}
              placeholder={enableTools ? '发问、键入 / 快捷指令、粘贴截图（Ctrl+V）或下达学习通指令...' : '继续追问或粘贴题目截图（Enter 发送，Shift+Enter 换行）...'}
              disabled={sending}
              className="max-h-32 min-h-[44px] flex-1 resize-none bg-transparent px-1.5 py-1 text-xs leading-relaxed text-ink placeholder:text-faint focus:outline-none"
            />
            {sending ? (
              <Button type="button" variant="destructive" size="sm" onClick={handleStopGeneration} className="shrink-0" title="停止生成">
                <Square className="h-3 w-3 fill-current" />
              </Button>
            ) : (
              <Button type="submit" size="sm" disabled={!draft.trim() && attachedImages.length === 0} className="shrink-0">
                <Send className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
          <p className="mt-1 flex items-center gap-1 px-1 text-[10px] text-faint">
            <CornerDownLeft className="h-3 w-3" />
            Enter 发送 · / 快捷指令 · Ctrl+V 粘贴截图 · Esc 关闭抽屉
          </p>
        </form>
      </div>

      <QuestionEditorModal
        editing={questionDraft}
        folders={folders}
        saving={savingQuestion}
        onChange={setQuestionDraft}
        onClose={() => setQuestionDraft(null)}
        onSave={handleConfirmSaveQuestion}
      />

      {!onToast && (
        <ToastViewport
          toasts={localToasts}
          onDismiss={(id) => setLocalToasts((prev) => prev.filter((item) => item.id !== id))}
        />
      )}
    </div>
  );
}
