import { useCallback, useState } from 'react';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { exportSessionMarkdown, parseQAToQuestionForm } from './tutorHelpers';

/**
 * Session CRUD, question-bank save sheet, message edit/delete, and graph quick-review actions
 * backed by TanStack Query cache updates.
 */
export function useSessionActions({
  queryClient,
  activeId,
  selectedId,
  setSelectedId,
  activeSession,
  sending,
  sendMessage,
  setErrorMsg,
  setLastFailedInput,
  notify,
}) {
  const [savingQuestion, setSavingQuestion] = useState(false);
  const [questionDraft, setQuestionDraft] = useState(null);
  const [editingMsgIdx, setEditingMsgIdx] = useState(null);
  const [editingMsgText, setEditingMsgText] = useState('');

  const upsertSessionInCache = useCallback((updated) => {
    if (!updated?.id) return;
    queryClient.setQueryData(queryKeys.aiAgentSessions, (prev) => {
      const list = Array.isArray(prev?.items) ? prev.items : [];
      const exists = list.some((s) => s.id === updated.id);
      const nextItems = exists
        ? list.map((s) => (s.id === updated.id ? updated : s))
        : [updated, ...list];
      return { ...(prev || {}), items: nextItems };
    });
  }, [queryClient]);

  const removeSessionInCache = useCallback((id) => {
    queryClient.setQueryData(queryKeys.aiAgentSessions, (prev) => {
      const list = Array.isArray(prev?.items) ? prev.items : [];
      return { ...(prev || {}), items: list.filter((s) => s.id !== id) };
    });
  }, [queryClient]);

  const handleNewSession = useCallback(async (title = '新对话') => {
    try {
      const created = await aiApi.createAgentSession(title);
      upsertSessionInCache(created);
      setSelectedId(created.id);
      setErrorMsg('');
      setLastFailedInput(null);
      return created;
    } catch (err) {
      setErrorMsg(err?.message || '新建对话失败');
      return null;
    }
  }, [upsertSessionInCache, setSelectedId, setErrorMsg, setLastFailedInput]);

  const handleRenameSession = useCallback(async (id, title) => {
    const cleaned = String(title || '').trim();
    if (!id || !cleaned) return false;
    try {
      const updated = await aiApi.renameAgentSession(id, cleaned);
      upsertSessionInCache(updated);
      notify('对话标题已更新', 'success');
      return true;
    } catch (err) {
      setErrorMsg(err?.message || '重命名失败');
      return false;
    }
  }, [upsertSessionInCache, setErrorMsg, notify]);

  const handleClearSession = useCallback(async (id = activeId) => {
    if (!id) return false;
    try {
      const updated = await aiApi.clearAgentSession(id);
      upsertSessionInCache(updated);
      notify('当前对话记录已清空', 'info');
      return true;
    } catch (err) {
      setErrorMsg(err?.message || '清空对话失败');
      return false;
    }
  }, [activeId, upsertSessionInCache, setErrorMsg, notify]);

  const handleDeleteSession = useCallback(async (id) => {
    if (!id) return false;
    try {
      await aiApi.deleteAgentSession(id);
      removeSessionInCache(id);
      if (selectedId === id) setSelectedId(null);
      notify('对话已删除', 'info');
      return true;
    } catch (err) {
      setErrorMsg(err?.message || '删除对话失败');
      return false;
    }
  }, [removeSessionInCache, selectedId, setSelectedId, setErrorMsg, notify]);

  const handleExportSession = useCallback(async (session = activeSession) => {
    if (!session || !(session.messages?.length > 0)) return;
    try {
      const res = await exportSessionMarkdown(session);
      notify(
        res.method === 'download' ? '已导出为 Markdown 学习笔记 (.md)' : 'Markdown 笔记已复制到剪贴板',
        'success',
      );
    } catch (err) {
      setErrorMsg(err?.message || '导出笔记失败');
    }
  }, [activeSession, setErrorMsg, notify]);

  const handleOpenSaveToBank = useCallback((userQ, assistantA) => {
    setQuestionDraft(parseQAToQuestionForm(userQ, assistantA, 0));
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiFolders });
  }, [queryClient]);

  const handleConfirmSaveQuestion = useCallback(async (payload) => {
    if (!payload) return;
    setSavingQuestion(true);
    try {
      await aiApi.saveQuestion(payload);
      setQuestionDraft(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiQuestions });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      notify('已将题目结构化保存到本地题库', 'success');
    } catch (err) {
      setErrorMsg(err?.message || '保存题目失败');
    } finally {
      setSavingQuestion(false);
    }
  }, [queryClient, setErrorMsg, notify]);

  const handleDeleteMessage = useCallback(async (index) => {
    if (!activeId || sending) return;
    try {
      const updated = await aiApi.deleteAgentMessage(activeId, index);
      upsertSessionInCache(updated);
      notify('已删除该条问答记录', 'info');
    } catch (err) {
      setErrorMsg(err?.message || '删除消息失败');
    }
  }, [activeId, sending, upsertSessionInCache, setErrorMsg, notify]);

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
    const idx = editingMsgIdx;
    const text = editingMsgText.trim();
    setEditingMsgIdx(null);
    void sendMessage(text, { truncateFromIndex: idx });
  }, [editingMsgIdx, editingMsgText, sendMessage]);

  const handleReviewNodeFromCard = useCallback(async (nodeId, quality, nodeName) => {
    try {
      await aiApi.reviewGraphNode(nodeId, quality);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiSubjects });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      const labelMap = { good: '熟练', fair: '模糊', poor: '遗忘' };
      notify(`已为「${nodeName || `节点 #${nodeId}`}」打卡：${labelMap[quality] || quality}`, 'success');
    } catch (err) {
      setErrorMsg(err?.message || '记录知识点复习失败');
      throw err;
    }
  }, [queryClient, setErrorMsg, notify]);

  return {
    upsertSessionInCache,
    questionDraft,
    setQuestionDraft,
    savingQuestion,
    editingMsgIdx,
    setEditingMsgIdx,
    editingMsgText,
    setEditingMsgText,
    handleNewSession,
    handleRenameSession,
    handleClearSession,
    handleDeleteSession,
    handleExportSession,
    handleOpenSaveToBank,
    handleConfirmSaveQuestion,
    handleDeleteMessage,
    handleStartEditMessage,
    handleCancelEditMessage,
    handleSubmitEditMessage,
    handleReviewNodeFromCard,
  };
}
