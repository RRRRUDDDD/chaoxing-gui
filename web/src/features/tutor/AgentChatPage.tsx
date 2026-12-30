import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, Eraser, Menu, PanelLeftClose, PanelLeftOpen, RotateCcw } from 'lucide-react';
import { Button, ConfirmDialog, Input, Label, ResponsiveSheet, SourceChip } from '../../components/ui';
import { useMediaQuery, useVisualViewport } from '../../hooks';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { ChatComposer } from './ChatComposer';
import { ChatMessageList } from './ChatMessageList';
import { SaveQuestionSheet } from './SaveQuestionSheet';
import { SessionSidebar } from './SessionSidebar';
import { TutorContextPopover } from './TutorContextPopover';
import { buildQuickPrompts } from './tutorHelpers';
import type {
  AgentChatSession,
  AiConfigLike,
  ChaoxingAgentContext,
  ChatNavigateOptions,
  SwitchTabFn,
} from './types';
import { useAgentChat } from './useAgentChat';

const COMPANION_ROUTE_TO_TAB: Record<string, string> = {
  '/ai/hub': 'query',
  '/companion/query': 'query',
  '/bank': 'bank',
  '/companion/bank': 'bank',
  '/practice': 'practice',
  '/companion/practice': 'practice',
  '/graph': 'graph',
  '/companion/graph': 'graph',
  '/tutor': 'chat',
  '/companion/chat': 'chat',
};

export interface AgentChatPageProps {
  embedded?: boolean;
  workspaceStats?: unknown;
  onSwitchTab?: SwitchTabFn;
  config?: AiConfigLike | null;
  chaoxingContext?: ChaoxingAgentContext | null;
}

/**
 * Full-page NotebookLM AI Chat (`/companion/chat`, legacy `/tutor`):
 * - Embedded mode (`embedded = true`): 44px lightweight context bar (no h1), fills remaining workspace height
 * - Desktop (`>=1024px`): collapsible 248px tonal session sidebar + centered frameless reading stream
 * - Mobile (`<1024px`): full-screen immersive chat + top-left drawer switcher + single-row compact top bar
 * Accepts `CompanionSubPageProps`: `{ embedded, workspaceStats, onSwitchTab }`.
 */
