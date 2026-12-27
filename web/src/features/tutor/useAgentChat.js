import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { useSessionActions } from './useSessionActions';

const AUTO_APPROVE_KEY = 'chaoxing_agent_auto_approve_low_risk';
const NEW_SESSION_SENTINEL = '__new_session__';

function readAutoApprovePref() {
  try {
    return localStorage.getItem(AUTO_APPROVE_KEY) === '1';
  } catch {
    return false;
  }
}

export function useAgentChat({
  enabled = true,
  config: configOverride = null,
  chaoxingContext: chaoxingContextOverride = null,
  initialDraft = '',
  compactModelLabels = false,
  onNavigate,
  onToast,
} = {}) {
  const queryClient = useQueryClient();
  const storeUser = useSessionStore((s) => s.userInfo);
  const storeTaskId = useTaskStore((s) => s.taskId);
  const storeTaskStatus = useTaskStore((s) => s.status);

  const chaoxingContext = useMemo(() => {
    if (chaoxingContextOverride) return chaoxingContextOverride;
    if (!storeUser?.username) return null;
    return { userInfo: storeUser, activeTaskId: storeTaskId, taskStatus: storeTaskStatus };
  }, [chaoxingContextOverride, storeUser, storeTaskId, storeTaskStatus]);

  const notify = useCallback((message, type = 'info', action) => {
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

  const sessionsQuery = useQuery({
    queryKey: queryKeys.aiAgentSessions,
    queryFn: () => aiApi.listAgentSessions(),
    enabled,
  });
  const subjectsQuery = useQuery({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects(),
    enabled,
  });
  const configQuery = useQuery({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig(),
    enabled: enabled && !configOverride,
  });
  const foldersQuery = useQuery({
    queryKey: queryKeys.aiFolders,
    queryFn: () => aiApi.listFolders(),
    enabled,
  });

  const config = configOverride ?? configQuery.data?.config ?? null;
  const sessions = useMemo(
    () => (Array.isArray(sessionsQuery.data?.items) ? sessionsQuery.data.items : []),
    [sessionsQuery.data],
  );
  const subjects = useMemo(
    () => (Array.isArray(subjectsQuery.data?.items) ? subjectsQuery.data.items : []),
    [subjectsQuery.data],
  );
  const folders = useMemo(() => {
    const items = foldersQuery.data?.items;
    return Array.isArray(items) && items.length > 0 ? items : [{ id: 0, name: '默认文件夹' }];
  }, [foldersQuery.data]);

  const [selectedId, setSelectedId] = useState(null);
  const [subjectId, setSubjectId] = useState('');
  const [modelOverride, setModelOverride] = useState('');
  const [includeBank, setIncludeBank] = useState(true);
  const [includeMistakes, setIncludeMistakes] = useState(true);
  const [enableTools, setEnableTools] = useState(true);
  const [autoApproveLowRisk, setAutoApproveLowRisk] = useState(readAutoApprovePref);
  const draftSeqRef = useRef(0);
  const [draftCommand, setDraftCommand] = useState(() => (
    initialDraft ? { text: String(initialDraft), seq: 1 } : null
  ));
  const [attachedImages, setAttachedImages] = useState([]);
  const [pendingUserMsg, setPendingUserMsg] = useState('');
  const [pendingImages, setPendingImages] = useState([]);
  const [liveProgress, setLiveProgress] = useState(null);
  const [sending, setSending] = useState(false);
  const [sendingSessionId, setSendingSessionId] = useState(null);
  const [lastFailedInput, setLastFailedInput] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  const abortControllerRef = useRef(null);
  const activeIdRef = useRef(null);
  const selectedIdRef = useRef(null);
  useEffect(() => () => { abortControllerRef.current?.abort(); }, []);

  const applyDraft = useCallback((text) => {
    draftSeqRef.current += 1;
    setDraftCommand({ text: String(text ?? ''), seq: draftSeqRef.current });
  }, []);

  const activeId = useMemo(() => {
    if (selectedId && sessions.some((s) => s.id === selectedId)) return selectedId;
    return sessions[0]?.id ?? null;
  }, [selectedId, sessions]);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeId) || null,
    [sessions, activeId],
  );
  const visibleMessages = useMemo(() => activeSession?.messages || [], [activeSession]);

  const isCurrentSessionSending = sending && (
    sendingSessionId === activeId
    || (sendingSessionId === NEW_SESSION_SENTINEL && !activeId)
  );
  const visiblePendingUserMsg = isCurrentSessionSending ? pendingUserMsg : '';
  const visiblePendingImages = isCurrentSessionSending ? pendingImages : [];
  const visibleLiveProgress = isCurrentSessionSending ? liveProgress : null;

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

  const handleAttachFiles = useCallback(async (files) => {
    const { added, error } = await prepareAttachedImages(files, attachedImages);
    if (added.length) {
      setAttachedImages((prev) => [...prev, ...added].slice(0, MAX_ATTACHED_IMAGES));
    }
    if (error) {
      notify(error, 'error');
      setErrorMsg(error);
    }
  }, [attachedImages, notify]);

  const handlePaste = useCallback((e) => {
    const imgFiles = extractClipboardImageFiles(e.clipboardData);
    if (imgFiles.length > 0) {
      e.preventDefault();
      void handleAttachFiles(imgFiles);
    }
  }, [handleAttachFiles]);

  const handleApproveAction = useCallback(async (runId, approvalId, approved) => {
    try {
      await aiApi.approveAgentAction(runId, approvalId, approved);
      notify(approved ? '已允许执行该操作' : '已拒绝该操作', 'info');
    } catch (err) {
      setErrorMsg(err?.message || '提交确认结果失败');
    }
  }, [notify]);

  const sendMessageRef = useRef(null);

  const sessionActions = useSessionActions({
    queryClient,
    activeId,
    selectedId,
    setSelectedId,
    activeSession,
    sending,
    sendMessage: (...args) => sendMessageRef.current?.(...args),
    setErrorMsg,
    setLastFailedInput,
    notify,
  });

  const { upsertSessionInCache, setEditingMsgIdx } = sessionActions;

  const sendMessage = useCallback(async (textToSend, overrides = {}) => {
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
          onProgress: (snap) => {
            if (abortControllerRef.current === controller) {
              setLiveProgress(snap);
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
          onNotify: (item) => notify(item.message, item.type, item.action),
        });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
    } catch (err) {
      setPendingUserMsg('');
      setPendingImages([]);
      setLiveProgress(null);
      if (err?.cancelled || err?.name === 'AbortError' || err?.name === 'CanceledError') {
        if (!regenerate && fromComposer) {
          applyDraft(text);
          if (imagesToSend.length > 0) setAttachedImages(imagesToSend);
        }
        notify('已停止本次生成', 'info');
      } else {
        setErrorMsg(err?.message || 'AI 助手响应失败');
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

  const handleSelectSlashCommand = useCallback((item, { autoSend = false } = {}) => {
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
