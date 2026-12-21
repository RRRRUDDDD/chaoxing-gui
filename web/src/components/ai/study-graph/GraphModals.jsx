import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ConfirmDialog, ModalDialog } from '../aiShared';
import { Loader2, Sparkles } from 'lucide-react';

export function AddSubjectInlineForm({
  name,
  desc,
  onNameChange,
  onDescChange,
  onCancel,
  onSubmit,
}) {
  return (
    <form onSubmit={onSubmit} className="space-y-2 rounded-xl border border-line bg-canvas p-2.5">
      <Input
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
        placeholder="学科名称（如：高等数学）"
        className="h-8 text-xs"
        autoFocus
        required
      />
      <Input
        value={desc}
        onChange={(e) => onDescChange(e.target.value)}
        placeholder="简短说明（选填）"
        className="h-8 text-xs"
      />
      <div className="flex gap-1.5">
        <Button type="button" size="sm" variant="outline" className="flex-1" onClick={onCancel}>取消</Button>
        <Button type="submit" size="sm" className="flex-1">创建</Button>
      </div>
    </form>
  );
}

export function AddNodeInlineForm({
  draft,
  nodes,
  onDraftChange,
  onSubmit,
}) {
  return (
    <form onSubmit={onSubmit} className="grid gap-2 rounded-xl border border-line bg-canvas p-3 sm:grid-cols-12">
      <Input
        className="h-9 text-xs sm:col-span-3"
        placeholder="知识点名称"
        value={draft.name}
        onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
        required
      />
      <Input
        className="h-9 text-xs sm:col-span-4"
        placeholder="核心概括（选填）"
        value={draft.summary}
        onChange={(e) => onDraftChange({ ...draft, summary: e.target.value })}
      />
      <Select
        className="h-9 text-xs sm:col-span-3"
        value={draft.parentId}
        onChange={(e) => onDraftChange({ ...draft, parentId: e.target.value })}
      >
        <option value="">无父节点（顶层）</option>
        {nodes.map((n) => <option key={n.id} value={n.id}>父：{n.name}</option>)}
      </Select>
      <Button type="submit" size="sm" className="h-9 sm:col-span-2">保存节点</Button>
    </form>
  );
}

export default function GraphModals({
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
  folders,
  generating,
  onSubmitGenerate,
  subjectToDelete,
  onCancelDeleteSubject,
  onConfirmDeleteSubject,
  nodeToDelete,
  onCancelDeleteNode,
  onConfirmDeleteNode,
}) {
  return (
    <>
      <ModalDialog
        open={showGenerate}
        onClose={onCloseGenerate}
        title="AI 一键生成知识图谱"
        subtitle="基于课程大纲或本地题库自动抽取核心知识点与依赖关系"
        maxWidth="max-w-md"
      >
        <form onSubmit={onSubmitGenerate} className="space-y-3.5">
          {activeSubjectId && (
            <div className="space-y-1">
              <Label>生成目标学科</Label>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => onGenTargetSubjectIdChange('current')}
                  className={`rounded-lg border px-3 py-2 text-left font-medium transition ${
                    genTargetSubjectId === 'current'
                      ? 'border-brand bg-brand-soft text-brand'
                      : 'border-line bg-surface text-body hover:bg-soft'
                  }`}
                >
                  当前学科：{currentSubjectName || ''}
                </button>
                <button
                  type="button"
                  onClick={() => onGenTargetSubjectIdChange('new')}
                  className={`rounded-lg border px-3 py-2 text-left font-medium transition-colors ${
                    genTargetSubjectId === 'new'
                      ? 'border-brand bg-brand-soft text-brand'
                      : 'border-line bg-surface text-body hover:bg-soft'
                  }`}
                >
                  + 新建学科并生成
                </button>
              </div>
            </div>
          )}

          {(!activeSubjectId || genTargetSubjectId === 'new') && (
            <div className="space-y-1">
              <Label>新学科名称</Label>
              <Input
                value={genNewSubjectName}
                onChange={(e) => onGenNewSubjectNameChange(e.target.value)}
                placeholder="如：计算机网络 / 操作系统"
                required
              />
            </div>
          )}

          <div className="space-y-1">
            <Label>聚焦主题或课程章节大纲（选填）</Label>
            <Input
              value={genTopic}
              onChange={(e) => onGenTopicChange(e.target.value)}
              placeholder="如：极限与连续、导数应用..."
            />
          </div>
          <div className="space-y-1">
            <Label>结合本地题库文件夹（自动抽取考点并关联题目）</Label>
            <Select value={genFolderId} onChange={(e) => onGenFolderIdChange(e.target.value)}>
              <option value="">不关联特定题库文件夹（纯大纲生成）</option>
              {folders.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.questionCount} 题)</option>)}
            </Select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={onCloseGenerate}>取消</Button>
            <Button type="submit" size="sm" disabled={generating}>
              {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {generating ? 'AI 生成中...' : '开始生成'}
            </Button>
          </div>
        </form>
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(subjectToDelete)}
        title={`删除学科「${subjectToDelete?.name || ''}」`}
        description="将同时删除该学科下的所有知识节点与复习记录，此操作不可撤销。"
        confirmText="确认删除"
        destructive
        onCancel={onCancelDeleteSubject}
        onConfirm={() => void onConfirmDeleteSubject()}
      />

      <ConfirmDialog
        open={Boolean(nodeToDelete)}
        title={`删除知识点「${nodeToDelete?.name || ''}」`}
        description="确认删除此知识节点及其关联连边吗？关联的本地题库题目不会被删除。"
        confirmText="删除节点"
        destructive
        onCancel={onCancelDeleteNode}
        onConfirm={() => void onConfirmDeleteNode()}
      />
    </>
  );
}