export function AgentChatPage({
  embedded = false,
  onSwitchTab,
  config = null,
  chaoxingContext: chaoxingContextOverride = null,
}: AgentChatPageProps = {}) {
  const navigate = useNavigate();
  const isDesktopSplit = useMediaQuery('(min-width: 1024px)', true);
  useVisualViewport({ enabled: !isDesktopSplit });

  const copilotSessionId = useUiStore((s) => s.copilotContext.sessionId);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [renameTarget, setRenameTarget] = useState<AgentChatSession | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [sessionToDelete, setSessionToDelete] = useState<AgentChatSession | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const renameInputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const handleChatNavigate = useCallback((path: string, options?: ChatNavigateOptions) => {
    const mappedTab = COMPANION_ROUTE_TO_TAB[path];
    if (mappedTab) {
      if (typeof onSwitchTab === 'function') {
        onSwitchTab(mappedTab, options?.state);
        return;
      }
      navigate(`/companion/${mappedTab}`, options);
      return;
    }
    navigate(path, options);
  }, [navigate, onSwitchTab]);

  const chat = useAgentChat({
    config,
    chaoxingContext: chaoxingContextOverride,
    onNavigate: handleChatNavigate,
  });

  const { setActiveId } = chat;

  useEffect(() => {
    if (copilotSessionId) setActiveId(copilotSessionId);
  }, [copilotSessionId, setActiveId]);

  const quickPrompts = useMemo(() => buildQuickPrompts(chat.chaoxingContext), [chat.chaoxingContext]);
  const chaoxingConnected = Boolean(chat.chaoxingContext?.userInfo?.username);
  const activeSubject = useMemo(
    () => chat.subjects.find((s) => String(s.id) === String(chat.subjectId)) || null,
    [chat.subjects, chat.subjectId],
  );
  const activeModel = useMemo(
    () => chat.availableModels.find((m) => m.id === chat.modelOverride) || null,
    [chat.availableModels, chat.modelOverride],
  );

  const submitRename = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!renameTarget) return;
    const ok = await chat.handleRenameSession(renameTarget.id, renameValue);
    if (ok) setRenameTarget(null);
  };

  const sidebarNode = (
    <SessionSidebar
      sessions={chat.sessions}
      activeId={chat.activeId}
      query={sessionQuery}
      onQueryChange={setSessionQuery}
      onSelectSession={(id) => {
        chat.setActiveId(id);
        setMobileSessionsOpen(false);
      }}
      onNewSession={() => {
        void chat.handleNewSession('新对话');
        setMobileSessionsOpen(false);
      }}
      onRenameSession={(sess) => {
        setRenameTarget(sess);
        setRenameValue(sess.title || '');
      }}
      onExportSession={(sess) => void chat.handleExportSession(sess)}
      onDeleteSession={setSessionToDelete}
    />
  );

  return (
    <div
      data-testid="agent-chat-page"
      data-embedded={embedded ? 'true' : 'false'}
      className={cn(
        'flex h-full min-h-0 w-full flex-1 overflow-hidden text-on-surface',
        embedded ? 'bg-[var(--app-canvas-main)]' : 'bg-app-canvas',
      )}
    >
      {isDesktopSplit && sidebarOpen && (
        <aside
          aria-label="历史对话列表"
          className="flex w-[248px] shrink-0 flex-col border-r border-outline-variant/45 bg-app-card-tonal/65 p-3"
        >
          {sidebarNode}
        </aside>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header
          data-testid="agent-chat-header"
          className={cn(
            'flex shrink-0 items-center justify-between gap-2 border-b border-outline-variant/45 px-3 sm:px-4',
            embedded ? 'h-[44px]' : 'h-[52px]',
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {isDesktopSplit ? (
              <Button
                type="button"
                variant="text"
                size="icon-sm"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label={sidebarOpen ? '收起历史对话栏' : '展开历史对话栏'}
                className="text-on-surface-variant hover:text-on-surface"
              >
                {sidebarOpen
                  ? <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                  : <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />}
              </Button>
            ) : (
              <Button
                type="button"
                variant="text"
                size="icon-sm"
                onClick={() => setMobileSessionsOpen(true)}
                aria-label="打开历史对话列表"
                className="text-on-surface-variant hover:text-on-surface"
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}

            {embedded ? (
              <span className="truncate text-[13.5px] font-medium text-on-surface">
                {chat.activeSession?.title || 'AI 对话'}
              </span>
            ) : (
              <h1 className="truncate text-[14.5px] font-semibold text-on-surface">
                {chat.activeSession?.title || 'AI 对话'}
              </h1>
            )}

            <div className="hidden items-center gap-1.5 pl-2 md:flex">
              {chaoxingConnected && chat.enableTools && (
                <SourceChip icon={<span className="h-2 w-2 rounded-full bg-tertiary" />} className="h-7">
                  学习通已连接
                </SourceChip>
              )}
              {activeModel && (
                <SourceChip onRemove={() => chat.setModelOverride('')} removeLabel="恢复默认模型" className="h-7">
                  {activeModel.label}
                </SourceChip>
              )}
              {activeSubject && (
                <SourceChip onRemove={() => chat.setSubjectId('')} removeLabel="取消挂载知识图谱" className="h-7">
                  图谱：{activeSubject.name}
                </SourceChip>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <TutorContextPopover
              iconOnly={!isDesktopSplit}
              enableTools={chat.enableTools}
              onEnableToolsChange={chat.setEnableTools}
              includeBank={chat.includeBank}
              onIncludeBankChange={chat.setIncludeBank}
              includeMistakes={chat.includeMistakes}
              onIncludeMistakesChange={chat.setIncludeMistakes}
              autoApproveLowRisk={chat.autoApproveLowRisk}
              onToggleAutoApprove={chat.toggleAutoApproveLowRisk}
              availableModels={chat.availableModels}
              modelOverride={chat.modelOverride}
              onModelOverrideChange={chat.setModelOverride}
              subjects={chat.subjects}
              subjectId={chat.subjectId}
              onSubjectIdChange={chat.setSubjectId}
              chaoxingConnected={chaoxingConnected}
            />

            {chat.activeSession && chat.visibleMessages.length > 0 && !chat.sending && (
              <>
                <Button
                  type="button"
                  variant="text"
                  size={isDesktopSplit ? 'sm' : 'icon-sm'}
                  onClick={() => void chat.handleExportSession(chat.activeSession)}
                  aria-label="导出 Markdown 笔记"
                  title="导出 Markdown 笔记"
                  className="text-on-surface-variant hover:text-on-surface"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  {isDesktopSplit && <span>导出</span>}
                </Button>
                <Button
                  type="button"
                  variant="text"
                  size={isDesktopSplit ? 'sm' : 'icon-sm'}
                  onClick={() => setConfirmClear(true)}
                  aria-label="清空当前对话"
                  title="清空当前对话"
                  className="text-on-surface-variant hover:text-error"
                >
                  <Eraser className="h-4 w-4" aria-hidden="true" />
                  {isDesktopSplit && <span>清空</span>}
                </Button>
              </>
            )}
          </div>
        </header>

        {(activeModel || activeSubject || (chaoxingConnected && chat.enableTools)) && (
          <div className="no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-outline-variant/40 bg-app-canvas px-3 py-1.5 md:hidden">
            {chaoxingConnected && chat.enableTools && (
              <SourceChip icon={<span className="h-2 w-2 rounded-full bg-tertiary" />} className="h-7 shrink-0">
                学习通已连接
              </SourceChip>
            )}
            {activeModel && (
              <SourceChip onRemove={() => chat.setModelOverride('')} removeLabel="恢复默认模型" className="h-7 shrink-0">
                {activeModel.label}
              </SourceChip>
            )}
            {activeSubject && (
              <SourceChip onRemove={() => chat.setSubjectId('')} removeLabel="取消挂载知识图谱" className="h-7 shrink-0">
                图谱：{activeSubject.name}
              </SourceChip>
            )}
          </div>
        )}

        {chat.errorMsg && (
          <div
            role="alert"
            className="mx-4 mt-3 flex items-center justify-between gap-2 rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs text-on-error-container sm:mx-6"
          >
            <span className="min-w-0 flex-1">{chat.errorMsg}</span>
            <div className="flex shrink-0 items-center gap-2">
              {chat.lastFailedInput && !chat.sending && (
                <button
                  type="button"
                  onClick={() => {
                    const failed = chat.lastFailedInput;
                    if (failed) void chat.sendMessage(failed.text, failed.overrides);
                  }}
                  className="inline-flex items-center gap-1 font-medium underline"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>重试</span>
                </button>
              )}
              <button type="button" onClick={() => chat.setErrorMsg('')} className="underline">关闭</button>
            </div>
          </div>
        )}

        <ChatMessageList
          activeSession={chat.activeSession} messages={chat.visibleMessages}
          pendingUserMsg={chat.pendingUserMsg} pendingImages={chat.pendingImages}
          sending={chat.isCurrentSessionSending} liveProgress={chat.liveProgress} enableTools={chat.enableTools}
          autoApproveLowRisk={chat.autoApproveLowRisk} onToggleAutoApprove={chat.toggleAutoApproveLowRisk}
          editingMsgIdx={chat.editingMsgIdx} editingMsgText={chat.editingMsgText}
          onEditingMsgTextChange={chat.setEditingMsgText} onStartEditMessage={chat.handleStartEditMessage}
          onCancelEditMessage={chat.handleCancelEditMessage} onSubmitEditMessage={chat.handleSubmitEditMessage}
          onDeleteMessage={chat.handleDeleteMessage} onRegenerate={(u) => void chat.sendMessage(u, { regenerate: true })}
          onOpenSaveToBank={chat.handleOpenSaveToBank} onStopGeneration={chat.handleStopGeneration}
          onApproveAction={chat.handleApproveAction} onReviewNode={chat.handleReviewNodeFromCard}
          onNavigate={handleChatNavigate} onSwitchTab={onSwitchTab} quickPrompts={quickPrompts}
          onSelectQuickPrompt={(prompt) => void chat.sendMessage(prompt)}
        />

        <ChatComposer
          externalDraft={chat.draftCommand}
          onSubmit={(text) => void chat.sendMessage(text, { fromComposer: true })}
          onStop={chat.handleStopGeneration} sending={chat.sending} enableTools={chat.enableTools}
          attachedImages={chat.attachedImages} onAttachFiles={chat.handleAttachFiles}
          onRemoveImage={(id) => chat.setAttachedImages((prev) => prev.filter((item) => item.id !== id))}
          onPaste={chat.handlePaste}
          onSelectSlashCommand={chat.handleSelectSlashCommand} textareaRef={textareaRef}
        />
      </div>

      {!isDesktopSplit && (
        <ResponsiveSheet
          open={mobileSessionsOpen}
          onOpenChange={setMobileSessionsOpen}
          title="历史对话"
          desktopVariant="side"
          desktopSize="sm"
          contentClassName="h-[var(--vkb-viewport-height,90dvh)] max-h-[var(--vkb-viewport-height,90dvh)] md:h-auto md:max-h-[calc(100dvh-1.5rem)]"
        >
          {sidebarNode}
        </ResponsiveSheet>
      )}

      <ResponsiveSheet
        open={Boolean(renameTarget)}
        onOpenChange={(open) => { if (!open) setRenameTarget(null); }}
        title="重命名对话"
        desktopVariant="dialog"
        desktopSize="sm"
        footer={(
          <div className="flex justify-end gap-2">
            <Button type="button" variant="text" size="sm" onClick={() => setRenameTarget(null)}>取消</Button>
            <Button type="submit" form="rename-session-form" variant="filled" size="sm" disabled={!renameValue.trim()}>
              保存
            </Button>
          </div>
        )}
      >
        <form id="rename-session-form" onSubmit={(e) => void submitRename(e)} className="space-y-2">
          <Label htmlFor={renameInputId}>对话标题</Label>
          <Input
            id={renameInputId}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            placeholder="输入新的对话标题..."
            required
          />
        </form>
      </ResponsiveSheet>

      <SaveQuestionSheet
        editing={chat.questionDraft}
        folders={chat.folders}
        saving={chat.savingQuestion}
        onChange={chat.setQuestionDraft}
        onClose={() => chat.setQuestionDraft(null)}
        onSave={chat.handleConfirmSaveQuestion}
      />

      <ConfirmDialog
        open={Boolean(sessionToDelete)}
        title="删除对话"
        message={`确定永久删除「${sessionToDelete?.title || ''}」及其全部聊天记录吗？`}
        confirmLabel="删除"
        variant="danger"
        onConfirm={() => {
          if (sessionToDelete) void chat.handleDeleteSession(sessionToDelete.id).then(() => setSessionToDelete(null));
        }}
        onCancel={() => setSessionToDelete(null)}
      />

      <ConfirmDialog
        open={confirmClear}
        title="清空当前对话"
        message="清空后当前会话内的全部问答消息将被移除，但会保留该会话条目。"
        confirmLabel="清空消息"
        variant="danger"
        onConfirm={() => void chat.handleClearSession().then(() => setConfirmClear(false))}
        onCancel={() => setConfirmClear(false)}
      />
    </div>
  );
}

export default AgentChatPage;
