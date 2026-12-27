import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys, scopedQueryKeys } from '../../app/queryClient';
import { emptyRecord, parseOptionLines } from './practiceHelpers';

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.name === 'CanceledError' || err?.cancelled);
}

export function usePracticeState({ intent, onStatsChanged, onToast }) {
  const queryClient = useQueryClient();
  const [folderId, setFolderId] = useState(() => (intent?.folderId !== undefined ? String(intent.folderId) : '-1'));
  const [mode, setMode] = useState(() => intent?.mode || 'smart');
  const [qType, setQType] = useState(() => intent?.questionType || 'all');
  const [linkedFilterIds, setLinkedFilterIds] = useState(null);
  const [linkedNodeTitle, setLinkedNodeTitle] = useState('');

  const [queue, setQueue] = useState([]);
  const [index, setIndex] = useState(0);
  const [records, setRecords] = useState({});
  const [manualLoading, setManualLoading] = useState(false);
  const [settledQueueKey, setSettledQueueKey] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [autoAdvance, setAutoAdvance] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const [showCorrection, setShowCorrection] = useState(false);
  const [fixAnswer, setFixAnswer] = useState('');
  const [fixExplanation, setFixExplanation] = useState('');
  const [savingFix, setSavingFix] = useState(false);

  const [extraLinkedNodesByQid, setExtraLinkedNodesByQid] = useState(() => new Map());
  const [linkingNodeId, setLinkingNodeId] = useState(null);

  const autoAdvanceTimerRef = useRef(null);
  const queueAbortRef = useRef(null);
  const submitAbortRef = useRef(null);
  const explainAbortRef = useRef(null);

  const foldersQuery = useQuery({
    queryKey: queryKeys.aiFolders,
    queryFn: () => aiApi.listFolders(),
  });

  const historyQuery = useQuery({
    queryKey: scopedQueryKeys.aiPracticeHistory(40),
    queryFn: () => aiApi.getPracticeHistory(40),
  });

  const canQueryGraph = typeof aiApi.listSubjects === 'function' && typeof aiApi.getStudyGraph === 'function';
  const subjectsQuery = useQuery({
    queryKey: queryKeys.aiSubjects,
    queryFn: () => aiApi.listSubjects(),
    enabled: canQueryGraph,
  });

  const subjectIds = useMemo(
    () => (subjectsQuery.data?.items || []).slice(0, 8).map((s) => s.id),
    [subjectsQuery.data],
  );

  const graphIndexQuery = useQuery({
    queryKey: [...queryKeys.aiStudyGraph, 'practice-index', subjectIds.join(',')],
    queryFn: async () => {
      const graphs = await Promise.all(
        subjectIds.map((sid) => aiApi.getStudyGraph(sid).catch(() => null)),
      );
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
      return { map, flat };
    },
    enabled: canQueryGraph && subjectIds.length > 0,
    staleTime: 60_000,
  });

  const folders = useMemo(() => foldersQuery.data?.items || [], [foldersQuery.data]);
  const history = useMemo(
    () => historyQuery.data || { total: 0, correct: 0, accuracy: 0, items: [] },
    [historyQuery.data],
  );
  const graphNodesByQid = graphIndexQuery.data?.map ?? null;
  const allGraphNodes = useMemo(() => graphIndexQuery.data?.flat || [], [graphIndexQuery.data]);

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

  useEffect(() => () => {
    cancelAutoAdvance();
    queueAbortRef.current?.abort();
    submitAbortRef.current?.abort();
    explainAbortRef.current?.abort();
  }, [cancelAutoAdvance]);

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

  const queueFilterKey = useMemo(
    () => JSON.stringify([folderId, qType, mode, linkedFilterIds || null]),
    [folderId, qType, mode, linkedFilterIds],
  );
  const loading = manualLoading || settledQueueKey !== queueFilterKey;

  const fetchPracticeQueue = useCallback(async (signal, filterKey) => {
    const res = await aiApi.getPracticeQueue(
      {
        folderId: Number(folderId) >= 0 ? Number(folderId) : null,
        questionType: qType,
        mode,
        limit: 30,
      },
      { signal },
    );
    if (signal.aborted) return;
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
    setSettledQueueKey(filterKey);
  }, [folderId, qType, mode, linkedFilterIds]);

  const loadQueue = useCallback(async () => {
    cancelAutoAdvance();
    queueAbortRef.current?.abort();
    submitAbortRef.current?.abort();
    explainAbortRef.current?.abort();
    const controller = new AbortController();
    queueAbortRef.current = controller;

    setManualLoading(true);
    setErrorMsg('');
    setShowCorrection(false);
    try {
      await fetchPracticeQueue(controller.signal, queueFilterKey);
    } catch (err) {
      if (!isAbortError(err, controller.signal)) {
        setErrorMsg(err?.message || '加载练习队列失败');
        setSettledQueueKey(queueFilterKey);
      }
    } finally {
      if (queueAbortRef.current === controller) {
        queueAbortRef.current = null;
        if (!controller.signal.aborted) setManualLoading(false);
      }
    }
  }, [cancelAutoAdvance, fetchPracticeQueue, queueFilterKey]);

  useEffect(() => {
    cancelAutoAdvance();
    queueAbortRef.current?.abort();
    submitAbortRef.current?.abort();
    explainAbortRef.current?.abort();
    const controller = new AbortController();
    queueAbortRef.current = controller;

    aiApi.getPracticeQueue(
      {
        folderId: Number(folderId) >= 0 ? Number(folderId) : null,
        questionType: qType,
        mode,
        limit: 30,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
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
        setSettledQueueKey(queueFilterKey);
      })
      .catch((err) => {
        if (!isAbortError(err, controller.signal)) {
          setErrorMsg(err?.message || '加载练习队列失败');
          setSettledQueueKey(queueFilterKey);
        }
      })
      .finally(() => {
        if (queueAbortRef.current === controller) {
          queueAbortRef.current = null;
        }
      });

    return () => {
      controller.abort();
    };
  }, [folderId, qType, mode, linkedFilterIds, queueFilterKey, cancelAutoAdvance]);

  const current = queue[index] || null;
  const currentQid = current?.id ?? null;
  const currentRec = currentQid != null ? (records[currentQid] || emptyRecord()) : emptyRecord();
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

  const updateRecordById = useCallback((qid, updater) => {
    if (qid == null) return;
    setRecords((prev) => {
      const base = prev[qid] || emptyRecord();
      const next = typeof updater === 'function' ? updater(base) : { ...base, ...updater };
      return { ...prev, [qid]: next };
    });
  }, []);

  const updateCurrentRec = useCallback((updater) => {
    updateRecordById(currentQid, updater);
  }, [currentQid, updateRecordById]);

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
    const targetQid = current.id;
    const targetIndex = index;
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;

    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await aiApi.submitPractice(
        { questionId: targetQid, userAnswer: currentUserAnswer },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      updateRecordById(targetQid, { submitted: res });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiPracticeHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
      onStatsChanged?.();
      if (autoAdvance && res.isCorrect && targetIndex + 1 < queue.length) {
        cancelAutoAdvance();
        autoAdvanceTimerRef.current = setTimeout(() => {
          setIndex((i) => (i === targetIndex && i + 1 < queue.length ? i + 1 : i));
        }, 900);
      }
    } catch (err) {
      if (!isAbortError(err, controller.signal)) {
        setErrorMsg(err?.message || '提交答案失败');
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }, [current, submitting, currentRec.submitted, currentUserAnswer, index, updateRecordById, queryClient, onStatsChanged, autoAdvance, queue.length, cancelAutoAdvance]);

  const handleExplain = useCallback(async () => {
    if (!current || explaining) return;
    const targetQid = current.id;
    cancelAutoAdvance();
    explainAbortRef.current?.abort();
    const controller = new AbortController();
    explainAbortRef.current = controller;

    setExplaining(true);
    setErrorMsg('');
    try {
      const res = await aiApi.explainQuestion(targetQid, currentUserAnswer, { signal: controller.signal });
      if (controller.signal.aborted) return;
      updateRecordById(targetQid, { aiExplain: res.explanation || '' });
    } catch (err) {
      if (!isAbortError(err, controller.signal)) {
        setErrorMsg(err?.message || 'AI 解析失败');
      }
    } finally {
      if (explainAbortRef.current === controller) {
        explainAbortRef.current = null;
        setExplaining(false);
      }
    }
  }, [current, explaining, currentUserAnswer, updateRecordById, cancelAutoAdvance]);

  const handleSaveFix = async (e) => {
    e.preventDefault();
    if (!current || !fixAnswer.trim() || savingFix) return;
    const targetQid = current.id;
    setSavingFix(true);
    try {
      await aiApi.setCorrection({
        id: targetQid,
        pending: false,
        answer: fixAnswer.trim(),
        explanation: fixExplanation.trim(),
      });
      setQueue((prev) => prev.map((q) => (
        q.id === targetQid
          ? { ...q, answer: fixAnswer.trim(), explanation: fixExplanation.trim(), isPendingCorrection: false }
          : q
      )));
      if (currentRec.submitted) {
        updateRecordById(targetQid, (rec) => ({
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
    const targetQid = current.id;
    setSavingFix(true);
    try {
      await aiApi.setCorrection({ id: targetQid, pending: true });
      setQueue((prev) => prev.map((q) => (q.id === targetQid ? { ...q, isPendingCorrection: true } : q)));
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
    const targetQid = current.id;
    setLinkingNodeId(nodeInfo.nodeId);
    try {
      await aiApi.linkQuestionNode({ questionId: targetQid, nodeId: nodeInfo.nodeId, unlink: false });
      setExtraLinkedNodesByQid((prev) => {
        const next = new Map(prev);
        const existing = next.get(targetQid) || [];
        if (!existing.some((n) => n.nodeId === nodeInfo.nodeId)) {
          next.set(targetQid, [...existing, nodeInfo]);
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

  const currentLinkedNodes = useMemo(() => {
    if (currentQid == null) return [];
    const base = graphNodesByQid?.get(currentQid) || [];
    const extra = extraLinkedNodesByQid.get(currentQid) || [];
    if (!extra.length) return base;
    const seen = new Set(base.map((n) => n.nodeId));
    return [...base, ...extra.filter((n) => !seen.has(n.nodeId))];
  }, [currentQid, graphNodesByQid, extraLinkedNodesByQid]);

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
    currentLinkedNodes,
    cancelAutoAdvance, applyRouteState, loadQueue, updateCurrentRec,
    goToIndex, handlePrev, handleNext, handleSubmit, handleExplain,
    handleSaveFix, handleMarkPendingOnly, handleLinkNode,
  };
}
