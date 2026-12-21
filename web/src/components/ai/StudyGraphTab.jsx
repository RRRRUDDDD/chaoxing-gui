import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Button from '../ui/Button';
import Input from '../ui/Input';
import { aiApi } from '../../api/aiApi';
import { EmptyState } from './aiShared';
import { BrainCircuit, List, Network, Plus, Search, Sparkles, Trash2 } from 'lucide-react';
import { MASTERY_STYLES, VIEW_H, VIEW_W, computeFitTransform, layoutNodes } from './study-graph/layout';
import GraphCanvas from './study-graph/GraphCanvas';
import FsrsReviewPanel from './study-graph/FsrsReviewPanel';
import GraphModals, { AddNodeInlineForm, AddSubjectInlineForm } from './study-graph/GraphModals';

export default function StudyGraphTab({
  isActive = true,
  intent,
  dataVersion = 0,
  onStatsChanged,
  onAskTutor,
  onToast,
}) {
  const [subjects, setSubjects] = useState([]);
  const [activeSubjectId, setActiveSubjectId] = useState(null);
  const [graph, setGraph] = useState(null);
  const [folders, setFolders] = useState([]);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [viewMode, setViewMode] = useState('graph'); // 'graph' | 'list'
  const [nodeSearch, setNodeSearch] = useState('');
  const [autoNextDue, setAutoNextDue] = useState(true);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });

  // Forms / dialogs
  const [newSubjectName, setNewSubjectName] = useState('');
  const [newSubjectDesc, setNewSubjectDesc] = useState('');
  const [showAddSubject, setShowAddSubject] = useState(false);

  const [showGenerate, setShowGenerate] = useState(false);
  const [genTargetSubjectId, setGenTargetSubjectId] = useState('current');
  const [genNewSubjectName, setGenNewSubjectName] = useState('');
  const [genTopic, setGenTopic] = useState('');
  const [genFolderId, setGenFolderId] = useState('');
  const [generating, setGenerating] = useState(false);

  const [showNodeForm, setShowNodeForm] = useState(false);
  const [nodeDraft, setNodeDraft] = useState({ name: '', summary: '', parentId: '' });

  const [subjectToDelete, setSubjectToDelete] = useState(null);
  const [nodeToDelete, setNodeToDelete] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');

  const handledIntentRef = useRef(null);
  const syncedVerRef = useRef(dataVersion);
  const activeSubjectIdRef = useRef(activeSubjectId);
  useEffect(() => {
    activeSubjectIdRef.current = activeSubjectId;
  }, [activeSubjectId]);

  // React to navigation intent from QuestionBank ("生成图谱")
  useEffect(() => {
    if (!intent?._ts || handledIntentRef.current === intent._ts) return undefined;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || handledIntentRef.current === intent._ts) return;
      handledIntentRef.current = intent._ts;
      if (intent.openGenerate) {
        if (intent.folderId !== undefined && intent.folderId !== null) {
          setGenFolderId(String(intent.folderId));
        }
        if (!activeSubjectIdRef.current) {
          setGenTargetSubjectId('new');
          setGenNewSubjectName(intent.folderName || '');
        } else {
          setGenTargetSubjectId('current');
          if (intent.folderName) setGenNewSubjectName(intent.folderName);
        }
        setShowGenerate(true);
      }
    });
    return () => { cancelled = true; };
  }, [intent]);

  const loadSubjects = useCallback(async () => {
    const [subRes, foldRes] = await Promise.all([aiApi.listSubjects(), aiApi.listFolders()]);
    const list = subRes.items || [];
    setSubjects(list);
    setFolders(foldRes.items || []);
    setActiveSubjectId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? null));
    return list;
  }, []);

  const loadGraph = useCallback(async (sid) => {
    if (!sid) { setGraph(null); return null; }
    try {
      const data = await aiApi.getStudyGraph(sid);
      setGraph(data);
      return data;
    } catch (err) {
      setErrorMsg(err.message);
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([aiApi.listSubjects(), aiApi.listFolders()])
      .then(([subRes, foldRes]) => {
        if (cancelled) return;
        const list = subRes.items || [];
        setSubjects(list);
        setFolders(foldRes.items || []);
        setActiveSubjectId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? null));
      })
      .catch((err) => { if (!cancelled) setErrorMsg(err.message); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (isActive && dataVersion !== syncedVerRef.current) {
      syncedVerRef.current = dataVersion;
      aiApi.listFolders().then((res) => setFolders(res.items || [])).catch(() => {});
    }
  }, [isActive, dataVersion]);

  useEffect(() => {
    if (!activeSubjectId) return undefined;
    let cancelled = false;
    aiApi.getStudyGraph(activeSubjectId)
      .then((data) => { if (!cancelled) setGraph(data); })
      .catch((err) => { if (!cancelled) setErrorMsg(err.message); });
    return () => { cancelled = true; };
  }, [activeSubjectId]);

  const { positions, bounds } = useMemo(() => layoutNodes(graph?.nodes || []), [graph]);

  const prevGraphSubject = useRef(null);
  useEffect(() => {
    if (!graph?.nodes?.length) return;
    if (prevGraphSubject.current !== graph.subject?.id) {
      prevGraphSubject.current = graph.subject?.id;
      const fit = computeFitTransform(bounds);
      setZoom(fit.zoom);
      setPan(fit.pan);
    }
  }, [graph, bounds]);

  const handleFitView = useCallback(() => {
    if (!graph?.nodes?.length) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    const fit = computeFitTransform(bounds);
    setZoom(fit.zoom);
    setPan(fit.pan);
  }, [graph, bounds]);

  const selectedNode = useMemo(
    () => (graph?.nodes || []).find((n) => n.id === selectedNodeId) || null,
    [graph, selectedNodeId]
  );

  const selectedNodeEdges = useMemo(() => {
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

  const dueNodes = useMemo(() => {
    return [...(graph?.nodes || [])]
      .sort((a, b) => (a.retention ?? 0) - (b.retention ?? 0))
      .slice(0, 8);
  }, [graph]);

  const filteredListNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase();
    const list = graph?.nodes || [];
    if (!q) return list;
    return list.filter(
      (n) => n.name.toLowerCase().includes(q) || (n.summary || '').toLowerCase().includes(q)
    );
  }, [graph, nodeSearch]);

  const focusNode = useCallback((nodeId) => {
    setSelectedNodeId(nodeId);
    const pos = positions.get(nodeId);
    if (pos) {
      setPan({
        x: Math.round(VIEW_W / 2 - pos.x * zoom),
        y: Math.round(VIEW_H / 2 - pos.y * zoom),
      });
    }
  }, [positions, zoom]);

  const handleCreateSubject = async (e) => {
    e.preventDefault();
    if (!newSubjectName.trim()) return;
    try {
      const created = await aiApi.saveSubject({ name: newSubjectName.trim(), description: newSubjectDesc.trim() });
      setNewSubjectName('');
      setNewSubjectDesc('');
      setShowAddSubject(false);
      await loadSubjects();
      setActiveSubjectId(created.id);
      onStatsChanged?.();
      onToast?.(`已创建学科「${created.name}」`, 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleConfirmDeleteSubject = async () => {
    if (!subjectToDelete) return;
    try {
      await aiApi.deleteSubject(subjectToDelete.id);
      if (activeSubjectId === subjectToDelete.id) setGraph(null);
      setSubjectToDelete(null);
      setSelectedNodeId(null);
      await loadSubjects();
      onStatsChanged?.();
      onToast?.('学科已删除', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleGenerate = async (e) => {
    e.preventDefault();
    if (generating) return;
    const creatingNew = !activeSubjectId || genTargetSubjectId === 'new';
    if (creatingNew && !genNewSubjectName.trim()) {
      setErrorMsg('请输入新学科名称');
      return;
    }
    setGenerating(true);
    setErrorMsg('');
    try {
      let targetSid = activeSubjectId;
      if (creatingNew) {
        const created = await aiApi.saveSubject({ name: genNewSubjectName.trim(), description: '' });
        targetSid = created.id;
        setActiveSubjectId(targetSid);
      }
      const res = await aiApi.generateStudyGraph({
        subjectId: targetSid,
        topic: genTopic.trim(),
        folderId: genFolderId === '' ? null : Number(genFolderId),
      });
      setGraph(res.graph);
      prevGraphSubject.current = null;
      setShowGenerate(false);
      setGenTopic('');
      setGenNewSubjectName('');
      await loadSubjects();
      onStatsChanged?.();
      onToast?.(`AI 已生成 ${res.createdNodeCount} 个知识点（${res.modelName}）`, 'success');
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveNode = async (e) => {
    e.preventDefault();
    if (!activeSubjectId || !nodeDraft.name.trim()) return;
    try {
      await aiApi.saveGraphNode({
        subjectId: activeSubjectId,
        name: nodeDraft.name.trim(),
        summary: nodeDraft.summary.trim(),
        parentId: nodeDraft.parentId ? Number(nodeDraft.parentId) : null,
      });
      setNodeDraft({ name: '', summary: '', parentId: '' });
      setShowNodeForm(false);
      await Promise.all([loadGraph(activeSubjectId), loadSubjects()]);
      onStatsChanged?.();
      onToast?.('知识点已添加', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleSaveNodeEdit = async (editingNode) => {
    if (!editingNode || !editingNode.name.trim() || !activeSubjectId) return false;
    try {
      await aiApi.saveGraphNode({
        id: editingNode.id,
        subjectId: activeSubjectId,
        name: editingNode.name.trim(),
        summary: editingNode.summary.trim(),
        parentId: editingNode.parentId ?? null,
      });
      await loadGraph(activeSubjectId);
      onToast?.('知识点已更新', 'success');
      return true;
    } catch (err) {
      setErrorMsg(err.message);
      return false;
    }
  };

  const handleConfirmDeleteNode = async () => {
    if (!nodeToDelete) return;
    try {
      await aiApi.deleteGraphNode(nodeToDelete.id);
      setNodeToDelete(null);
      setSelectedNodeId(null);
      await Promise.all([loadGraph(activeSubjectId), loadSubjects()]);
      onStatsChanged?.();
      onToast?.('知识点已删除', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleAddEdge = async (fromId, toId, relation) => {
    if (!activeSubjectId) return false;
    try {
      await aiApi.saveGraphEdge({ subjectId: activeSubjectId, fromId, toId, relation });
      await loadGraph(activeSubjectId);
      onToast?.('知识连边已建立', 'success');
      return true;
    } catch (err) {
      setErrorMsg(err.message);
      return false;
    }
  };

  const handleDeleteEdge = async (edgeId) => {
    try {
      await aiApi.deleteGraphEdge(edgeId);
      await loadGraph(activeSubjectId);
      onToast?.('关系连边已移除', 'info');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleToggleLinkQuestion = async (questionId, currentlyLinked) => {
    if (!selectedNode) return;
    try {
      await aiApi.linkQuestionNode({
        questionId,
        nodeId: selectedNode.id,
        unlink: currentlyLinked,
      });
      await loadGraph(activeSubjectId);
      onToast?.(currentlyLinked ? '已移除题目关联' : '已将题目关联到该知识点', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  const handleReviewNode = async (quality) => {
    if (!selectedNode) return;
    const reviewedId = selectedNode.id;
    try {
      await aiApi.reviewGraphNode(reviewedId, quality);
      const refreshed = await loadGraph(activeSubjectId);
      if (autoNextDue && refreshed?.nodes?.length > 1) {
        const nextDue = [...refreshed.nodes]
          .filter((n) => n.id !== reviewedId)
          .sort((a, b) => (a.retention ?? 0) - (b.retention ?? 0))[0];
        if (nextDue) {
          setSelectedNodeId(nextDue.id);
          onToast?.(`已打卡，自动切至下一个待复习节点「${nextDue.name}」`, 'success');
          return;
        }
      }
      onToast?.('已按艾宾浩斯遗忘曲线更新记忆留存率', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    }
  };

  return (
    <div className="space-y-4">
      {errorMsg && (
        <div role="alert" className="flex items-center justify-between rounded-xl border border-danger/25 bg-danger/5 px-4 py-2.5 text-xs text-danger">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')} className="underline">关闭</button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* 左侧：学科列表 + 待复习快捷列表 */}
        <aside className="space-y-4 lg:col-span-3">
          <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3.5 shadow-card">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-semibold text-ink">学习学科</h3>
              <button
                type="button"
                onClick={() => setShowAddSubject((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand hover:bg-brand-soft"
              >
                <Plus className="h-3.5 w-3.5" />
                新建
              </button>
            </div>

            {showAddSubject && (
              <AddSubjectInlineForm
                name={newSubjectName}
                desc={newSubjectDesc}
                onNameChange={setNewSubjectName}
                onDescChange={setNewSubjectDesc}
                onCancel={() => setShowAddSubject(false)}
                onSubmit={handleCreateSubject}
              />
            )}

            {subjects.length === 0 ? (
              <p className="py-5 text-center text-xs text-faint">点击「新建」或「AI 一键生成」开始</p>
            ) : (
              <div className="space-y-1">
                {subjects.map((s) => (
                  <div
                    key={s.id}
                    className={`group flex items-center justify-between rounded-xl px-2.5 py-2 text-xs transition ${
                      activeSubjectId === s.id ? 'bg-brand-soft font-medium text-brand' : 'text-body hover:bg-soft hover:text-ink'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => { setActiveSubjectId(s.id); setSelectedNodeId(null); }}
                      className="min-w-0 flex-1 text-left"
                    >
                      <p className="truncate">{s.name}</p>
                      <p className="text-[10px] text-faint tnum">{s.nodeCount} 节点 · {s.edgeCount} 连边</p>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSubjectToDelete(s)}
                      title="删除学科"
                      className="hidden rounded p-1 text-faint hover:text-danger group-hover:inline-flex"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="border-t border-line pt-2.5">
              <p className="mb-1.5 text-[11px] font-medium text-faint">掌握度图例（遗忘曲线实时衰减）</p>
              <div className="grid grid-cols-2 gap-1.5 text-[11px]">
                {MASTERY_STYLES.map((m) => (
                  <div key={m.label} className="flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-full border" style={{ background: m.fill, borderColor: m.stroke }} />
                    <span className="text-body">{m.label}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {dueNodes.length > 0 && (
            <div className="space-y-2 rounded-xl border border-line bg-surface p-3.5 shadow-card">
              <div className="flex items-center justify-between px-1">
                <p className="text-xs font-semibold text-ink">优先复习节点</p>
                <span className="text-[10px] text-faint">按留存率排序</span>
              </div>
              <div className="space-y-1">
                {dueNodes.map((n) => {
                  const pct = Math.round((n.retention || 0) * 100);
                  const active = selectedNodeId === n.id;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => focusNode(n.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                        active ? 'bg-brand-soft font-medium text-brand' : 'text-body hover:bg-soft'
                      }`}
                    >
                      <span className="truncate">{n.name}</span>
                      <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium tnum ${pct < 50 ? 'bg-warning/15 text-warning-ink' : 'bg-soft text-faint'}`}>
                        {pct}%
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </aside>

        {/* 右侧：图谱主画布 + 侧边详情面板 */}
        <div className="lg:col-span-9">
          {!graph ? (
            <EmptyState
              icon={BrainCircuit}
              title="选择或新建一个学科"
              description="可结合本地题库一键让 AI 生成可视化知识图谱，并跟踪艾宾浩斯遗忘曲线进行科学复习。"
              action={(
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    size="sm"
                    onClick={() => {
                      setGenTargetSubjectId('new');
                      setShowGenerate(true);
                    }}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 一键建学科并生成图谱
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setShowAddSubject(true)}>
                    <Plus className="h-3.5 w-3.5" />
                    手动新建学科
                  </Button>
                </div>
              )}
            />
          ) : (
            <div className="space-y-3.5 rounded-xl border border-line bg-surface p-4 shadow-card">
              {/* 顶部工具栏 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-ink">{graph.subject.name} · 知识图谱</h2>
                  {graph.subject.description && <p className="text-xs text-faint">{graph.subject.description}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex rounded-lg border border-line bg-canvas p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setViewMode('graph')}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${viewMode === 'graph' ? 'bg-surface text-ink shadow-xs' : 'text-faint hover:text-ink'}`}
                    >
                      <Network className="h-3.5 w-3.5" />
                      图谱
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('list')}
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${viewMode === 'list' ? 'bg-surface text-ink shadow-xs' : 'text-faint hover:text-ink'}`}
                    >
                      <List className="h-3.5 w-3.5" />
                      列表
                    </button>
                  </div>

                  <Button
                    size="sm"
                    onClick={() => {
                      setGenTargetSubjectId('current');
                      setShowGenerate(true);
                    }}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 一键生成
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => setShowNodeForm((v) => !v)}>
                    <Plus className="h-3.5 w-3.5" />
                    添加节点
                  </Button>
                </div>
              </div>

              {showNodeForm && (
                <AddNodeInlineForm
                  draft={nodeDraft}
                  nodes={graph.nodes}
                  onDraftChange={setNodeDraft}
                  onSubmit={handleSaveNode}
                />
              )}

              <div className="grid gap-4 xl:grid-cols-12">
                <div className={selectedNode ? 'xl:col-span-7' : 'xl:col-span-12'}>
                  {viewMode === 'graph' ? (
                    <GraphCanvas
                      nodes={graph.nodes}
                      edges={graph.edges}
                      positions={positions}
                      selectedNodeId={selectedNodeId}
                      zoom={zoom}
                      pan={pan}
                      onZoomChange={setZoom}
                      onPanChange={setPan}
                      onFitView={handleFitView}
                      onResetView={() => { setZoom(1); setPan({ x: 0, y: 0 }); }}
                      onSelectNode={setSelectedNodeId}
                    />
                  ) : (
                    <div className="space-y-2.5">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                        <Input
                          value={nodeSearch}
                          onChange={(e) => setNodeSearch(e.target.value)}
                          placeholder="搜索知识点名称或概括..."
                          className="h-9 pl-8 text-xs"
                        />
                      </div>
                      <div className="max-h-[430px] divide-y divide-line overflow-y-auto rounded-xl border border-line">
                        {filteredListNodes.length === 0 ? (
                          <p className="py-10 text-center text-xs text-faint">暂无匹配的知识点</p>
                        ) : (
                          filteredListNodes.map((node) => {
                            const style = MASTERY_STYLES[node.mastery] || MASTERY_STYLES[0];
                            const pct = Math.round((node.retention || 0) * 100);
                            const active = selectedNodeId === node.id;
                            return (
                              <button
                                key={node.id}
                                type="button"
                                onClick={() => setSelectedNodeId(node.id)}
                                className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs transition ${
                                  active ? 'bg-brand-soft/60' : 'bg-surface hover:bg-soft/60'
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-2">
                                    <span className="font-semibold text-ink">{node.name}</span>
                                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${style.badge}`}>{style.label}</span>
                                  </div>
                                  {node.summary && <p className="mt-0.5 truncate text-faint">{node.summary}</p>}
                                </div>
                                <div className="shrink-0 text-right tnum">
                                  <p className="font-semibold text-ink">{pct}%</p>
                                  <p className="text-[10px] text-faint">阶段 {node.forgettingStage}/6</p>
                                </div>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {selectedNode && (
                  <FsrsReviewPanel
                    key={selectedNode.id}
                    subjectName={graph.subject.name}
                    activeSubjectId={activeSubjectId}
                    allNodes={graph.nodes}
                    selectedNode={selectedNode}
                    selectedNodeEdges={selectedNodeEdges}
                    autoNextDue={autoNextDue}
                    onAutoNextDueChange={setAutoNextDue}
                    onAskTutor={onAskTutor}
                    onSaveNodeEdit={handleSaveNodeEdit}
                    onRequestDeleteNode={setNodeToDelete}
                    onClose={() => setSelectedNodeId(null)}
                    onReviewNode={handleReviewNode}
                    onAddEdge={handleAddEdge}
                    onDeleteEdge={handleDeleteEdge}
                    onToggleLinkQuestion={handleToggleLinkQuestion}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      <GraphModals
        showGenerate={showGenerate}
        onCloseGenerate={() => setShowGenerate(false)}
        activeSubjectId={activeSubjectId}
        currentSubjectName={graph?.subject?.name}
        genTargetSubjectId={genTargetSubjectId}
        onGenTargetSubjectIdChange={setGenTargetSubjectId}
        genNewSubjectName={genNewSubjectName}
        onGenNewSubjectNameChange={setGenNewSubjectName}
        genTopic={genTopic}
        onGenTopicChange={setGenTopic}
        genFolderId={genFolderId}
        onGenFolderIdChange={setGenFolderId}
        folders={folders}
        generating={generating}
        onSubmitGenerate={handleGenerate}
        subjectToDelete={subjectToDelete}
        onCancelDeleteSubject={() => setSubjectToDelete(null)}
        onConfirmDeleteSubject={handleConfirmDeleteSubject}
        nodeToDelete={nodeToDelete}
        onCancelDeleteNode={() => setNodeToDelete(null)}
        onConfirmDeleteNode={handleConfirmDeleteNode}
      />
    </div>
  );
}
