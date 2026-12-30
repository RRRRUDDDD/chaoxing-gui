import { useId, useMemo } from 'react';
import { AlertTriangle, FolderInput, Trash2, X } from 'lucide-react';
import {
  Button,
  ConfirmDialog,
  Label,
  ResponsiveSheet,
  Select,
  Switch,
} from '../../components/ui';
import { getFolderDescendantIds, type QuestionFolder } from './questionBankConstants';

export interface QuestionBankBulkBarProps {
  selectedCount: number;
  folders?: QuestionFolder[];
  moveTargetFolder: string;
  onMoveTargetChange?: (folderId: string) => void;
  onBatchMove?: () => void;
  onBatchMarkPending?: () => void;
  onRequestBatchDelete?: () => void;
  onClearSelection?: () => void;
}

export function QuestionBankBulkBar({
  selectedCount,
  folders = [],
  moveTargetFolder,
  onMoveTargetChange,
  onBatchMove,
  onBatchMarkPending,
  onRequestBatchDelete,
  onClearSelection,
}: QuestionBankBulkBarProps) {
  if (!selectedCount) return null;

  return (
    <div
      role="region"
      aria-label="批量操作"
      className="fixed bottom-[calc(var(--app-bottom-dock-offset,76px)+10px)] left-1/2 z-30 flex w-[calc(100%-1.5rem)] max-w-2xl -translate-x-1/2 flex-wrap items-center justify-between gap-2 rounded-[20px] bg-inverse-surface px-4 py-2.5 text-xs text-inverse-on-surface shadow-md-3 min-[600px]:bottom-4 min-[600px]:rounded-full min-[600px]:py-2"
    >
      <div className="flex items-center gap-2">
        <span className="font-semibold tnum">已选 {selectedCount} 题</span>
        <button
          type="button"
          onClick={onClearSelection}
          aria-label="取消选择"
          className="inline-flex h-6 w-6 items-center justify-center rounded-full text-inverse-on-surface/80 hover:bg-inverse-on-surface/15"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Select
          aria-label="批量移动目标目录"
          value={moveTargetFolder}
          onChange={(e) => onMoveTargetChange?.(e.target.value)}
          className="h-8 w-32 rounded-full border-outline-variant/40 bg-app-canvas text-xs text-on-surface"
        >
          {folders.map((f) => (
            <option key={f.id} value={f.id}>{f.name}</option>
          ))}
        </Select>
        <Button type="button" size="sm" variant="tonal" className="h-8" onClick={onBatchMove}>
          <FolderInput className="h-3.5 w-3.5" aria-hidden="true" />
          移动
        </Button>
        <Button
          type="button"
          size="sm"
          variant="tonal"
          className="h-8 bg-warning-container text-on-warning-container"
          onClick={onBatchMarkPending}
        >
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          标错
        </Button>
        <Button
          type="button"
          size="sm"
          variant="error"
          className="h-8"
          onClick={onRequestBatchDelete}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          删除
        </Button>
      </div>
    </div>
  );
}

export interface QuestionBankDialogsProps {
  folders?: QuestionFolder[];
  idsToDelete: number[] | null;
  deleting?: boolean;
  onCancelDeleteQuestions: () => void;
  onConfirmDeleteQuestions?: () => void | Promise<void>;
  folderToDelete: QuestionFolder | null;
  deleteFolderWithQs: boolean;
  onDeleteFolderWithQsChange: (checked: boolean) => void;
  onCancelDeleteFolder: () => void;
  onConfirmDeleteFolder?: () => void | Promise<void>;
  folderToClear: QuestionFolder | null;
  clearing?: boolean;
  onCancelClearFolder: () => void;
  onConfirmClearFolder?: () => void | Promise<void>;
  folderToMove: QuestionFolder | null;
  moveFolderTargetId: number;
  movingFolder?: boolean;
  onMoveFolderTargetIdChange?: (targetId: number) => void;
  onCancelMoveFolder?: () => void;
  onConfirmMoveFolder?: () => void | Promise<void>;
}

