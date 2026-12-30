import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useInRouterContext, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { AlertTriangle, ChevronDown, Database, FolderOpen, Loader2, Plus, Upload } from 'lucide-react';
import { Button, EmptyState, FilterChip, ResponsiveSheet } from '../../components/ui';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { CorrectionTriageView } from './CorrectionTriageView';
import { FolderTree, type FolderTreeProps } from './FolderTree';
import { ImportExportSheet } from './ImportExportSheet';
import { QuestionBankBulkBar, QuestionBankDialogs } from './QuestionBankDialogs';
import { QuestionBankToolbar } from './QuestionBankToolbar';
import { QuestionCard } from './QuestionCard';
import { QuestionEditorSheet } from './QuestionEditorSheet';
import {
  emptyQuestionForm,
  type QuestionBankAskTutorPayload,
  type QuestionBankIntent,
  type QuestionBankToastType,
  type QuestionBankWorkspaceStats,
} from './questionBankConstants';
import { useQuestionBankState } from './useQuestionBankState';

interface RouterBridgeProps {
  navRef: MutableRefObject<NavigateFunction | null>;
  onRouteState: (state: unknown) => void;
}

function RouterBridge({ navRef, onRouteState }: RouterBridgeProps) {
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

export interface QuestionBankAskTutorOptions {
  contextBadge: string;
  contextTitle: string;
  autoSend: boolean;
  prompt: string;
}

export interface QuestionBankPageProps {
  embedded?: boolean;
  workspaceStats?: QuestionBankWorkspaceStats;
  onSwitchTab?: (tab: string, state?: Record<string, unknown>) => void;
  intent?: QuestionBankIntent;
  pendingCount?: number;
  onStatsChanged?: () => void;
  onNavigate?: (tab: string, state?: Record<string, unknown>) => void;
  onAskTutor?: (options: QuestionBankAskTutorOptions) => void;
  onToast?: (message: string, type?: QuestionBankToastType) => void;
}

export function QuestionBankPage({
  embedded = false,
  workspaceStats,
  onSwitchTab,
  intent,
  pendingCount: externalPendingCount,
  onStatsChanged,
  onNavigate,
  onAskTutor,
  onToast,
}: QuestionBankPageProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const openCopilot = useUiStore((s) => s.openCopilot);
  const [mobileFolderSheetOpen, setMobileFolderSheetOpen] = useState(false);

  const bank = useQuestionBankState({ intent, externalPendingCount, workspaceStats, onStatsChanged, onToast });
  const allSelected =
    bank.visibleQuestions.length > 0 && bank.selectedIds.length === bank.visibleQuestions.length;

  const switchCompanionTab = (tab: string, state?: Record<string, unknown>, legacyTab?: string) => {
    if (onSwitchTab) onSwitchTab(tab, state);
    else if (navRef.current) navRef.current(`/companion/${tab}`, { state });
    else onNavigate?.(legacyTab || tab, state);
  };

  const askTutor = ({ id, type = 'question', label, prompt }: QuestionBankAskTutorPayload) => {
    if (onAskTutor) onAskTutor({ contextBadge: '题库讲解', contextTitle: label, autoSend: true, prompt });
    else openCopilot({ sourceChip: { id, type, label }, prompt });
  };

  const folderTreeProps: FolderTreeProps = {
    folders: bank.folders,
    activeFolderId: bank.activeFolderId,
    pendingCount: bank.effectivePendingCount,
    onSelectFolder: (fid) => {
      bank.setActiveFolderId(fid);
      bank.setTriageOpen(false);
      bank.setPage(1);
      setMobileFolderSheetOpen(false);
    },
    onCreateFolder: bank.handleCreateFolder,
    onRenameFolder: bank.handleRenameFolder,
    onRequestMoveFolder: (node) => {
      bank.setFolderToMove(node);
      bank.setMoveFolderTargetId(Number(node.parentId || 0));
    },
    onMoveFolderDirect: bank.handleMoveFolder,
    onRequestClearFolder: (node) => bank.setFolderToClear(node),
    onRequestDeleteFolder: (node) => {
      bank.setFolderToDelete(node);
      bank.setDeleteFolderWithQs(false);
    },
  };

  return (
    <div className={cn('w-full space-y-4 p-4 sm:p-5', embedded ? 'pb-16' : 'pb-20')}>
      {inRouter && <RouterBridge navRef={navRef} onRouteState={bank.applyRouteState} />}

      {bank.errorMsg && (
        <div role="alert" className="flex items-center justify-between rounded-[16px] bg-error-container px-4 py-2.5 text-xs text-on-error-container">
          <span>{bank.errorMsg}</span>
          <Button type="button" size="sm" variant="text" onClick={() => bank.setErrorMsg('')}>关闭</Button>
        </div>
      )}

      <div className="flex items-center gap-2 lg:hidden">
        <Button
          type="button"
          size="sm"
          variant="tonal"
          className="min-w-0 flex-1 justify-between rounded-[12px]"
          onClick={() => setMobileFolderSheetOpen(true)}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{bank.activeFolderLabel}</span>
            <span className="text-xs opacity-75 tnum">({bank.total})</span>
          </span>
          <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
        </Button>
        <FilterChip
          selected={bank.activeFolderId === -2}
          icon={<AlertTriangle className="h-3.5 w-3.5 text-warning" />}
          onClick={() => {
            bank.setActiveFolderId((prev) => (prev === -2 ? -1 : -2));
            bank.setTriageOpen(false);
            bank.setPage(1);
          }}
        >
          待修正 ({bank.effectivePendingCount})
        </FilterChip>
      </div>

      {bank.triageOpen ? (
        <CorrectionTriageView
          questions={bank.triageQuestions}
          onResolved={bank.refreshAll}
          onExit={() => bank.setTriageOpen(false)}
          onAskTutor={askTutor}
          onNotify={bank.notify}
        />
      ) : (
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
          <aside className="hidden w-[240px] shrink-0 rounded-[16px] bg-app-card-tonal p-3 lg:sticky lg:top-[68px] lg:block">
            <FolderTree {...folderTreeProps} />
          </aside>

          <section className="min-w-0 flex-1 space-y-3.5">
            <QuestionBankToolbar
              keywordInput={bank.keywordInput}
              onKeywordInputChange={bank.setKeywordInput}
              onClearKeyword={() => { bank.setKeywordInput(''); bank.setKeyword(''); bank.setPage(1); }}
              typeFilter={bank.typeFilter}
              onTypeFilterChange={(v) => { bank.setTypeFilter(v); bank.setPage(1); }}
              sourceFilter={bank.sourceFilter}
              onSourceFilterChange={(v) => { bank.setSourceFilter(v); bank.setPage(1); }}
              masteryFilter={bank.masteryFilter}
              onMasteryFilterChange={bank.setMasteryFilter}
              difficultyFilter={bank.difficultyFilter}
              onDifficultyFilterChange={bank.setDifficultyFilter}
              importanceFilter={bank.importanceFilter}
              onImportanceFilterChange={bank.setImportanceFilter}
              activeFilterCount={bank.activeFilterCount}
              onResetFilters={bank.resetFilters}
              activeFolderId={bank.activeFolderId}
              activeFolderLabel={bank.activeFolderLabel}
              total={bank.total}
              visibleCount={bank.visibleQuestions.length}
              rawCount={bank.questions.length}
              allSelected={allSelected}
              effectivePendingCount={bank.effectivePendingCount}
              onToggleSelectAll={() => bank.setSelectedIds(allSelected ? [] : bank.visibleQuestions.map((q) => q.id))}
              onAddQuestion={() => bank.setEditing(emptyQuestionForm(bank.activeFolderId >= 0 ? bank.activeFolderId : 0))}
              onOpenImport={() => bank.setShowImport(true)}
              onOpenTriage={() => { void bank.loadPendingSummary(); bank.setTriageOpen(true); }}
              onPracticeFolder={() => switchCompanionTab('practice', { folderId: bank.activeFolderId >= 0 ? bank.activeFolderId : -1, mode: bank.activeFolderId === -2 ? 'wrong' : 'smart' }, 'practice')}
              onGenerateGraph={() => switchCompanionTab('graph', { openGenerate: true, folderId: bank.activeFolderId, folderName: bank.activeFolderLabel }, 'study')}
            />

            {bank.loading ? (
              <div className="flex items-center justify-center rounded-[16px] bg-app-card-tonal py-16 text-xs text-on-surface-variant">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                正在加载题库...
              </div>
            ) : bank.visibleQuestions.length === 0 ? (
              <div className="rounded-[16px] bg-app-card-tonal">
                <EmptyState
                  icon={Database}
                  title="当前条件下暂无题目"
                  description="自动刷课查到的新题会自动沉淀到这里；你也可以手动新增或批量导入题目。"
                  action={(
                    <Button size="sm" onClick={() => bank.setEditing(emptyQuestionForm(bank.activeFolderId >= 0 ? bank.activeFolderId : 0))}>
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      新增题目
                    </Button>
                  )}
                  secondaryAction={(
                    <Button size="sm" variant="tonal" onClick={() => bank.setShowImport(true)}>
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      导入题库
                    </Button>
                  )}
                />
              </div>
            ) : (
              <div className="space-y-3">
                {bank.visibleQuestions.map((q) => (
                  <QuestionCard
                    key={q.id}
                    question={q}
                    checked={bank.selectedIds.includes(q.id)}
                    isInlineFixing={bank.inlineFixId === q.id}
                    inlineFixAnswer={bank.inlineFixAnswer}
                    inlineFixSaving={bank.inlineFixSaving}
                    onToggleSelect={(id) => bank.setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))}
                    onStartInlineFix={(item) => { bank.setInlineFixId(item.id); bank.setInlineFixAnswer(item.answer || ''); }}
                    onCancelInlineFix={() => bank.setInlineFixId(null)}
                    onInlineFixAnswerChange={bank.setInlineFixAnswer}
                    onSubmitInlineFix={bank.handleInlineFixSubmit}
                    onAskTutor={(item) => askTutor({
                      id: `bank-q-${item.id}`,
                      label: `题库 · ${item.question.slice(0, 18)}`,
                      prompt: `请详细讲解这道题并指出易错点：\n题目：${item.question}${item.options ? `\n选项：\n${item.options}` : ''}\n参考答案：${item.answer}`,
                    })}
                    onTogglePending={bank.handleTogglePending}
                    onEdit={(item) => bank.setEditing({ ...item })}
                    onDelete={(id) => bank.setIdsToDelete([id])}
                  />
                ))}
              </div>
            )}

            {bank.total > 30 && (
              <div className="flex items-center justify-between border-t border-outline-variant/60 pt-3 text-xs text-on-surface-variant">
                <span className="tnum">共 {bank.total} 题 · 第 {bank.page} / {Math.ceil(bank.total / 30)} 页</span>
                <div className="flex gap-2">
                  <Button size="sm" variant="outlined" disabled={bank.page <= 1} onClick={() => bank.setPage((p) => p - 1)}>上一页</Button>
                  <Button size="sm" variant="outlined" disabled={bank.page * 30 >= bank.total} onClick={() => bank.setPage((p) => p + 1)}>下一页</Button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      <ResponsiveSheet open={mobileFolderSheetOpen} onOpenChange={setMobileFolderSheetOpen} title="选择题库目录" desktopVariant="side" desktopSize="sm" snapPoints={[0.7, 0.92]}>
        <FolderTree {...folderTreeProps} />
      </ResponsiveSheet>

      <QuestionBankBulkBar
        selectedCount={bank.selectedIds.length}
        folders={bank.folders}
        moveTargetFolder={bank.moveTargetFolder}
        onMoveTargetChange={bank.setMoveTargetFolder}
        onBatchMove={() => void bank.handleBatchMove()}
        onBatchMarkPending={() => void bank.handleBatchMarkPending()}
        onRequestBatchDelete={() => bank.setIdsToDelete(bank.selectedIds)}
        onClearSelection={() => bank.setSelectedIds([])}
      />

      <QuestionEditorSheet editing={bank.editing} folders={bank.folders} saving={bank.saving} onChange={bank.setEditing} onClose={() => bank.setEditing(null)} onSave={bank.handleSaveQuestion} />
      <ImportExportSheet open={bank.showImport} targetFolderLabel={bank.activeFolderId >= 0 ? bank.activeFolderLabel : '默认文件夹'} importing={bank.importing} onClose={() => bank.setShowImport(false)} onImport={bank.handleImport} onExport={bank.handleExport} />

      <QuestionBankDialogs
        folders={bank.folders}
        idsToDelete={bank.idsToDelete}
        deleting={bank.deleting}
        onCancelDeleteQuestions={() => bank.setIdsToDelete(null)}
        onConfirmDeleteQuestions={bank.handleConfirmDeleteQuestions}
        folderToDelete={bank.folderToDelete}
        deleteFolderWithQs={bank.deleteFolderWithQs}
        onDeleteFolderWithQsChange={bank.setDeleteFolderWithQs}
        onCancelDeleteFolder={() => bank.setFolderToDelete(null)}
        onConfirmDeleteFolder={bank.handleDeleteFolder}
        folderToClear={bank.folderToClear}
        clearing={bank.clearing}
        onCancelClearFolder={() => bank.setFolderToClear(null)}
        onConfirmClearFolder={bank.handleClearFolder}
        folderToMove={bank.folderToMove}
        moveFolderTargetId={bank.moveFolderTargetId}
        movingFolder={bank.movingFolder}
        onMoveFolderTargetIdChange={bank.setMoveFolderTargetId}
        onCancelMoveFolder={() => bank.setFolderToMove(null)}
        onConfirmMoveFolder={() => {
          if (bank.folderToMove) {
            void bank.handleMoveFolder(bank.folderToMove.id, bank.moveFolderTargetId);
          }
        }}
      />
    </div>
  );
}

export default QuestionBankPage;
