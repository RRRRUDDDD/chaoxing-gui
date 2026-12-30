import { memo, useCallback, useEffect, useRef, type UIEvent } from 'react';
import {
  BookmarkPlus,
  ChevronDown,
  ImagePlus,
  MessageSquare,
  Pencil,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { Button, CopyButton, MarkdownContent } from '../../components/ui';
import { cn } from '../../lib/utils';
import { AgentLiveProgressCard, AgentToolTimeline } from './AgentToolTimeline';
import type {
  AgentChatMessage,
  AgentChatSession,
  AgentLiveProgress,
  AttachedImage,
  ChatNavigateFn,
  QuickPrompt,
  ReviewQuality,
  SwitchTabFn,
} from './types';

const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 48;

interface UserMessageItemProps {
  msg: AgentChatMessage;
  idx: number;
  compact: boolean;
  isEditingThis: boolean;
  editingMsgText: string;
  sending: boolean;
  onEditingMsgTextChange?: (value: string) => void;
  onStartEditMessage?: (index: number, content: string) => void;
  onCancelEditMessage?: () => void;
  onSubmitEditMessage?: () => void;
  onDeleteMessage?: (index: number) => Promise<void> | void;
}

const UserMessageItem = memo(function UserMessageItem({
  msg,
  idx,
  compact,
  isEditingThis,
  editingMsgText,
  sending,
  onEditingMsgTextChange,
  onStartEditMessage,
  onCancelEditMessage,
  onSubmitEditMessage,
  onDeleteMessage,
}: UserMessageItemProps) {
  return (
    <div className="flex flex-col items-end gap-1">
      <div
        className={cn(
          'rounded-[20px] bg-primary-container px-4 py-3 text-on-primary-container',
          isEditingThis
            ? 'w-full max-w-[95%] sm:max-w-[82%]'
            : (compact ? 'max-w-[90%] text-[13.5px]' : 'max-w-[82%] text-[14.5px]'),
        )}
      >
        {isEditingThis ? (
          <div className="w-full min-w-0 space-y-2.5">
            <label htmlFor={`edit-msg-${idx}`} className="sr-only">
              编辑提问内容
            </label>
            <textarea
              id={`edit-msg-${idx}`}
              rows={3}
              value={editingMsgText}
              onChange={(e) => onEditingMsgTextChange?.(e.target.value)}
              className="w-full rounded-[12px] border border-outline-variant bg-app-canvas px-3 py-2 text-base text-on-surface focus:border-primary focus:outline-none [@media(pointer:fine)]:text-sm"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="text" size="sm" onClick={onCancelEditMessage}>
                取消
              </Button>
              <Button
                type="button"
                variant="filled"
                size="sm"
                disabled={!editingMsgText.trim() || sending}
                onClick={onSubmitEditMessage}
              >
                保存并重发
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-1.5">
            {(msg.imageCount ?? 0) > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-app-canvas/60 px-2.5 py-0.5 text-[11px] font-medium text-on-primary-container tnum">
                <ImagePlus className="h-3 w-3" aria-hidden="true" />
                <span>附带 {msg.imageCount} 张图片</span>
              </span>
            )}
            <p className="select-text whitespace-pre-wrap break-words leading-relaxed [overflow-wrap:anywhere]">{msg.content}</p>
          </div>
        )}
      </div>

      {!isEditingThis && !sending && (
        <div className="flex items-center gap-1 pr-1">
          <button
            type="button"
            onClick={() => onStartEditMessage?.(idx, msg.content)}
            className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-on-surface-variant hover:text-on-surface"
          >
            <Pencil className="h-3 w-3" aria-hidden="true" />
            <span>编辑重发</span>
          </button>
          <button
            type="button"
            onClick={() => void onDeleteMessage?.(idx)}
            className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs text-on-surface-variant hover:text-error"
          >
            <Trash2 className="h-3 w-3" aria-hidden="true" />
            <span>删除</span>
          </button>
        </div>
      )}
    </div>
  );
});

interface AssistantMessageItemProps {
  msg: AgentChatMessage;
  compact: boolean;
  isLastAssistant: boolean;
  prevUser: string;
  sending: boolean;
  onNavigate?: ChatNavigateFn;
  onSwitchTab?: SwitchTabFn;
  onReviewNode?: (nodeId: number | string, quality: ReviewQuality, nodeName?: string) => Promise<void> | void;
  onRegenerate?: (prevUser: string) => void;
  onOpenSaveToBank?: (userQ: string, assistantA: string) => void;
}

