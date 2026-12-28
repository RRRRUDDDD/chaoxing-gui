import { useEffect, useRef, useState } from 'react';
import { useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { BrainCircuit, Plus, Sparkles } from 'lucide-react';
import { Button, EmptyState, ResponsiveSheet } from '../../components/ui';
import { useIsMobileSheet } from '../../hooks';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { FsrsReviewPanel } from './FsrsReviewPanel';
import { GraphCanvas } from './GraphCanvas';
import { GraphModals } from './GraphModals';
import { GraphOutlineReview } from './GraphOutlineReview';
import { StudyGraphDesktopHeader, StudyGraphMobileBar } from './StudyGraphTopBar';
import { SubjectSidebarList } from './SubjectSidebarList';
import { useStudyGraphState } from './useStudyGraphState';

function RouterBridge({ navRef, onRouteState }) {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);
  useEffect(() => {
    if (location.state) onRouteState(location.state);
  }, [location.state, onRouteState]);
  return null;
}

export function StudyGraphPage({
  embedded = false,
  workspaceStats,
  onSwitchTab,
  intent,
  onStatsChanged,
  onNavigate,
  onAskTutor,
  onToast,
}) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);
  const isMobileSheet = useIsMobileSheet();
  const openCopilot = useUiStore((s) => s.openCopilot);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [viewMode, setViewMode] = useState(() => (isMobileSheet ? 'outline' : 'graph'));
  const [mobileSubjectSheetOpen, setMobileSubjectSheetOpen] = useState(false);
  const [mobileNodeSnap, setMobileNodeSnap] = useState(0.55);

  const g = useStudyGraphState({ intent, onStatsChanged, onToast });

  const handleSelectNode = (nodeId) => {
    g.setSelectedNodeId(nodeId);
    if (isMobileSheet && viewMode === 'graph') {
      setMobileNodeSnap(0.55);
      g.centerNodeInViewport(nodeId, 0.225);
    }
  };

  const handleFocusFromSidebar = (nodeId) => {
    g.setSelectedNodeId(nodeId);
    g.centerNodeInViewport(nodeId, isMobileSheet && viewMode === 'graph' ? 0.225 : 0.5);
    setMobileSubjectSheetOpen(false);
  };

  const handleAskTutor = (payload) => {
    if (onAskTutor) {
      onAskTutor({
        contextBadge: `知识点 · ${g.graph?.subject?.name || ''}`,
        contextTitle: payload.label,
        subjectId: g.activeSubjectId,
        autoSend: true,
        prompt: payload.prompt,
      });
    } else {
      openCopilot({ sourceChip: { id: payload.id, type: 'graph', label: payload.label }, prompt: payload.prompt });
    }
  };

  const handlePracticeLinked = (node) => {
    const qIds = (node.questions || []).map((q) => q.id);
    if (!qIds.length) return;
    const state = { linkedQuestionIds: qIds, nodeName: node.name, mode: 'smart' };
    if (onSwitchTab) onSwitchTab('practice', state);
    else if (navRef.current) navRef.current('/companion/practice', { state });
    else onNavigate?.('practice', state);
  };

  const activeSubjectLabel = g.graph?.subject?.name
    || g.subjects.find((s) => s.id === g.activeSubjectId)?.name
    || '选择学科';

  const sidebarProps = {
    subjects: g.subjects,
    activeSubjectId: g.activeSubjectId,
    dueNodes: g.dueNodes,
    selectedNodeId: g.selectedNodeId,
    onSelectSubject: (sid) => { g.setActiveSubjectId(sid); g.setSelectedNodeId(null); setMobileSubjectSheetOpen(false); },
    onCreateSubject: () => { setMobileSubjectSheetOpen(false); g.setSubjectDraft({ name: '', description: '' }); },
    onEditSubject: (subj) => { setMobileSubjectSheetOpen(false); g.setSubjectDraft({ id: subj.id, name: subj.name, description: subj.description || '' }); },
    onDeleteSubject: (subj) => { setMobileSubjectSheetOpen(false); g.setSubjectToDelete(subj); },
    onFocusNode: handleFocusFromSidebar,
  };

  const reviewPanelElement = g.selectedNode && g.graph && (
    <FsrsReviewPanel
      key={g.selectedNode.id}
      subjectName={g.graph.subject.name}
      activeSubjectId={g.activeSubjectId}
      allNodes={g.graph.nodes}
      selectedNode={g.selectedNode}
      selectedNodeEdges={g.selectedNodeEdges}
      autoNextDue={g.autoNextDue}
      onAutoNextDueChange={g.setAutoNextDue}
      onAskTutor={handleAskTutor}
      onPracticeLinked={handlePracticeLinked}
      onSaveNodeEdit={g.handleSaveNodeEdit}
      onRequestDeleteNode={g.setNodeToDelete}
      onClose={() => g.setSelectedNodeId(null)}
      onReviewNode={(quality) => g.handleReviewNode(g.selectedNode.id, quality)}
      onAddEdge={g.handleAddEdge}
      onDeleteEdge={g.handleDeleteEdge}
      onToggleLinkQuestion={g.handleToggleLinkQuestion}
    />
  );

  return (
    <div
      className={cn(
        embedded
          ? 'flex h-full min-h-0 flex-1 flex-col gap-3 overflow-hidden p-3 sm:p-4'
          : 'space-y-4',
      )}
    >
      {inRouter && <RouterBridge navRef={navRef} onRouteState={g.applyRouteState} />}

      {g.errorMsg && (
        <div role="alert" className="flex shrink-0 items-center justify-between rounded-[16px] bg-error-container px-4 py-2.5 text-xs text-on-error-container">
          <span>{g.errorMsg}</span>
          <Button type="button" size="sm" variant="text" onClick={() => g.setErrorMsg('')}>关闭</Button>
        </div>
      )}

      <StudyGraphMobileBar
        activeSubjectLabel={activeSubjectLabel}
        viewMode={viewMode}
        onOpenSubjectSheet={() => setMobileSubjectSheetOpen(true)}
        onViewModeChange={setViewMode}
        onOpenGenerate={() => { g.setGenTargetSubjectId(g.activeSubjectId ? 'current' : 'new'); g.setShowGenerate(true); }}
      />

      <div
        className={cn(
          'flex flex-col lg:flex-row',
          embedded ? 'min-h-0 flex-1 gap-3 overflow-hidden' : 'gap-4 lg:items-start',
        )}
      >
        {sidebarOpen && (
          <aside
            className={cn(
              'hidden w-[232px] shrink-0 rounded-[16px] bg-app-card-tonal p-3 lg:block',
              embedded && 'min-h-0 overflow-y-auto',
            )}
          >
            <SubjectSidebarList {...sidebarProps} />
          </aside>
        )}

        <section
          className={cn(
            'min-w-0 flex-1',
            embedded ? 'flex min-h-0 flex-col gap-3 overflow-hidden' : 'space-y-3',
          )}
        >
          {!g.graph ? (
            <div className={cn('rounded-[16px] bg-app-card-tonal', embedded && 'flex flex-1 items-center justify-center')}>
              <EmptyState
                icon={BrainCircuit}
                title="选择或新建一个学科"
                description={
                  workspaceStats?.totalQuestions > 0
                    ? `题库已有 ${workspaceStats.totalQuestions} 道题目，可一键让 AI 生成交互知识图谱，并按艾宾浩斯遗忘曲线安排复习。`
                    : '可结合本地题库目录一键让 AI 生成交互知识图谱，并按艾宾浩斯遗忘曲线科学安排复习。'
                }
                action={(
                  <Button size="sm" variant="filled" onClick={() => { g.setGenTargetSubjectId('new'); g.setShowGenerate(true); }}>
                    <Sparkles className="h-4 w-4" aria-hidden="true" />
                    AI 一键建学科并生成图谱
                  </Button>
                )}
                secondaryAction={(
                  <Button size="sm" variant="tonal" onClick={() => g.setSubjectDraft({ name: '', description: '' })}>
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    手动新建学科
                  </Button>
                )}
              />
            </div>
          ) : (
            <div className={cn(embedded ? 'flex min-h-0 flex-1 flex-col gap-3 overflow-hidden' : 'space-y-3')}>
              <StudyGraphDesktopHeader
                subject={g.graph.subject}
                sidebarOpen={sidebarOpen}
                viewMode={viewMode}
                onToggleSidebar={() => setSidebarOpen((v) => !v)}
                onViewModeChange={setViewMode}
                onOpenGenerate={() => { g.setGenTargetSubjectId('current'); g.setShowGenerate(true); }}
                onOpenAddNode={() => { g.setNodeDraft({ name: '', summary: '', parentId: '' }); g.setNodeSheetOpen(true); }}
              />

              <div
                className={cn(
                  'flex flex-col xl:flex-row',
                  embedded ? 'min-h-0 flex-1 gap-3 overflow-hidden' : 'gap-4 xl:items-start',
                )}
              >
                <div
                  className={cn(
                    'min-w-0 flex-1',
                    embedded && (viewMode === 'graph' ? 'flex min-h-0 flex-col overflow-hidden' : 'min-h-0 overflow-y-auto pr-0.5'),
                  )}
                >
                  {viewMode === 'graph' ? (
                    <GraphCanvas
                      nodes={g.graph.nodes}
                      edges={g.graph.edges}
                      positions={g.positions}
                      selectedNodeId={g.selectedNodeId}
                      zoom={g.zoom}
                      pan={g.pan}
                      onZoomChange={g.setZoom}
                      onPanChange={g.setPan}
                      onFitView={g.handleFitView}
                      onResetView={() => { g.setZoom(1); g.setPan({ x: 0, y: 0 }); }}
                      onSelectNode={handleSelectNode}
                      fillHeight={embedded}
                    />
                  ) : (
                    <GraphOutlineReview
                      nodes={g.graph.nodes}
                      selectedNodeId={g.selectedNodeId}
                      focusMode={viewMode === 'focus'}
                      onEnterFocus={() => setViewMode('focus')}
                      onExitFocus={() => setViewMode('outline')}
                      onSelectNode={handleSelectNode}
                      onReviewNode={g.handleReviewNode}
                      onPracticeLinked={handlePracticeLinked}
                    />
                  )}
                </div>

                {!isMobileSheet && reviewPanelElement && (
                  <div
                    className={cn(
                      'w-full shrink-0 xl:w-[340px]',
                      embedded && 'xl:min-h-0 xl:overflow-y-auto',
                    )}
                  >
                    {reviewPanelElement}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {isMobileSheet && (
        <ResponsiveSheet
          open={Boolean(g.selectedNode && viewMode !== 'focus')}
          onOpenChange={(open) => { if (!open) g.setSelectedNodeId(null); }}
          title={g.selectedNode?.name || '知识点详情'}
          snapPoints={[0.55, 0.92]}
          activeSnapPoint={mobileNodeSnap}
          setActiveSnapPoint={setMobileNodeSnap}
        >
          {reviewPanelElement}
        </ResponsiveSheet>
      )}

      <ResponsiveSheet open={mobileSubjectSheetOpen} onOpenChange={setMobileSubjectSheetOpen} title="学习学科管理" desktopVariant="side" desktopSize="sm" snapPoints={[0.7, 0.92]}>
        <SubjectSidebarList {...sidebarProps} />
      </ResponsiveSheet>

      <GraphModals
        subjectDraft={g.subjectDraft}
        savingSubject={g.savingSubject}
        onSubjectDraftChange={g.setSubjectDraft}
        onCloseSubjectSheet={() => g.setSubjectDraft(null)}
        onSubmitSubject={g.handleSubmitSubject}
        showGenerate={g.showGenerate}
        onCloseGenerate={() => g.setShowGenerate(false)}
        activeSubjectId={g.activeSubjectId}
        currentSubjectName={g.graph?.subject?.name}
        genTargetSubjectId={g.genTargetSubjectId}
        onGenTargetSubjectIdChange={g.setGenTargetSubjectId}
        genNewSubjectName={g.genNewSubjectName}
        onGenNewSubjectNameChange={g.setGenNewSubjectName}
        genTopic={g.genTopic}
        onGenTopicChange={g.setGenTopic}
        genFolderId={g.genFolderId}
        onGenFolderIdChange={g.setGenFolderId}
        folders={g.folders}
        generating={g.generating}
        onSubmitGenerate={g.handleSubmitGenerate}
        nodeSheetOpen={g.nodeSheetOpen}
        nodeDraft={g.nodeDraft}
        nodes={g.graph?.nodes || []}
        savingNode={g.savingNode}
        onNodeDraftChange={g.setNodeDraft}
        onCloseNodeSheet={() => g.setNodeSheetOpen(false)}
        onSubmitNode={g.handleSubmitNode}
        subjectToDelete={g.subjectToDelete}
        onCancelDeleteSubject={() => g.setSubjectToDelete(null)}
        onConfirmDeleteSubject={g.handleConfirmDeleteSubject}
        nodeToDelete={g.nodeToDelete}
        onCancelDeleteNode={() => g.setNodeToDelete(null)}
        onConfirmDeleteNode={g.handleConfirmDeleteNode}
      />
    </div>
  );
}

export default StudyGraphPage;
