import { useId, type FormEvent } from 'react';
import { Sparkles } from 'lucide-react';
import {
  Button,
  ConfirmDialog,
  Input,
  Label,
  ResponsiveSheet,
  SegmentedButton,
  Select,
  Textarea,
} from '../../components/ui';
import type {
  GenerateTargetMode,
  NodeDraft,
  StudyGraphFolder,
  StudyGraphNode,
  StudySubject,
  SubjectDraft,
} from './types';

export interface GraphModalsProps {
  // Subject create / edit sheet
  subjectDraft: SubjectDraft | null;
  savingSubject?: boolean;
  onSubjectDraftChange?: (draft: SubjectDraft) => void;
  onCloseSubjectSheet?: () => void;
  onSubmitSubject: (e: FormEvent<HTMLFormElement>) => Promise<void> | void;
  // AI Generate sheet
  showGenerate: boolean;
  onCloseGenerate?: () => void;
  activeSubjectId: number | null;
  currentSubjectName?: string;
  genTargetSubjectId: GenerateTargetMode;
  onGenTargetSubjectIdChange?: (mode: GenerateTargetMode) => void;
  genNewSubjectName: string;
  onGenNewSubjectNameChange?: (name: string) => void;
  genTopic: string;
  onGenTopicChange?: (topic: string) => void;
  genFolderId: string;
  onGenFolderIdChange?: (folderId: string) => void;
  folders?: StudyGraphFolder[];
  generating?: boolean;
  onSubmitGenerate: (e: FormEvent<HTMLFormElement>) => Promise<void> | void;
  // Add node sheet
  nodeSheetOpen: boolean;
  nodeDraft: NodeDraft;
  nodes?: StudyGraphNode[];
  savingNode?: boolean;
  onNodeDraftChange?: (draft: NodeDraft) => void;
  onCloseNodeSheet?: () => void;
  onSubmitNode: (e: FormEvent<HTMLFormElement>) => Promise<void> | void;
  // Confirm deletions
  subjectToDelete: StudySubject | null;
  onCancelDeleteSubject?: () => void;
  onConfirmDeleteSubject?: () => Promise<void> | void;
  nodeToDelete: StudyGraphNode | null;
  onCancelDeleteNode?: () => void;
  onConfirmDeleteNode?: () => Promise<void> | void;
}

