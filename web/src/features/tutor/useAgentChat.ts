import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { applyAgentEffects, queryKeys } from '../../app/queryClient';
import { useSessionStore, useTaskStore } from '../../stores';
import {
  MAX_ATTACHED_IMAGES,
  extractClipboardImageFiles,
  prepareAttachedImages,
} from './imageUtils';
import { buildChaoxingAgentPayload } from './tutorHelpers';
import {
  getErrorMessage,
  isCancelledError,
  type AgentChatMessage,
  type AgentChatResponse,
  type AgentChatSession,
  type AgentLiveProgress,
  type AgentSessionsCache,
  type AiConfigLike,
  type AttachedImage,
  type AvailableModelOption,
  type ChaoxingAgentContext,
  type ChatNavigateFn,
  type DraftCommand,
  type FailedChatInput,
  type QuestionFolder,
  type SendMessageOverrides,
  type SlashCommandItem,
  type ToastAction,
  type ToastType,
  type TutorSubject,
} from './types';
import { useSessionActions, type UseSessionActionsResult } from './useSessionActions';

const AUTO_APPROVE_KEY = 'chaoxing_agent_auto_approve_low_risk';
const NEW_SESSION_SENTINEL = '__new_session__';

function readAutoApprovePref(): boolean {
  try {
    return localStorage.getItem(AUTO_APPROVE_KEY) === '1';
  } catch {
    return false;
  }
}

export interface UseAgentChatOptions {
  enabled?: boolean;
  config?: AiConfigLike | null;
  chaoxingContext?: ChaoxingAgentContext | null;
  initialDraft?: string;
  compactModelLabels?: boolean;
  onNavigate?: ChatNavigateFn;
  onToast?: (message: string, type: ToastType) => void;
}

export interface UseAgentChatResult extends UseSessionActionsResult {
  chaoxingContext: ChaoxingAgentContext | null;
  sessions: AgentChatSession[];
  sessionsLoading: boolean;
  activeId: string | null;
  setActiveId: Dispatch<SetStateAction<string | null>>;
  activeSession: AgentChatSession | null;
  visibleMessages: AgentChatMessage[];
  subjects: TutorSubject[];
  subjectId: string;
  setSubjectId: Dispatch<SetStateAction<string>>;
  folders: QuestionFolder[];
  modelOverride: string;
  setModelOverride: Dispatch<SetStateAction<string>>;
  availableModels: AvailableModelOption[];
  includeBank: boolean;
  setIncludeBank: Dispatch<SetStateAction<boolean>>;
  includeMistakes: boolean;
  setIncludeMistakes: Dispatch<SetStateAction<boolean>>;
  enableTools: boolean;
  setEnableTools: Dispatch<SetStateAction<boolean>>;
  autoApproveLowRisk: boolean;
  toggleAutoApproveLowRisk: () => void;
  draftCommand: DraftCommand | null;
  setDraft: (text: string | null | undefined) => void;
  attachedImages: AttachedImage[];
  setAttachedImages: Dispatch<SetStateAction<AttachedImage[]>>;
  pendingUserMsg: string;
  pendingImages: AttachedImage[];
  liveProgress: AgentLiveProgress | null;
  sending: boolean;
  sendingSessionId: string | null;
  isCurrentSessionSending: boolean;
  lastFailedInput: FailedChatInput | null;
  setLastFailedInput: Dispatch<SetStateAction<FailedChatInput | null>>;
  errorMsg: string;
  setErrorMsg: Dispatch<SetStateAction<string>>;
  sendMessage: (textToSend: string, overrides?: SendMessageOverrides) => Promise<void>;
  handleStopGeneration: () => void;
  handleAttachFiles: (files: FileList | File[] | Iterable<File>) => Promise<void>;
  handlePaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  handleApproveAction: (runId: string, approvalId: string, approved: boolean) => Promise<void>;
  handleSelectSlashCommand: (item: SlashCommandItem | null | undefined, options?: { autoSend?: boolean }) => void;
}

