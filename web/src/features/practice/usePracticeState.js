import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { emptyRecord, parseOptionLines } from './practiceHelpers';

export function usePracticeState({ intent, onStatsChanged, onToast }) {
  const queryClient = useQueryClient();
  const [folders, setFolders] = useState([]);
  const [folderId, setFolderId] = useState(() => (intent?.folderId !== undefined ? String(intent.folderId) : '-1'));
  const [mode, setMode] = useState(() => intent?.mode || 'smart');
  const [qType, setQType] = useState(() => intent?.questionType || 'all');
  const [linkedFilterIds, setLinkedFilterIds] = useState(null);
  const [linkedNodeTitle, setLinkedNodeTitle] = useState('');

  const [queue, setQueue] = useState([]);
  const [index, setIndex] = useState(0);
  const [records, setRecords] = useState({});
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const [showCorrection, setShowCorrection] = useState(false);
  const [fixAnswer, setFixAnswer] = useState('');
  const [fixExplanation, setFixExplanation] = useState('');
  const [savingFix, setSavingFix] = useState(false);

  const [history, setHistory] = useState({ total: 0, correct: 0, accuracy: 0, items: [] });
  const [graphNodesByQid, setGraphNodesByQid] = useState(() => new Map());
  const [allGraphNodes, setAllGraphNodes] = useState([]);
  const [linkingNodeId, setLinkingNodeId] = useState(null);

  const autoAdvanceTimerRef = useRef(null);

  const notify = useCallback((message, type = 'info') => {
    if (onToast) onToast(message, type);
    else if (type === 'success') toast.success(message);
    else if (type === 'error') toast.error(message);
    else toast.info(message);
  }, [onToast]);

  const cancelAutoAdvance = useCallback(() => {
    if (autoAdvanceTimerRef.current) {
      clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => cancelAutoAdvance(), [cancelAutoAdvance]);

  const applyRouteState = useCallback((state) => {
    if (!state || typeof state !== 'object') return;
    if (state.folderId !== undefined) setFolderId(String(state.folderId));
    if (state.mode) setMode(state.mode);
    if (state.questionType) setQType(state.questionType);
    if (Array.isArray(state.linkedQuestionIds) && state.linkedQuestionIds.length > 0) {
      setLinkedFilterIds(state.linkedQuestionIds);
      setLinkedNodeTitle(state.nodeName || '');
    }
  }, []);

  const loadHistory = useCallback(async () => {
    const res = await aiApi.getPracticeHistory(40);
    setHistory(res || { total: 0, correct: 0, accuracy: 0, items: [] });
  }, []);

  const loadQueue = useCallback(async () => {
    cancelAutoAdvance();
    setLoading(true);
    setErrorMsg('');
    setShowCorrection(false);
    try {
      const res = await aiApi.getPracticeQueue({
        folderId: Number(folderId) >= 0 ? Number(folderId) : null,
        questionType: qType,
        mode,
        limit: 30,
      });
      let items = res?.items || [];
      if (linkedFilterIds?.length) {
        const idSet = new Set(linkedFilterIds);
        const matched = items.filter((q) => idSet.has(q.id));
        if (matched.length > 0) items = matched;
      }
      setQueue(items);
      setIndex(0);
      setRecords({});
    } catch (err) {
      setErrorMsg(err?.message || '加载练习队列失败');
    } finally {
      setLoading(false);
    }
  }, [folderId, qType, mode, linkedFilterIds, cancelAutoAdvance]);

  useEffect(() => {
    let cancelled = false;
    aiApi.listFolders().then((r) => { if (!cancelled) setFolders(r?.items || []); }).catch(() => {});
    aiApi.getPracticeHistory(40).then((res) => {
      if (!cancelled) setHistory(res || { total: 0, correct: 0, accuracy: 0, items: [] });
    }).catch(() => {});
    if (typeof aiApi.listSubjects === 'function' && typeof aiApi.getStudyGraph === 'function') {
      aiApi.listSubjects()
        .then((subRes) => {
          const subjects = subRes?.items || [];
          if (!subjects.length) return [];
          return Promise.all(subjects.slice(0, 8).map((s) => aiApi.getStudyGraph(s.id).catch(() => null)));
        })
        .then((graphs) => {
          if (cancelled || !Array.isArray(graphs)) return;
          const map = new Map();
          const flat = [];
          for (const g of graphs) {
            if (!g?.nodes) continue;
            const subjectId = g.subject?.id;
            const subjectName = g.subject?.name || '';
            for (const node of g.nodes) {
              const info = { nodeId: node.id, nodeName: node.name, subjectId, subjectName, retention: node.retention ?? 0 };
              flat.push(info);
              for (const q of node.questions || []) {
                if (!map.has(q.id)) map.set(q.id, []);
                map.get(q.id).push(info);
              }
            }
          }
          setGraphNodesByQid(map);
          setAllGraphNodes(flat);
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    cancelAutoAdvance();
    aiApi.getPracticeQueue({
      folderId: Number(folderId) >= 0 ? Number(folderId) : null,
      questionType: qType,
      mode,
      limit: 30,
    })
      .then((res) => {
        if (cancelled) return;
        let items = res?.items || [];
        if (linkedFilterIds?.length) {
          const idSet = new Set(linkedFilterIds);
          const matched = items.filter((q) => idSet.has(q.id));
          if (matched.length > 0) items = matched;
        }
        setShowCorrection(false);
        setQueue(items);
        setIndex(0);
        setRecords({});
        setErrorMsg('');
      })
      .catch((err) => {
        if (!cancelled) setErrorMsg(err?.message || '加载练习队列失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [folderId, qType, mode, linkedFilterIds, cancelAutoAdvance]);

  const current = queue[index] || null;
  const currentRec = records[index] || emptyRecord();
  const optionLines = useMemo(() => parseOptionLines(current?.options), [current]);
  const isMultiple = current?.questionType === 'multiple';
  const isJudgement = current?.questionType === 'judgement';
  const hasChoices = optionLines.length > 0 && (current?.questionType === 'single' || isMultiple || !current?.questionType);

  const currentUserAnswer = useMemo(() => {
    if (isJudgement) return currentRec.singleAnswer;
    if (hasChoices && isMultiple) return currentRec.multiAnswers.join('###');
    if (hasChoices) return currentRec.singleAnswer;
    return currentRec.textAnswer.trim();
  }, [isJudgement, hasChoices, isMultiple, currentRec]);

  const updateCurrentRec = useCallback((updater) => {
    setRecords((prev) => {
      const base = prev[index] || emptyRecord();
      const next = typeof updater === 'function' ? updater(base) : { ...base, ...updater };
      return { ...prev, [index]: next };
    });
  }, [index]);

  const sessionScore = useMemo(() => {
    let correct = 0;
    let wrong = 0;
    Object.values(records).forEach((r) => {
      if (r.submitted) {
        if (r.submitted.isCorrect) correct += 1;
        else wrong += 1;
      }
    });
    return { correct, wrong, answered: correct + wrong };
  }, [records]);

  const goToIndex = useCallback((nextIdx) => {
    cancelAutoAdvance();
    setShowCorrection(false);
    setIndex(nextIdx);
  }, [cancelAutoAdvance]);

  const handlePrev = useCallback(() => {
    if (index > 0) goToIndex(index - 1);
  }, [index, goToIndex]);

  const handleNext = useCallback(() => {
    cancelAutoAdvance();
    setShowCorrection(false);
    if (index + 1 < queue.length) setIndex((i) => i + 1);
    else void loadQueue();
  }, [index, queue.length, loadQueue, cancelAutoAdvance]);

  const handleSubmit = useCallback(async () => {
    if (!current || submitting || currentRec.submitted || !currentUserAnswer) return;
    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await aiApi.submitPractice({ questionId: current.id, userAnswer: currentUserAnswer });
      updateCurrentRec({ submitted: res });
      void loadHistory().catch(() => {});
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiPracticeHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      onStatsChanged?.();
      if (autoAdvance && res.isCorrect && index + 1 < queue.length) {
        cancelAutoAdvance();
        autoAdvanceTimerRef.current = setTimeout(() => {
          setIndex((i) => (i + 1 < queue.length ? i + 1 : i));
        }, 900);
      }
    } catch (err) {
      setErrorMsg(err?.message || '提交答案失败');
    } finally {
      setSubmitting(false);
    }
  }, [current, submitting, currentRec.submitted, currentUserAnswer, updateCurrentRec, loadHistory, queryClient, onStatsChanged, autoAdvance, index, queue.length, cancelAutoAdvance]);

  const handleExplain = useCallback(async () => {
    if (!current || explaining) return;
    cancelAutoAdvance();
    setExplaining(true);
    setErrorMsg('');
    try {
      const res = await aiApi.explainQuestion(current.id, currentUserAnswer);
      updateCurrentRec({ aiExplain: res.explanation || '' });
    } catch (err) {
      setErrorMsg(err?.message || 'AI 解析失败');
    } finally {
      setExplaining(false);
    }
  }, [current, explaining, currentUserAnswer, updateCurrentRec, cancelAutoAdvance]);

  const handleSaveFix = async (e) => {
    e.preventDefault();
    if (!current || !fixAnswer.trim() || savingFix) return;
    setSavingFix(true);
    try {
      await aiApi.setCorrection({
        id: current.id,
        pending: false,
        answer: fixAnswer.trim(),
        explanation: fixExplanation.trim(),
      });
      setQueue((prev) => prev.map((q) => (
        q.id === current.id
          ? { ...q, answer: fixAnswer.trim(), explanation: fixExplanation.trim(), isPendingCorrection: false }
          : q
      )));
      if (currentRec.submitted) {
        updateCurrentRec((rec) => ({
          ...rec,
          submitted: { ...rec.submitted, correctAnswer: fixAnswer.trim(), explanation: fixExplanation.trim() },
        }));
      }
      setShowCorrection(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiQuestions });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      onStatsChanged?.();
      notify('本题参考答案与解析已原地更新', 'success');
    } catch (err) {
      setErrorMsg(err?.message || '保存修正失败');
    } finally {
      setSavingFix(false);
    }
  };

  const handleMarkPendingOnly = async () => {
    if (!current || savingFix) return;
    setSavingFix(true);
    try {
      await aiApi.setCorrection({ id: current.id, pending: true });
      setQueue((prev) => prev.map((q) => (q.id === current.id ? { ...q, isPendingCorrection: true } : q)));
      setShowCorrection(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiQuestions });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      onStatsChanged?.();
      notify('已标记为待修正错题', 'info');
    } catch (err) {
      setErrorMsg(err?.message || '标记失败');
    } finally {
      setSavingFix(false);
    }
  };

  const handleLinkNode = async (nodeInfo) => {
    if (!current) return;
    setLinkingNodeId(nodeInfo.nodeId);
    try {
      await aiApi.linkQuestionNode({ questionId: current.id, nodeId: nodeInfo.nodeId, unlink: false });
      setGraphNodesByQid((prev) => {
        const next = new Map(prev);
        const existing = next.get(current.id) || [];
        if (!existing.some((n) => n.nodeId === nodeInfo.nodeId)) {
          next.set(current.id, [...existing, nodeInfo]);
        }
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
      notify(`已关联到知识点「${nodeInfo.nodeName}」`, 'success');
    } catch (err) {
      setErrorMsg(err?.message || '关联知识点失败');
    } finally {
      setLinkingNodeId(null);
    }
  };

  return {
    folders, folderId, setFolderId, mode, setMode, qType, setQType,
    linkedFilterIds, setLinkedFilterIds, linkedNodeTitle, setLinkedNodeTitle,
    queue, index, records, loading, submitting, explaining,
    autoAdvance, setAutoAdvance, errorMsg, setErrorMsg,
    showCorrection, setShowCorrection, fixAnswer, setFixAnswer,
    fixExplanation, setFixExplanation, savingFix,
    history, allGraphNodes, linkingNodeId,
    current, currentRec, optionLines, isMultiple, isJudgement, hasChoices,
    currentUserAnswer, sessionScore,
    currentLinkedNodes: current ? (graphNodesByQid.get(current.id) || []) : [],
    cancelAutoAdvance, applyRouteState, loadQueue, updateCurrentRec,
    goToIndex, handlePrev, handleNext, handleSubmit, handleExplain,
    handleSaveFix, handleMarkPendingOnly, handleLinkNode,
  };
}