export function GraphModals({
  // Subject create / edit sheet
  subjectDraft,
  savingSubject = false,
  onSubjectDraftChange,
  onCloseSubjectSheet,
  onSubmitSubject,
  // AI Generate sheet
  showGenerate,
  onCloseGenerate,
  activeSubjectId,
  currentSubjectName,
  genTargetSubjectId,
  onGenTargetSubjectIdChange,
  genNewSubjectName,
  onGenNewSubjectNameChange,
  genTopic,
  onGenTopicChange,
  genFolderId,
  onGenFolderIdChange,
  folders = [],
  generating = false,
  onSubmitGenerate,
  // Add node sheet
  nodeSheetOpen,
  nodeDraft,
  nodes = [],
  savingNode = false,
  onNodeDraftChange,
  onCloseNodeSheet,
  onSubmitNode,
  // Confirm deletions
  subjectToDelete,
  onCancelDeleteSubject,
  onConfirmDeleteSubject,
  nodeToDelete,
  onCancelDeleteNode,
  onConfirmDeleteNode,
}: GraphModalsProps) {
  const subjNameId = useId();
  const subjDescId = useId();
  const genNewSubjId = useId();
  const genTopicId = useId();
  const genFolderFieldId = useId();
  const nodeNameId = useId();
  const nodeSummaryId = useId();
  const nodeParentFieldId = useId();

  return (
    <>
      {/* 新建 / 编辑学科弹窗（正式补齐 study.subjects.save 编辑能力） */}
      <ResponsiveSheet
        open={Boolean(subjectDraft)}
        onOpenChange={(open) => { if (!open) onCloseSubjectSheet?.(); }}
        title={subjectDraft?.id ? '编辑学科' : '新建学科'}
        description="按学科组织知识图谱节点与艾宾浩斯复习计划"
        desktopVariant="dialog"
        desktopSize="sm"
      >
        {subjectDraft && (
          <form onSubmit={onSubmitSubject} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={subjNameId}>学科名称</Label>
              <Input
                id={subjNameId}
                value={subjectDraft.name}
                onChange={(e) => onSubjectDraftChange?.({ ...subjectDraft, name: e.target.value })}
                placeholder="如：操作系统 / 高等数学"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={subjDescId}>学科说明（选填）</Label>
              <Textarea
                id={subjDescId}
                rows={2}
                value={subjectDraft.description}
                onChange={(e) => onSubjectDraftChange?.({ ...subjectDraft, description: e.target.value })}
                placeholder="课程范围、教材章节或考核重点..."
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="text" onClick={onCloseSubjectSheet}>取消</Button>
              <Button type="submit" size="sm" variant="filled" loading={savingSubject}>
                {subjectDraft.id ? '保存修改' : '创建学科'}
              </Button>
            </div>
          </form>
        )}
      </ResponsiveSheet>

      {/* AI 一键生成图谱弹窗 */}
      <ResponsiveSheet
        open={showGenerate}
        onOpenChange={(open) => { if (!open) onCloseGenerate?.(); }}
        title="AI 一键生成知识图谱"
        description="基于课程主题或绑定题库文件夹自动抽取知识点与关系连边"
        desktopVariant="dialog"
        desktopSize="md"
      >
        <form onSubmit={onSubmitGenerate} className="space-y-4">
          {activeSubjectId && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-on-surface-variant">生成目标学科</span>
              <SegmentedButton
                ariaLabel="生成目标学科"
                size="sm"
                fullWidth
                options={[
                  { value: 'current', label: `当前：${currentSubjectName || ''}` },
                  { value: 'new', label: '新建学科并生成' },
                ]}
                value={genTargetSubjectId}
                onChange={(next) => {
                  if (next === 'current' || next === 'new') {
                    onGenTargetSubjectIdChange?.(next);
                  }
                }}
              />
            </div>
          )}

          {(!activeSubjectId || genTargetSubjectId === 'new') && (
            <div className="space-y-1.5">
              <Label htmlFor={genNewSubjId}>新学科名称</Label>
              <Input
                id={genNewSubjId}
                value={genNewSubjectName}
                onChange={(e) => onGenNewSubjectNameChange?.(e.target.value)}
                placeholder="如：计算机网络 / 操作系统"
                required
              />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={genTopicId}>聚焦主题或章节大纲（选填）</Label>
            <Input
              id={genTopicId}
              value={genTopic}
              onChange={(e) => onGenTopicChange?.(e.target.value)}
              placeholder="如：进程调度、死锁、虚拟内存..."
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={genFolderFieldId}>绑定本地题库目录（自动抽取考点并关联题目）</Label>
            <Select
              id={genFolderFieldId}
              value={genFolderId}
              onChange={(e) => onGenFolderIdChange?.(e.target.value)}
            >
              <option value="">不绑定题库目录（纯主题大纲生成）</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>{f.name} ({f.questionCount} 题)</option>
              ))}
            </Select>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" size="sm" variant="text" onClick={onCloseGenerate}>取消</Button>
            <Button type="submit" size="sm" variant="filled" loading={generating}>
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              开始生成
            </Button>
          </div>
        </form>
      </ResponsiveSheet>

      {/* 新增知识点弹窗 */}
      <ResponsiveSheet
        open={nodeSheetOpen}
        onOpenChange={(open) => { if (!open) onCloseNodeSheet?.(); }}
        title="添加知识节点"
        description="新建知识点并指定上级父节点以自动排版层级"
        desktopVariant="dialog"
        desktopSize="sm"
      >
        <form onSubmit={onSubmitNode} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={nodeNameId}>知识点名称</Label>
            <Input
              id={nodeNameId}
              value={nodeDraft.name}
              onChange={(e) => onNodeDraftChange?.({ ...nodeDraft, name: e.target.value })}
              placeholder="如：分页存储管理"
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={nodeSummaryId}>核心概括（选填）</Label>
            <Textarea
              id={nodeSummaryId}
              rows={2}
              value={nodeDraft.summary}
              onChange={(e) => onNodeDraftChange?.({ ...nodeDraft, summary: e.target.value })}
              placeholder="简明记录考点定义或公式..."
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={nodeParentFieldId}>上级父节点（选填）</Label>
            <Select
              id={nodeParentFieldId}
              value={nodeDraft.parentId}
              onChange={(e) => onNodeDraftChange?.({ ...nodeDraft, parentId: e.target.value })}
            >
              <option value="">无父节点（顶层节点）</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>{n.name}</option>
              ))}
            </Select>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="text" onClick={onCloseNodeSheet}>取消</Button>
            <Button type="submit" size="sm" variant="filled" loading={savingNode}>保存节点</Button>
          </div>
        </form>
      </ResponsiveSheet>

      <ConfirmDialog
        open={Boolean(subjectToDelete)}
        title={`删除学科「${subjectToDelete?.name || ''}」`}
        message="将同时删除该学科下的所有知识节点与复习记录，此操作不可撤销。"
        confirmLabel="确认删除"
        variant="danger"
        onCancel={onCancelDeleteSubject}
        onConfirm={() => void onConfirmDeleteSubject?.()}
      />

      <ConfirmDialog
        open={Boolean(nodeToDelete)}
        title={`删除知识点「${nodeToDelete?.name || ''}」`}
        message="确认删除此知识节点及其关联连边吗？关联的本地题库题目不会被删除。"
        confirmLabel="删除节点"
        variant="danger"
        onCancel={onCancelDeleteNode}
        onConfirm={() => void onConfirmDeleteNode?.()}
      />
    </>
  );
}

export default GraphModals;