const AssistantMessageItem = memo(function AssistantMessageItem({
  msg,
  compact,
  isLastAssistant,
  prevUser,
  sending,
  onNavigate,
  onSwitchTab,
  onReviewNode,
  onRegenerate,
  onOpenSaveToBank,
}: AssistantMessageItemProps) {
  const totalTokens = msg.usage?.totalTokens ?? 0;

  return (
    <article className="w-full space-y-2.5 py-1 text-on-surface">
      {(msg.toolCalls?.length ?? 0) > 0 && (
        <AgentToolTimeline
          toolCalls={msg.toolCalls}
          onNavigate={onNavigate}
          onSwitchTab={onSwitchTab}
          onReviewNode={onReviewNode}
        />
      )}

      {msg.reasoning && (
        <details className="group rounded-[14px] bg-app-card-tonal px-3.5 py-2.5 text-xs text-on-surface-variant">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-on-surface">
            <span>查看深度思考过程</span>
            <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
          </summary>
          <p className="select-text mt-2 whitespace-pre-wrap leading-relaxed">{msg.reasoning}</p>
        </details>
      )}

      <div className="select-text">
        <MarkdownContent content={msg.content} compact={compact} />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-on-surface-variant">
        <span
          className="tnum"
          title={
            totalTokens > 0
              ? `输入 ${msg.usage?.promptTokens || 0} / 输出 ${msg.usage?.completionTokens || 0} / 合计 ${totalTokens} tokens`
              : undefined
          }
        >
          {msg.modelName || 'AI 助手'}
          {msg.durationMs ? ` · ${(msg.durationMs / 1000).toFixed(1)}s` : ''}
          {totalTokens > 0 ? ` · ${Number(totalTokens).toLocaleString()} tokens` : ''}
        </span>

        <div className="flex flex-wrap items-center gap-1">
          <CopyButton text={msg.content} label="复制" size="xs" />
          {isLastAssistant && !sending && (
            <button
              type="button"
              onClick={() => onRegenerate?.(prevUser)}
              className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-on-surface-variant hover:text-on-surface"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              <span>重新生成</span>
            </button>
          )}
          {prevUser && (
            <button
              type="button"
              onClick={() => onOpenSaveToBank?.(prevUser, msg.content)}
              className="md-state-layer inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-primary"
            >
              <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>存入题库</span>
            </button>
          )}
        </div>
      </div>
    </article>
  );
});

export interface ChatMessageListProps {
  activeSession?: AgentChatSession | null;
  messages?: AgentChatMessage[];
  pendingUserMsg?: string;
  pendingImages?: AttachedImage[];
  sending?: boolean;
  liveProgress?: AgentLiveProgress | null;
  enableTools?: boolean;
  autoApproveLowRisk?: boolean;
  onToggleAutoApprove?: () => void;
  editingMsgIdx?: number | null;
  editingMsgText?: string;
  onEditingMsgTextChange?: (value: string) => void;
  onStartEditMessage?: (index: number, content: string) => void;
  onCancelEditMessage?: () => void;
  onSubmitEditMessage?: () => void;
  onDeleteMessage?: (index: number) => Promise<void> | void;
  onRegenerate?: (prevUser: string) => void;
  onOpenSaveToBank?: (userQ: string, assistantA: string) => void;
  onStopGeneration?: () => void;
  onApproveAction?: (runId: string, approvalId: string, approved: boolean) => Promise<void> | void;
  onReviewNode?: (nodeId: number | string, quality: ReviewQuality, nodeName?: string) => Promise<void> | void;
  onNavigate?: ChatNavigateFn;
  onSwitchTab?: SwitchTabFn;
  quickPrompts?: QuickPrompt[];
  onSelectQuickPrompt?: (prompt: string) => void;
  compact?: boolean;
}

/**
 * NotebookLM frameless document-grade message reading stream:
 * - Centered max-w-[780px] reading column
 * - User messages right-aligned in soft `primary-container`
 * - AI responses laid directly on `--app-canvas-main` with `select-text`, `<CopyButton>`,
 *   collapsible thinking stream, tool timeline, regenerate / save-to-bank / edit / delete
 * - Always-visible actions for touch/mobile accessibility (never hover-only)
 */
