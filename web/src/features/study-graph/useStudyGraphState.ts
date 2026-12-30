import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { VIEW_H, VIEW_W, computeFitTransform, layoutNodes } from './layout';
import type {
  EditingGraphNode,
  GenerateTargetMode,
  NamedStudyGraphEdge,
  NodeDraft,
  Point2D,
  ReviewQuality,
  StudyGraphData,
  StudyGraphFolder,
  StudyGraphNode,
  StudyGraphRouteState,
  StudySubject,
  SubjectDraft,
  ToastType,
} from './types';

interface SubjectListResponse {
  items?: StudySubject[];
}

interface FolderListResponse {
  items?: StudyGraphFolder[];
}

interface GenerateGraphResponse {
  graph: StudyGraphData;
  createdNodeCount: number;
  modelName: string;
}

export interface UseStudyGraphStateOptions {
  intent?: StudyGraphRouteState | null;
  onStatsChanged?: () => void;
  onToast?: (message: string, type?: ToastType) => void;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return fallback;
}

function getSubjectDueCount(subject: StudySubject | null | undefined): number {
  return Number(subject?.dueCount ?? subject?.dueNodes ?? subject?.dueNodeCount) || 0;
}

function pickMostUrgentNode(nodes: readonly StudyGraphNode[] = []): StudyGraphNode | null {
  if (!nodes.length) return null;
  const now = Date.now();
  return [...nodes].sort((a, b) => {
    const aDueTime = a.nextReviewDue ? Date.parse(a.nextReviewDue) : Number.POSITIVE_INFINITY;
    const bDueTime = b.nextReviewDue ? Date.parse(b.nextReviewDue) : Number.POSITIVE_INFINITY;
    const aIsDue = (Number.isFinite(aDueTime) && aDueTime <= now) || (a.retention ?? 1) < 0.7;
    const bIsDue = (Number.isFinite(bDueTime) && bDueTime <= now) || (b.retention ?? 1) < 0.7;
    if (aIsDue !== bIsDue) return aIsDue ? -1 : 1;
    const retDiff = (a.retention ?? 0) - (b.retention ?? 0);
    if (retDiff !== 0) return retDiff;
    return aDueTime - bDueTime;
  })[0] ?? null;
}

function pickFocusDueSubjectId(list: readonly StudySubject[] = []): number | null {
  if (!list.length) return null;
  const dueSubj = list.find((s) => getSubjectDueCount(s) > 0);
  if (dueSubj) return dueSubj.id;
  const nonEmptySubj = list.find((s) => (Number(s.nodeCount) || 0) > 0);
  return (nonEmptySubj || list[0])?.id ?? null;
}