export function QuestionBankDialogs({
  folders = [],
  idsToDelete,
  deleting = false,
  onCancelDeleteQuestions,
  onConfirmDeleteQuestions,
  folderToDelete,
  deleteFolderWithQs,
  onDeleteFolderWithQsChange,
  onCancelDeleteFolder,
  onConfirmDeleteFolder,
  folderToClear,
  clearing = false,
  onCancelClearFolder,
  onConfirmClearFolder,
  folderToMove,
  moveFolderTargetId,
  movingFolder = false,
  onMoveFolderTargetIdChange,
  onCancelMoveFolder,
  onConfirmMoveFolder,
}: QuestionBankDialogsProps) {
  const delWithQsId = useId();
  const moveParentSelectId = useId();

  const eligibleMoveTargets = useMemo(() => {
    if (!folderToMove) return [];
    const blocked = getFolderDescendantIds(folders, folderToMove.id);
    return folders.filter((f) => !blocked.has(f.id));
  }, [folders, folderToMove]);

  return (
    <>
      <ConfirmDialog
        open={Boolean(idsToDelete?.length)}
        title="确认删除题目"
        message={`确定要永久删除选中的 ${idsToDelete?.length || 0} 道题目吗？此操作无法撤销。`}
        confirmLabel="确认删除"
        variant="danger"
        loading={deleting}
        onCancel={onCancelDeleteQuestions}
        onConfirm={() => void onConfirmDeleteQuestions?.()}
      />

      <ConfirmDialog
        open={Boolean(folderToDelete)}
        title={`删除目录「${folderToDelete?.name || ''}」`}
        message="默认情况下，该目录内的题目会自动保留并移回「默认文件夹」。"
        confirmLabel="删除目录"
        variant="danger"
        loading={deleting}
        extraOption={(
          <div className="flex items-center gap-3 rounded-[12px] bg-surface-container-low p-3">
            <Switch
              id={delWithQsId}
              size="sm"
              checked={deleteFolderWithQs}
              onCheckedChange={onDeleteFolderWithQsChange}
            />
            <Label htmlFor={delWithQsId} className="cursor-pointer">
              <span className="block text-xs font-medium text-on-surface">同时删除目录内的所有题目</span>
              <span className="block text-[11px] font-normal text-on-surface-variant">
                开启后将永久清空该目录题目，请谨慎操作
              </span>
            </Label>
          </div>
        )}
        onCancel={onCancelDeleteFolder}
        onConfirm={() => void onConfirmDeleteFolder?.()}
      />

      <ConfirmDialog
        open={Boolean(folderToClear)}
        title={`清空目录「${folderToClear?.name || ''}」内全部题目`}
        message={`将永久删除该目录下的 ${folderToClear?.questionCount ?? 0} 道题目，目录本身会保留。此操作不可恢复。`}
        confirmLabel="确认清空"
        variant="danger"
        loading={clearing}
        onCancel={onCancelClearFolder}
        onConfirm={() => void onConfirmClearFolder?.()}
      />

      <ResponsiveSheet
        open={Boolean(folderToMove)}
        onOpenChange={(open) => {
          if (!open) onCancelMoveFolder?.();
        }}
        title={`移动目录「${folderToMove?.name || ''}」`}
        description="选择新的上级目录（不可移动到自身或子目录下）"
        desktopVariant="dialog"
        desktopSize="sm"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void onConfirmMoveFolder?.();
          }}
          className="space-y-4"
        >
          <div className="space-y-1.5">
            <Label htmlFor={moveParentSelectId}>目标上级目录</Label>
            <Select
              id={moveParentSelectId}
              value={String(moveFolderTargetId)}
              onChange={(e) => onMoveFolderTargetIdChange?.(Number(e.target.value))}
            >
              <option value="0">顶层目录（根目录）</option>
              {eligibleMoveTargets
                .filter((f) => f.id !== 0)
                .map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
            </Select>
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="text" onClick={onCancelMoveFolder}>
              取消
            </Button>
            <Button type="submit" size="sm" variant="filled" loading={movingFolder}>
              确认移动
            </Button>
          </div>
        </form>
      </ResponsiveSheet>
    </>
  );
}

export default QuestionBankDialogs;