export const ChatMessageList = memo(function ChatMessageList({
  activeSession = null,
  messages = [],
  pendingUserMsg = '',
  pendingImages = [],
  sending = false,
  liveProgress = null,
  enableTools = true,
  autoApproveLowRisk = false,
  onToggleAutoApprove,
  editingMsgIdx = null,
  editingMsgText = '',
  onEditingMsgTextChange,
  onStartEditMessage,
  onCancelEditMessage,
  onSubmitEditMessage,
  onDeleteMessage,
  onRegenerate,
  onOpenSaveToBank,
  onStopGeneration,
  onApproveAction,
  onReviewNode,
  onNavigate,
  onSwitchTab,
  quickPrompts = [],
  onSelectQuickPrompt,
  compact = false,
}: ChatMessageListProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceFromBottom < AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
  }, []);

  useEffect(() => {
    // Switching sessions resets auto-follow to bottom.
    isNearBottomRef.current = true;
  }, [activeSession?.id]);

  useEffect(() => {
    if (pendingUserMsg) {
      isNearBottomRef.current = true;
    }
  }, [pendingUserMsg]);

  useEffect(() => {
    if (!isNearBottomRef.current) return;
    endRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages.length, pendingUserMsg, liveProgress?.toolCalls?.length, liveProgress?.streamContent]);

  const isEmpty = messages.length === 0 && !pendingUserMsg;

  return (
    <div
      ref={scrollContainerRef}
      onScroll={handleScroll}
      data-testid="chat-message-scroll"
      className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain', compact ? 'px-4 py-4' : 'px-4 py-5 sm:px-6')}
    >
      <div className={cn('mx-auto flex min-h-full w-full flex-col', compact ? 'max-w-full space-y-5' : 'max-w-[780px] space-y-6')}>
        {activeSession?.summary && (
          <details className="group rounded-[14px] bg-app-card-tonal px-4 py-2.5 text-xs text-on-surface-variant">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-on-surface">
              <span>早期对话学习背景摘要</span>
              <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
            </summary>
            <p className="select-text mt-2 leading-relaxed">{activeSession.summary}</p>
          </details>
        )}

        {isEmpty ? (
          <div className="my-auto flex flex-col items-center justify-center space-y-5 py-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-[16px] bg-primary-container text-on-primary-container">
              <MessageSquare className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h2 className={cn('font-semibold text-on-surface', compact ? 'text-[15px]' : 'text-[18px]')}>
                {compact ? 'AI 伴学助手' : 'AI 深度对话与任务协同'}
              </h2>
              <p className="max-w-md text-[13px] leading-relaxed text-on-surface-variant">
                结合本地题库、错题与知识图谱深度答疑，也可直接查询课程进度、核对错题与制定复习计划。键入 / 选择快捷指令。
              </p>
            </div>

            {quickPrompts.length > 0 && (
              <div
                className={cn(
                  'w-full gap-2.5 pt-1',
                  compact ? 'flex flex-col' : 'grid max-w-2xl sm:grid-cols-3',
                )}
              >
                {quickPrompts.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    onClick={() => onSelectQuickPrompt?.(item.text)}
                    className="md-state-layer flex flex-col items-start rounded-[16px] bg-app-card-tonal p-3.5 text-left transition-colors"
                  >
                    <span className="text-[13px] font-semibold text-on-surface">{item.title}</span>
                    {!compact && (
                      <span className="mt-1 line-clamp-2 text-xs leading-relaxed text-on-surface-variant">
                        {item.text}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {messages.map((msg, idx) => {
              const isUser = msg.role === 'user';
              const isLastAssistant = !isUser && idx === messages.length - 1;
              const prevUser = !isUser && idx > 0 && messages[idx - 1]?.role === 'user'
                ? messages[idx - 1].content
                : '';
              const isEditingThis = isUser && editingMsgIdx === idx;

              if (isUser) {
                return (
                  <UserMessageItem
                    key={idx}
                    msg={msg}
                    idx={idx}
                    compact={compact}
                    isEditingThis={isEditingThis}
                    editingMsgText={isEditingThis ? editingMsgText : ''}
                    sending={sending}
                    onEditingMsgTextChange={onEditingMsgTextChange}
                    onStartEditMessage={onStartEditMessage}
                    onCancelEditMessage={onCancelEditMessage}
                    onSubmitEditMessage={onSubmitEditMessage}
                    onDeleteMessage={onDeleteMessage}
                  />
                );
              }

              return (
                <AssistantMessageItem
                  key={idx}
                  msg={msg}
                  compact={compact}
                  isLastAssistant={isLastAssistant}
                  prevUser={prevUser}
                  sending={sending}
                  onNavigate={onNavigate}
                  onSwitchTab={onSwitchTab}
                  onReviewNode={onReviewNode}
                  onRegenerate={onRegenerate}
                  onOpenSaveToBank={onOpenSaveToBank}
                />
              );
            })}

            {pendingUserMsg && (
              <div className="flex justify-end">
                <div
                  className={cn(
                    'space-y-2 rounded-[20px] bg-primary-container px-4 py-3 text-on-primary-container',
                    compact ? 'max-w-[90%] text-[13.5px]' : 'max-w-[82%] text-[14.5px]',
                  )}
                >
                  {pendingImages.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {pendingImages.map((img) => (
                        <img
                          key={img.id}
                          src={img.dataUrl}
                          alt={img.name}
                          className="h-14 w-14 rounded-[10px] object-cover"
                        />
                      ))}
                    </div>
                  )}
                  <p className="select-text whitespace-pre-wrap leading-relaxed">{pendingUserMsg}</p>
                </div>
              </div>
            )}

            {sending && (
              <AgentLiveProgressCard
                progress={liveProgress}
                enableTools={enableTools}
                autoApproveLowRisk={autoApproveLowRisk}
                onToggleAutoApprove={onToggleAutoApprove}
                onCancel={onStopGeneration}
                onApprove={onApproveAction}
              />
            )}
          </>
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
});

export default ChatMessageList;