export function useStudyGraphState({ intent, onStatsChanged, onToast }: UseStudyGraphStateOptions = {}) {
  const queryClient = useQueryClient();
  const [subjects, setSubjects] = useState<StudySubject[]>([]);
  const [activeSubjectId, setActiveSubjectId] = useState<number | null>(null);
  const [graph, setGraph] = useState<StudyGraphData | null>(null);
  const [folders, setFolders] = useState<StudyGraphFolder[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<number | null>(null);
  const [autoNextDue, setAutoNextDue] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<Point2D>({ x: 0, y: 0 });
  const [errorMsg, setErrorMsg] = useState('');

  const [subjectDraft, setSubjectDraft] = useState<SubjectDraft | null>(null);
  const [savingSubject, setSavingSubject] = useState(false);

  const [showGenerate, setShowGenerate] = useState(false);
  const [genTargetSubjectId, setGenTargetSubjectId] = useState<GenerateTargetMode>('current');
  const [genNewSubjectName, setGenNewSubjectName] = useState('');
  const [genTopic, setGenTopic] = useState('');
  const [genFolderId, setGenFolderId] = useState('');
  const [generating, setGenerating] = useState(false);

  const [nodeSheetOpen, setNodeSheetOpen] = useState(false);
  const [nodeDraft, setNodeDraft] = useState<NodeDraft>({ name: '', summary: '', parentId: '' });
  const [savingNode, setSavingNode] = useState(false);
  const [subjectToDelete, setSubjectToDelete] = useState<StudySubject | null>(null);
  const [nodeToDelete, setNodeToDelete] = useState<StudyGraphNode | null>(null);

  const activeSubjectIdRef = useRef<number | null>(activeSubjectId);
  const pendingFocusNodeIdRef = useRef<number | null>(null);
  const prevFittedSubjectRef = useRef<number | null | undefined>(null);
  const [focusDuePending, setFocusDuePending] = useState(false);
  const focusDuePendingRef = useRef(false);
  const focusDueKeepSubjectRef = useRef(false);
  useEffect(() => { activeSubjectIdRef.current = activeSubjectId; }, [activeSubjectId]);
  useEffect(() => { focusDuePendingRef.current = focusDuePending; }, [focusDuePending]);

  const notify = useCallback((message: string, type: ToastType = 'info') => {
    if (onToast) onToast(message, type);
    else if (type === 'success') toast.success(message);
    else if (type === 'error') toast.error(message);
    else toast.info(message);
  }, [onToast]);

  const invalidateGraphQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiSubjects });
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
    onStatsChanged?.();
  }, [queryClient, onStatsChanged]);

  const applyRouteState = useCallback((rawState: unknown) => {
    if (!rawState || typeof rawState !== 'object') return;
    const state = rawState as StudyGraphRouteState;
    if (state.subjectId != null) setActiveSubjectId(Number(state.subjectId));
    if (state.nodeId != null) {
      pendingFocusNodeIdRef.current = Number(state.nodeId);
      setSelectedNodeId(Number(state.nodeId));
    }
    if (state.focusDue) {
      focusDueKeepSubjectRef.current = state.subjectId != null;
      focusDuePendingRef.current = true;
      setFocusDuePending(true);
    }
    if (state.openGenerate) {
      if (state.folderId != null) setGenFolderId(String(state.folderId));
      setGenTargetSubjectId(activeSubjectIdRef.current ? 'current' : 'new');
      if (state.folderName) setGenNewSubjectName(state.folderName);
      setShowGenerate(true);
    }
  }, []);

  useEffect(() => {
    if (!intent) return undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) applyRouteState(intent);
    });
    return () => { cancelled = true; };
  }, [intent, applyRouteState]);

  const loadSubjects = useCallback(async (): Promise<StudySubject[]> => {
    const [subRes, foldRes] = await Promise.all([
      aiApi.listSubjects<SubjectListResponse>(),
      aiApi.listFolders<FolderListResponse>().catch((): FolderListResponse => ({ items: [] })),
    ]);
    const list = subRes?.items || [];
    setSubjects(list);
    setFolders(foldRes?.items || []);
    setActiveSubjectId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? null));
    return list;
  }, []);

  const loadGraph = useCallback(async (sid: number | null): Promise<StudyGraphData | null> => {
    if (!sid) { setGraph(null); return null; }
    try {
      const data = await aiApi.getStudyGraph<StudyGraphData | null>(sid);
      setGraph(data);
      return data;
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, '加载知识图谱失败'));
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      aiApi.listSubjects<SubjectListResponse>(),
      aiApi.listFolders<FolderListResponse>().catch((): FolderListResponse => ({ items: [] })),
    ])
      .then(([subRes, foldRes]) => {
        if (cancelled) return;
        const list = subRes?.items || [];
        setSubjects(list);
        setFolders(foldRes?.items || []);
        setActiveSubjectId((prev) => {
          if (focusDuePendingRef.current && !focusDueKeepSubjectRef.current) {
            const dueSid = pickFocusDueSubjectId(list);
            if (dueSid != null) return dueSid;
          }
          return prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) setErrorMsg(getErrorMessage(err, '加载学科失败'));
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!activeSubjectId) return undefined;
    let cancelled = false;
    aiApi.getStudyGraph<StudyGraphData | null>(activeSubjectId)
      .then((data) => {
        if (!cancelled) setGraph(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setErrorMsg(getErrorMessage(err, '加载知识图谱失败'));
      });
    return () => { cancelled = true; };
  }, [activeSubjectId]);

  const { positions, bounds } = useMemo(() => layoutNodes(graph?.nodes || []), [graph]);

  useEffect(() => {
    if (!graph?.nodes?.length) return;
    if (prevFittedSubjectRef.current !== graph.subject?.id) {
      prevFittedSubjectRef.current = graph.subject?.id;
      const fit = computeFitTransform(bounds);
      setZoom(fit.zoom);
      setPan(fit.pan);
    }
    if (pendingFocusNodeIdRef.current != null && positions.has(pendingFocusNodeIdRef.current)) {
      setSelectedNodeId(pendingFocusNodeIdRef.current);
      pendingFocusNodeIdRef.current = null;
    }
  }, [graph, bounds, positions]);

  useEffect(() => {
    if (!focusDuePending || !subjects.length) return;
    const targetSubjectId = focusDueKeepSubjectRef.current
      ? activeSubjectId
      : pickFocusDueSubjectId(subjects);
    if (targetSubjectId == null) {
      setFocusDuePending(false);
      return;
    }
    if (activeSubjectId !== targetSubjectId) {
      setActiveSubjectId(targetSubjectId);
      return;
    }
    if (!graph || graph.subject?.id !== targetSubjectId) return;
    const urgent = pickMostUrgentNode(graph.nodes || []);
    if (urgent) {
      setSelectedNodeId(urgent.id);
    }
    focusDueKeepSubjectRef.current = false;
    setFocusDuePending(false);
  }, [focusDuePending, subjects, activeSubjectId, graph]);

  const handleFitView = useCallback(() => {
    if (!graph?.nodes?.length) { setZoom(1); setPan({ x: 0, y: 0 }); return; }
    const fit = computeFitTransform(bounds);
    setZoom(fit.zoom);
    setPan(fit.pan);
  }, [graph, bounds]);

  const centerNodeInViewport = useCallback((nodeId: number, verticalRatio = 0.5) => {
    const pos = positions.get(nodeId);
    if (!pos) return;
    setPan({
      x: Math.round(VIEW_W / 2 - pos.x * zoom),
      y: Math.round(VIEW_H * verticalRatio - pos.y * zoom),
    });
  }, [positions, zoom]);

  const selectedNode = useMemo<StudyGraphNode | null>(
    () => (graph?.nodes || []).find((n) => n.id === selectedNodeId) || null,
    [graph, selectedNodeId],
  );

  const selectedNodeEdges = useMemo<NamedStudyGraphEdge[]>(() => {
    if (!selectedNode || !graph?.edges) return [];
    const byId = new Map((graph.nodes || []).map((n) => [n.id, n]));
    return graph.edges
      .filter((e) => e.fromId === selectedNode.id || e.toId === selectedNode.id)
      .map((e) => ({
        ...e,
        fromName: byId.get(e.fromId)?.name || `#${e.fromId}`,
        toName: byId.get(e.toId)?.name || `#${e.toId}`,
      }));
  }, [graph, selectedNode]);

  const dueNodes = useMemo<StudyGraphNode[]>(() => (
    [...(graph?.nodes || [])].sort((a, b) => (a.retention ?? 0) - (b.retention ?? 0)).slice(0, 8)
  ), [graph]);

  const runAction = async <T,>(fn: () => Promise<T>, fallbackErr: string): Promise<T | false> => {
    try {
      return await fn();
    } catch (err: unknown) {
      setErrorMsg(getErrorMessage(err, fallbackErr));
      return false;
    }
  };

  const handleSubmitSubject = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (!subjectDraft?.name?.trim() || savingSubject) return;
    setSavingSubject(true);
    await runAction(async () => {
      const payload: { id?: number; name: string; description: string } = {
        name: subjectDraft.name.trim(),
        description: String(subjectDraft.description || '').trim(),
      };
      if (subjectDraft.id != null) payload.id = subjectDraft.id;
      const saved = await aiApi.saveSubject<StudySubject>(payload);
      setSubjectDraft(null);
      await loadSubjects();
      setActiveSubjectId(saved.id);
      if (payload.id != null) await loadGraph(saved.id);
      invalidateGraphQueries();
      notify(payload.id != null ? `学科「${saved.name}」已更新` : `已创建学科「${saved.name}」`, 'success');
    }, '保存学科失败');
    setSavingSubject(false);
  };

  const handleConfirmDeleteSubject = async (): Promise<void> => {
    if (!subjectToDelete) return;
    await runAction(async () => {
      await aiApi.deleteSubject(subjectToDelete.id);
      if (activeSubjectId === subjectToDelete.id) setGraph(null);
      setSubjectToDelete(null);
      setSelectedNodeId(null);
      await loadSubjects();
      invalidateGraphQueries();
      notify('学科已删除', 'success');
    }, '删除学科失败');
  };

  const handleSubmitGenerate = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (generating) return;
    const creatingNew = !activeSubjectId || genTargetSubjectId === 'new';
    if (creatingNew && !genNewSubjectName.trim()) { setErrorMsg('请输入新学科名称'); return; }
    setGenerating(true);
    setErrorMsg('');
    await runAction(async () => {
      let targetSid = activeSubjectId;
      if (creatingNew) {
        const created = await aiApi.saveSubject<StudySubject>({
          name: genNewSubjectName.trim(),
          description: '',
        });
        targetSid = created.id;
        setActiveSubjectId(targetSid);
      }
      if (targetSid == null) return;
      const res = await aiApi.generateStudyGraph<GenerateGraphResponse>({
        subjectId: targetSid,
        topic: genTopic.trim(),
        folderId: genFolderId === '' ? null : Number(genFolderId),
      });
      setGraph(res.graph);
      prevFittedSubjectRef.current = null;
      setShowGenerate(false);
      setGenTopic('');
      setGenNewSubjectName('');
      await loadSubjects();
      invalidateGraphQueries();
      notify(`已生成 ${res.createdNodeCount} 个知识点（${res.modelName}）`, 'success');
    }, '生成知识图谱失败');
    setGenerating(false);
  };

  const handleSubmitNode = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (!activeSubjectId || !nodeDraft.name.trim() || savingNode) return;
    setSavingNode(true);
    await runAction(async () => {
      await aiApi.saveGraphNode({
        subjectId: activeSubjectId,
        name: nodeDraft.name.trim(),
        summary: nodeDraft.summary.trim(),
        parentId: nodeDraft.parentId ? Number(nodeDraft.parentId) : null,
      });
      setNodeDraft({ name: '', summary: '', parentId: '' });
      setNodeSheetOpen(false);
      await Promise.all([loadGraph(activeSubjectId), loadSubjects()]);
      invalidateGraphQueries();
      notify('知识节点已添加', 'success');
    }, '添加节点失败');
    setSavingNode(false);
  };

  const handleSaveNodeEdit = async (editingNode: EditingGraphNode): Promise<boolean> => {
    if (!editingNode?.name?.trim() || !activeSubjectId) return false;
    const res = await runAction(async () => {
      await aiApi.saveGraphNode({
        id: editingNode.id,
        subjectId: activeSubjectId,
        name: editingNode.name.trim(),
        summary: editingNode.summary.trim(),
        parentId: editingNode.parentId ?? null,
      });
      await loadGraph(activeSubjectId);
      invalidateGraphQueries();
      notify('知识点已更新', 'success');
      return true;
    }, '更新节点失败');
    return Boolean(res);
  };

  const handleConfirmDeleteNode = async (): Promise<void> => {
    if (!nodeToDelete) return;
    await runAction(async () => {
      await aiApi.deleteGraphNode(nodeToDelete.id);
      setNodeToDelete(null);
      setSelectedNodeId(null);
      await Promise.all([loadGraph(activeSubjectId), loadSubjects()]);
      invalidateGraphQueries();
      notify('知识点已删除', 'success');
    }, '删除节点失败');
  };

  const handleAddEdge = async (fromId: number, toId: number, relation: string): Promise<boolean> => {
    if (!activeSubjectId) return false;
    const res = await runAction(async () => {
      await aiApi.saveGraphEdge({ subjectId: activeSubjectId, fromId, toId, relation });
      await loadGraph(activeSubjectId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiSubjects });
      notify('知识连边已建立', 'success');
      return true;
    }, '建立连边失败');
    return Boolean(res);
  };

  const handleDeleteEdge = async (edgeId: number): Promise<void> => {
    await runAction(async () => {
      await aiApi.deleteGraphEdge(edgeId);
      await loadGraph(activeSubjectId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiSubjects });
      notify('连边已移除', 'info');
    }, '移除连边失败');
  };

  const handleToggleLinkQuestion = async (questionId: number, currentlyLinked: boolean): Promise<void> => {
    if (!selectedNode) return;
    await runAction(async () => {
      await aiApi.linkQuestionNode({ questionId, nodeId: selectedNode.id, unlink: currentlyLinked });
      await loadGraph(activeSubjectId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiStudyGraph });
      notify(currentlyLinked ? '已解绑该题目' : '已关联到该知识点', 'success');
    }, '更新关联失败');
  };

  const handleReviewNode = async (nodeId: number, quality: ReviewQuality): Promise<void> => {
    await runAction(async () => {
      await aiApi.reviewGraphNode(nodeId, quality);
      const refreshed = await loadGraph(activeSubjectId);
      invalidateGraphQueries();
      if (autoNextDue && selectedNodeId === nodeId && refreshed?.nodes && refreshed.nodes.length > 1) {
        const nextDue = [...refreshed.nodes]
          .filter((n) => n.id !== nodeId)
          .sort((a, b) => (a.retention ?? 0) - (b.retention ?? 0))[0];
        if (nextDue) {
          setSelectedNodeId(nextDue.id);
          notify(`已打卡，自动切至下一到期节点「${nextDue.name}」`, 'success');
          return;
        }
      }
      notify('已按艾宾浩斯遗忘曲线更新记忆留存率', 'success');
    }, '打卡失败');
  };

  return {
    subjects, activeSubjectId, setActiveSubjectId, graph, folders,
    selectedNodeId, setSelectedNodeId, selectedNode, selectedNodeEdges, dueNodes,
    autoNextDue, setAutoNextDue, zoom, setZoom, pan, setPan, positions,
    errorMsg, setErrorMsg, subjectDraft, setSubjectDraft, savingSubject,
    showGenerate, setShowGenerate, genTargetSubjectId, setGenTargetSubjectId,
    genNewSubjectName, setGenNewSubjectName, genTopic, setGenTopic,
    genFolderId, setGenFolderId, generating,
    nodeSheetOpen, setNodeSheetOpen, nodeDraft, setNodeDraft, savingNode,
    subjectToDelete, setSubjectToDelete, nodeToDelete, setNodeToDelete,
    applyRouteState, handleFitView, centerNodeInViewport,
    handleSubmitSubject, handleConfirmDeleteSubject, handleSubmitGenerate,
    handleSubmitNode, handleSaveNodeEdit, handleConfirmDeleteNode,
    handleAddEdge, handleDeleteEdge, handleToggleLinkQuestion, handleReviewNode,
  };
}