export function useAgentChat({
  enabled = true,
  config: configOverride = null,
  chaoxingContext: chaoxingContextOverride = null,
  initialDraft = '',
  compactModelLabels = false,
  onNavigate,
  onToast,
}: UseAgentChatOptions = {}): UseAgentChatResult {
  const queryClient = useQueryClient();
  const storeUser = useSessionStore((s) => s.userInfo);
  const storeTaskId = useTaskStore((s) => s.taskId);
  const storeTaskStatus = useTaskStore((s) => s.status);

  const chaoxingContext = useMemo<ChaoxingAgentContext | null>(() => {
    if (chaoxingContextOverride) return chaoxingContextOverride;
    if (!storeUser?.username) return null;
    return { userInfo: storeUser, activeTaskId: storeTaskId, taskStatus: storeTaskStatus };
  }, [chaoxingContextOverride, storeUser, storeTaskId, storeTaskStatus]);

  const notify = useCallback((message: string, type: ToastType = 'info', action?: ToastAction) => {
    if (!message) return;
    if (typeof onToast === 'function') {
      onToast(message, type);
      return;
    }
    const opts = action ? { action } : undefined;
    if (type === 'error') toast.error(message, opts);
    else if (type === 'success') toast.success(message, opts);
    else toast(message, opts);
  }, [onToast]);

  const sessionsQuery = useQuery<AgentSessionsCache>({
    queryKey: queryKeys.aiAgentSessions,
    queryFn: () => aiApi.listAgentSessions<AgentSessionsCache>(),
    enabled,
  });
  const subjectsQuery = useQuery<{ items?: TutorSubject[] }>({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects<{ items?: TutorSubject[] }>(),
    enabled,
  });
  const configQuery = useQuery<{ config?: AiConfigLike | null }>({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig<{ config?: AiConfigLike | null }>(),
    enabled: enabled && !configOverride,
  });
  const foldersQuery = useQuery<{ items?: QuestionFolder[] }>({
    queryKey: queryKeys.aiFolders,
    queryFn: () => aiApi.listFolders<{ items?: QuestionFolder[] }>(),
    enabled,
  });

  const config: AiConfigLike | null = configOverride ?? configQuery.data?.config ?? null;
  const sessions = useMemo<AgentChatSession[]>(
    () => (Array.isArray(sessionsQuery.data?.items) ? sessionsQuery.data.items : []),
    [sessionsQuery.data],
  );
  const subjects = useMemo<TutorSubject[]>(
    () => (Array.isArray(subjectsQuery.data?.items) ? subjectsQuery.data.items : []),
    [subjectsQuery.data],
  );
  const folders = useMemo<QuestionFolder[]>(() => {
    const items = foldersQuery.data?.items;
    return Array.isArray(items) && items.length > 0 ? items : [{ id: 0, name: '默认文件夹' }];
  }, [foldersQuery.data]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [subjectId, setSubjectId] = useState('');
  const [modelOverride, setModelOverride] = useState('');
  const [includeBank, setIncludeBank] = useState(true);
  const [includeMistakes, setIncludeMistakes] = useState(true);
  const [enableTools, setEnableTools] = useState(true);
  const [autoApproveLowRisk, setAutoApproveLowRisk] = useState<boolean>(readAutoApprovePref);
  const draftSeqRef = useRef(0);
  const [draftCommand, setDraftCommand] = useState<DraftCommand | null>(() => (
    initialDraft ? { text: String(initialDraft), seq: 1 } : null
  ));
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [pendingUserMsg, setPendingUserMsg] = useState('');
  const [pendingImages, setPendingImages] = useState<AttachedImage[]>([]);
  const [liveProgress, setLiveProgress] = useState<AgentLiveProgress | null>(null);
  const [sending, setSending] = useState(false);
  const [sendingSessionId, setSendingSessionId] = useState<string | null>(null);
  const [lastFailedInput, setLastFailedInput] = useState<FailedChatInput | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const abortControllerRef = useRef<AbortController | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  useEffect(() => () => { abortControllerRef.current?.abort(); }, []);

  const applyDraft = useCallback((text: string | null | undefined) => {
    draftSeqRef.current += 1;
    setDraftCommand({ text: String(text ?? ''), seq: draftSeqRef.current });
  }, []);

  const activeId = useMemo<string | null>(() => {
    if (selectedId && sessions.some((s) => s.id === selectedId)) return selectedId;
    return sessions[0]?.id ?? null;
  }, [selectedId, sessions]);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const activeSession = useMemo<AgentChatSession | null>(
    () => sessions.find((s) => s.id === activeId) || null,
    [sessions, activeId],
  );
  const visibleMessages = useMemo<AgentChatMessage[]>(
    () => activeSession?.messages || [],
    [activeSession],
  );

  const isCurrentSessionSending = sending && (
    sendingSessionId === activeId
    || (sendingSessionId === NEW_SESSION_SENTINEL && !activeId)
  );
  const visiblePendingUserMsg = isCurrentSessionSending ? pendingUserMsg : '';
  const visiblePendingImages = isCurrentSessionSending ? pendingImages : [];
  const visibleLiveProgress = isCurrentSessionSending ? liveProgress : null;

  const availableModels = useMemo<AvailableModelOption[]>(() => {
    const out: AvailableModelOption[] = [];
    for (const plat of config?.platforms || []) {
      if (plat.enabled === false) continue;
      if (!plat.apiKey && plat.id !== 'ollama') continue;
      for (const m of plat.models || []) {
        if (m.enabled === false) continue;
        const modelLabel = m.displayName || m.modelId || m.id;
        out.push({
          id: m.id,
          label: compactModelLabels
            ? modelLabel
            : `${modelLabel} (${plat.displayName || plat.name || plat.id})`,
        });
      }
    }
    return out;
  }, [config, compactModelLabels]);

  const toggleAutoApproveLowRisk = useCallback(() => {
    setAutoApproveLowRisk((prev) => {
      const next = !prev;
      try { localStorage.setItem(AUTO_APPROVE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const handleStopGeneration = useCallback(() => {
    abortControllerRef.current?.abort();
  }, []);

  const handleAttachFiles = useCallback(async (files: FileList | File[] | Iterable<File>) => {
    const { added, error } = await prepareAttachedImages(files, attachedImages);
    if (added.length) {
      setAttachedImages((prev) => [...prev, ...added].slice(0, MAX_ATTACHED_IMAGES));
    }
    if (error) {
      notify(error, 'error');
      setErrorMsg(error);
    }
  }, [attachedImages, notify]);

  const handlePaste = useCallback((e: ClipboardEvent<HTMLTextAreaElement>) => {
    const imgFiles = extractClipboardImageFiles(e.clipboardData);
    if (imgFiles.length > 0) {
      e.preventDefault();
      void handleAttachFiles(imgFiles);
    }
  }, [handleAttachFiles]);

  const handleApproveAction = useCallback(async (runId: string, approvalId: string, approved: boolean) => {
    try {
      await aiApi.approveAgentAction(runId, approvalId, approved);
      notify(approved ? '已允许执行该操作' : '已拒绝该操作', 'info');
    } catch (err) {
      setErrorMsg(getErrorMessage(err, '提交确认结果失败'));
    }
  }, [notify]);

  const sendMessageRef = useRef<((textToSend: string, overrides?: SendMessageOverrides) => Promise<void>) | null>(null);

  const sessionActions = useSessionActions({
    queryClient,
    activeId,
    selectedId,
    setSelectedId,
    activeSession,
    sending,
    sendMessage: (textToSend, overrides) => sendMessageRef.current?.(textToSend, overrides),
    setErrorMsg,
    setLastFailedInput,
    notify,
  });

  const { upsertSessionInCache, setEditingMsgIdx } = sessionActions;

  const sendMessage = useCallback(async (
    textToSend: string,
    overrides: SendMessageOverrides = {},
  ): Promise<void> => {
    const regenerate = Boolean(overrides.regenerate);
    const truncateFromIndex = overrides.truncateFromIndex;
    const fromComposer = Boolean(overrides.fromComposer);
    const text = String(textToSend ?? '').trim();
    const imagesToSend = regenerate || truncateFromIndex !== undefined
      ? []
      : (overrides.imagesOverride !== undefined ? overrides.imagesOverride : attachedImages);
    if ((!text && !regenerate && imagesToSend.length === 0) || sending) return;

    const useSessionId = overrides.sessionId !== undefined ? overrides.sessionId : (activeId || '');
    const originSessionKey = useSessionId || NEW_SESSION_SENTINEL;
    const useBank = overrides.includeBank !== undefined ? overrides.includeBank : includeBank;
    const useMistakes = overrides.includeMistakes !== undefined ? overrides.includeMistakes : includeMistakes;
    const useSubject = overrides.subjectId !== undefined ? overrides.subjectId : subjectId;
    const useTools = overrides.enableTools !== undefined ? overrides.enableTools : enableTools;

    const chaoxingPayload = buildChaoxingAgentPayload(chaoxingContext);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSending(true);
    setSendingSessionId(originSessionKey);
    setErrorMsg('');
    setLastFailedInput(null);
    setLiveProgress(null);
    setEditingMsgIdx(null);

    if (!regenerate) {
      setPendingUserMsg(text || '请结合图片内容进行解析与解答。');
      setPendingImages(imagesToSend);
      if (fromComposer) {
        setAttachedImages([]);
      }
    }

    try {
      const res = await aiApi.chatWithAgent<AgentChatResponse>(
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
          onProgress: (snap) => {
            if (abortControllerRef.current === controller) {
              setLiveProgress(snap as AgentLiveProgress);
            }
          },
        },
      );

      if (res?.session) {
        upsertSessionInCache(res.session);
        const stillOnOrigin = originSessionKey === NEW_SESSION_SENTINEL
          ? selectedIdRef.current === null
          : activeIdRef.current === originSessionKey;
        if (stillOnOrigin) {
          setSelectedId(res.session.id);
        }
      }
      setPendingUserMsg('');
      setPendingImages([]);
      setLiveProgress(null);

      const effects = Array.isArray(res?.uiEffects) && res.uiEffects.length > 0
        ? res.uiEffects
        : res?.effects;
      if (Array.isArray(effects) && effects.length > 0) {
        applyAgentEffects(effects, {
          queryClient,
          username: chaoxingContext?.userInfo?.username,
          onNavigate,
          onNotify: (item: { message: string; type?: ToastType; action?: ToastAction }) => (
            notify(item.message, item.type, item.action)
          ),
        });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
    } catch (err) {
      setPendingUserMsg('');
      setPendingImages([]);
      setLiveProgress(null);
      if (isCancelledError(err)) {
        if (!regenerate && fromComposer) {
          applyDraft(text);
          if (imagesToSend.length > 0) setAttachedImages(imagesToSend);
        }
        notify('已停止本次生成', 'info');
      } else {
        setErrorMsg(getErrorMessage(err, 'AI 助手响应失败'));
        setLastFailedInput({ text, overrides: { ...overrides, imagesOverride: imagesToSend } });
        if (!regenerate && fromComposer) {
          applyDraft(text);
          if (imagesToSend.length > 0) setAttachedImages(imagesToSend);
        }
      }
    } finally {
      if (abortControllerRef.current === controller) abortControllerRef.current = null;
      setSending(false);
      setSendingSessionId(null);
    }
  }, [
    attachedImages, sending, activeId, includeBank, includeMistakes, subjectId,
    enableTools, autoApproveLowRisk, modelOverride, chaoxingContext, upsertSessionInCache,
    setEditingMsgIdx, applyDraft, queryClient, onNavigate, notify,
  ]);

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  const handleSelectSlashCommand = useCallback((
    item: SlashCommandItem | null | undefined,
    { autoSend = false }: { autoSend?: boolean } = {},
  ) => {
    if (!item) return;
    if (autoSend) {
      applyDraft('');
      void sendMessage(item.prompt);
    } else {
      applyDraft(item.prompt);
    }
  }, [applyDraft, sendMessage]);

  return {
    chaoxingContext, sessions, sessionsLoading: sessionsQuery.isLoading,
    activeId, setActiveId: setSelectedId, activeSession, visibleMessages,
    subjects, subjectId, setSubjectId, folders,
    modelOverride, setModelOverride, availableModels,
    includeBank, setIncludeBank, includeMistakes, setIncludeMistakes,
    enableTools, setEnableTools, autoApproveLowRisk, toggleAutoApproveLowRisk,
    draftCommand, setDraft: applyDraft, attachedImages, setAttachedImages,
    pendingUserMsg: visiblePendingUserMsg,
    pendingImages: visiblePendingImages,
    liveProgress: visibleLiveProgress,
    sending,
    sendingSessionId,
    isCurrentSessionSending,
    lastFailedInput, setLastFailedInput, errorMsg, setErrorMsg,
    sendMessage, handleStopGeneration, handleAttachFiles, handlePaste,
    handleApproveAction, handleSelectSlashCommand,
    ...sessionActions,
  };
}

export default useAgentChat;
