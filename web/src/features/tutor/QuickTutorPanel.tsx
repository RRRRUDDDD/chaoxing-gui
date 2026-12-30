import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { RotateCcw } from 'lucide-react';
import { ResponsiveSheet } from '../../components/ui';
import { useIsMobileSheet, useVisualViewport, useWindowSizeClass } from '../../hooks';
import { useUiStore } from '../../stores';
import { ChatComposer } from './ChatComposer';
import { ChatMessageList } from './ChatMessageList';
import { QuickTutorHeader } from './QuickTutorHeader';
import { SaveQuestionSheet } from './SaveQuestionSheet';
import { buildQuickPrompts } from './tutorHelpers';
import type {
  AiConfigLike,
  ChaoxingAgentContext,
  ChatNavigateFn,
  ChatNavigateOptions,
} from './types';
import { useAgentChat } from './useAgentChat';

export interface QuickTutorPanelProps {
  embedded?: boolean;
  docked?: boolean;
  onClose?: () => void;
  config?: AiConfigLike | null;
  chaoxingContext?: ChaoxingAgentContext | null;
  onNavigate?: ChatNavigateFn;
}

/**
 * Global Singleton AI Assistant Panel (NotebookLM right split-pane / Side Sheet / Vaul Bottom Sheet).
 * Subscribes directly to `useUiStore` (`copilotOpen`, `copilotDocked`, `copilotContext`).
 */
export function QuickTutorPanel({
  embedded = false,
  docked: dockedProp,
  onClose: onCloseProp,
  config = null,
  chaoxingContext: chaoxingContextOverride = null,
  onNavigate: onNavigateProp,
}: QuickTutorPanelProps = {}) {
  const routerNavigate = useNavigate();
  const navigate = useCallback<ChatNavigateFn>((path: string, options?: ChatNavigateOptions) => {
    if (onNavigateProp) {
      onNavigateProp(path, options);
      return;
    }
    routerNavigate(path, options);
  }, [onNavigateProp, routerNavigate]);

  const sizeClass = useWindowSizeClass();
  const isMobileSheet = useIsMobileSheet();
  const isLarge = sizeClass === 'large';

  const copilotOpen = useUiStore((s) => s.copilotOpen);
  const copilotDocked = useUiStore((s) => s.copilotDocked);
  const copilotContext = useUiStore((s) => s.copilotContext);
  const openCopilot = useUiStore((s) => s.openCopilot);
  const closeCopilot = useUiStore((s) => s.closeCopilot);
  const removeSourceChip = useUiStore((s) => s.removeSourceChip);
  const clearCopilotPrefill = useUiStore((s) => s.clearCopilotPrefill);
  const setCopilotSessionId = useUiStore((s) => s.setCopilotSessionId);

  const isOpen = embedded ? true : copilotOpen;
  const isDocked = dockedProp !== undefined ? dockedProp : (isLarge && copilotDocked);
  const handleClose = onCloseProp || closeCopilot;

  useVisualViewport({ enabled: isOpen && isMobileSheet });

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const chat = useAgentChat({
    enabled: isOpen,
    config,
    chaoxingContext: chaoxingContextOverride,
    compactModelLabels: true,
    onNavigate: navigate,
  });

  const { setDraft, setActiveId } = chat;

  useEffect(() => () => {
    if (focusTimerRef.current !== null) {
      clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      if (focusTimerRef.current !== null) {
        clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
      return;
    }
    if (!copilotContext.prefillPrompt) return;
    setDraft(copilotContext.prefillPrompt);
    clearCopilotPrefill();
    if (focusTimerRef.current !== null) clearTimeout(focusTimerRef.current);
    const isCoarsePointer = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
    if (!isCoarsePointer) {
      focusTimerRef.current = setTimeout(() => {
        focusTimerRef.current = null;
        textareaRef.current?.focus();
      }, 60);
    }
  }, [isOpen, copilotContext.prefillPrompt, setDraft, clearCopilotPrefill]);

  useEffect(() => {
    if (!isOpen || !copilotContext.sessionId) return;
    setActiveId(copilotContext.sessionId);
  }, [isOpen, copilotContext.sessionId, setActiveId]);

  const quickPrompts = useMemo(
    () => buildQuickPrompts(chat.chaoxingContext, { compact: true }),
    [chat.chaoxingContext],
  );

  const chaoxingConnected = Boolean(chat.chaoxingContext?.userInfo?.username);
  const activeSubject = useMemo(
    () => chat.subjects.find((s) => String(s.id) === String(chat.subjectId)) || null,
    [chat.subjects, chat.subjectId],
  );
  const activeModel = useMemo(
    () => chat.availableModels.find((m) => m.id === chat.modelOverride) || null,
    [chat.availableModels, chat.modelOverride],
  );

  if (!isOpen) return null;

  const panelBody = (
    <div data-testid="quick-tutor-panel" className="flex h-full min-h-0 flex-col bg-app-canvas text-on-surface">
      <QuickTutorHeader
        activeSession={chat.activeSession}
        sessions={chat.sessions}
        onSelectSession={(id) => {
          chat.setActiveId(id);
          setCopilotSessionId(id);
        }}
        onNewSession={() => void chat.handleNewSession('快捷辅导')}
        onOpenFullPage={() => {
          if (chat.activeId) setCopilotSessionId(chat.activeId);
          handleClose();
          navigate('/companion/chat');
        }}
        isLarge={isLarge}
        isDocked={isDocked}
        onToggleDocked={() => openCopilot({ docked: !isDocked })}
        onClose={handleClose}
        sourceChips={copilotContext.sourceChips || []}
        onRemoveSourceChip={removeSourceChip}
        chaoxingConnected={chaoxingConnected}
        activeSubject={activeSubject}
        onClearSubject={() => chat.setSubjectId('')}
        activeModel={activeModel}
        onClearModel={() => chat.setModelOverride('')}
        contextProps={{
          enableTools: chat.enableTools,
          onEnableToolsChange: chat.setEnableTools,
          includeBank: chat.includeBank,
          onIncludeBankChange: chat.setIncludeBank,
          includeMistakes: chat.includeMistakes,
          onIncludeMistakesChange: chat.setIncludeMistakes,
          autoApproveLowRisk: chat.autoApproveLowRisk,
          onToggleAutoApprove: chat.toggleAutoApproveLowRisk,
          availableModels: chat.availableModels,
          modelOverride: chat.modelOverride,
          onModelOverrideChange: chat.setModelOverride,
          subjects: chat.subjects,
          subjectId: chat.subjectId,
          onSubjectIdChange: chat.setSubjectId,
        }}
      />

      {chat.errorMsg && (
        <div
          role="alert"
          className="mx-3.5 mt-2.5 flex items-start justify-between gap-2 rounded-[12px] bg-error-container px-3 py-2 text-xs text-on-error-container"
        >
          <span className="min-w-0 flex-1 break-words">{chat.errorMsg}</span>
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
        compact
        activeSession={chat.activeSession}
        messages={chat.visibleMessages}
        pendingUserMsg={chat.pendingUserMsg}
        pendingImages={chat.pendingImages}
        sending={chat.isCurrentSessionSending}
        liveProgress={chat.liveProgress}
        enableTools={chat.enableTools}
        autoApproveLowRisk={chat.autoApproveLowRisk}
        onToggleAutoApprove={chat.toggleAutoApproveLowRisk}
        editingMsgIdx={chat.editingMsgIdx}
        editingMsgText={chat.editingMsgText}
        onEditingMsgTextChange={chat.setEditingMsgText}
        onStartEditMessage={chat.handleStartEditMessage}
        onCancelEditMessage={chat.handleCancelEditMessage}
        onSubmitEditMessage={chat.handleSubmitEditMessage}
        onDeleteMessage={chat.handleDeleteMessage}
        onRegenerate={(prevUser) => void chat.sendMessage(prevUser, { regenerate: true })}
        onOpenSaveToBank={chat.handleOpenSaveToBank}
        onStopGeneration={chat.handleStopGeneration}
        onApproveAction={chat.handleApproveAction}
        onReviewNode={chat.handleReviewNodeFromCard}
        onNavigate={(path) => {
          handleClose();
          navigate(path);
        }}
        quickPrompts={quickPrompts}
        onSelectQuickPrompt={(prompt) => void chat.sendMessage(prompt)}
      />

      <ChatComposer
        compact
        externalDraft={chat.draftCommand}
        onSubmit={(text) => void chat.sendMessage(text, { fromComposer: true })}
        onStop={chat.handleStopGeneration}
        sending={chat.sending}
        enableTools={chat.enableTools}
        attachedImages={chat.attachedImages}
        onAttachFiles={chat.handleAttachFiles}
        onRemoveImage={(id) => chat.setAttachedImages((prev) => prev.filter((item) => item.id !== id))}
        onPaste={chat.handlePaste}
        onSelectSlashCommand={chat.handleSelectSlashCommand}
        textareaRef={textareaRef}
      />

      <SaveQuestionSheet
        editing={chat.questionDraft}
        folders={chat.folders}
        saving={chat.savingQuestion}
        onChange={chat.setQuestionDraft}
        onClose={() => chat.setQuestionDraft(null)}
        onSave={chat.handleConfirmSaveQuestion}
      />
    </div>
  );

  if (embedded) return panelBody;

  if (isLarge && copilotDocked) {
    return (
      <aside
        data-copilot-mode="docked"
        aria-label="AI 助手分屏面板"
        className="flex h-full w-[420px] shrink-0 flex-col overflow-hidden rounded-[24px] bg-app-canvas shadow-md-1"
      >
        {panelBody}
      </aside>
    );
  }

  return (
    <ResponsiveSheet
      open={copilotOpen}
      onOpenChange={(next) => { if (!next) handleClose(); }}
      title="AI 助手"
      titleHidden
      showCloseButton={false}
      desktopVariant="side"
      desktopSize="md"
      zIndexClass="z-[52]"
      contentClassName={isMobileSheet ? 'h-[var(--vkb-viewport-height,95dvh)] max-h-[var(--vkb-viewport-height,95dvh)] bg-app-canvas' : 'bg-app-canvas'}
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      <div
        data-copilot-mode={isMobileSheet ? 'mobile-sheet' : 'side-sheet'}
        className="flex h-full min-h-0 flex-1 flex-col"
      >
        {panelBody}
      </div>
    </ResponsiveSheet>
  );
}

export default QuickTutorPanel;
