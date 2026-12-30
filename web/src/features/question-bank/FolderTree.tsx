import { useMemo, useState, type DragEvent, type FormEvent } from 'react';
import { AlertTriangle, Database, FolderPlus } from 'lucide-react';
import { Button, Input } from '../../components/ui';
import { cn } from '../../lib/utils';
import { FolderNodeRow } from './FolderNodeRow';
import {
  buildFolderTree,
  getFolderDescendantIds,
  type FolderTreeNode,
  type QuestionFolder,
} from './questionBankConstants';

export interface FolderTreeProps {
  folders?: QuestionFolder[];
  activeFolderId?: number;
  pendingCount?: number;
  onSelectFolder?: (folderId: number) => void;
  onCreateFolder?: (name: string, parentId?: number) => Promise<boolean> | boolean;
  onRenameFolder?: (id: number, name: string) => Promise<boolean> | boolean;
  onRequestMoveFolder?: (node: FolderTreeNode) => void;
  onMoveFolderDirect?: (folderId: number, targetParentId: number) => void | Promise<void>;
  onRequestClearFolder?: (node: FolderTreeNode) => void;
  onRequestDeleteFolder?: (node: FolderTreeNode) => void;
  className?: string;
}

export function FolderTree({
  folders = [],
  activeFolderId = -1,
  pendingCount = 0,
  onSelectFolder,
  onCreateFolder,
  onRenameFolder,
  onRequestMoveFolder,
  onMoveFolderDirect,
  onRequestClearFolder,
  onRequestDeleteFolder,
  className,
}: FolderTreeProps) {
  const [creatingParentId, setCreatingParentId] = useState<number | null>(null);
  const [newFolderName, setNewFolderName] = useState<string>('');
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameText, setRenameText] = useState<string>('');
  const [collapsedIds, setCollapsedIds] = useState<Set<number>>(() => new Set());
  const [dragOverId, setDragOverId] = useState<number | null>(null);

  const totalCount = useMemo(
    () => folders.reduce((sum, f) => sum + (Number(f.questionCount) || 0), 0),
    [folders],
  );
  const tree = useMemo(() => buildFolderTree(folders), [folders]);

  const toggleCollapse = (id: number) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSubmitCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = newFolderName.trim();
    if (!cleaned || creatingParentId === null) return;
    const ok = await onCreateFolder?.(cleaned, creatingParentId);
    if (ok) {
      setNewFolderName('');
      setCreatingParentId(null);
    }
  };

  const handleSubmitRename = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = renameText.trim();
    if (renamingId === null || !cleaned) return;
    const ok = await onRenameFolder?.(renamingId, cleaned);
    if (ok) {
      setRenamingId(null);
      setRenameText('');
    }
  };

  const handleDropOnFolder = (e: DragEvent<HTMLDivElement>, targetId: number) => {
    e.preventDefault();
    setDragOverId(null);
    const draggedId = Number(e.dataTransfer?.getData('text/plain'));
    if (!Number.isFinite(draggedId) || draggedId <= 0 || draggedId === targetId) return;
    if (getFolderDescendantIds(folders, draggedId).has(targetId)) return;
    void onMoveFolderDirect?.(draggedId, targetId);
  };

  return (
    <div className={cn('space-y-3', className)}>
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-semibold tracking-wide text-on-surface-variant">题库目录</h2>
        <Button
          type="button"
          size="sm"
          variant="text"
          className="h-7 px-2 text-xs"
          onClick={() => {
            setCreatingParentId((prev) => (prev === 0 ? null : 0));
            setNewFolderName('');
          }}
        >
          <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
          新建
        </Button>
      </div>

      {creatingParentId === 0 && (
        <form onSubmit={handleSubmitCreate} className="flex items-center gap-1.5 rounded-[12px] bg-app-canvas p-2">
          <Input
            aria-label="新目录名称"
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="输入目录名称..."
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm">添加</Button>
        </form>
      )}

      <div className="space-y-1">
        <button
          type="button"
          onClick={() => onSelectFolder?.(-1)}
          className={cn(
            'md-state-layer flex w-full items-center justify-between rounded-[12px] px-3 py-2 text-[13px] transition-colors',
            activeFolderId === -1
              ? 'bg-secondary-container font-medium text-on-secondary-container'
              : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
          )}
        >
          <span className="flex items-center gap-2">
            <Database className="h-4 w-4" aria-hidden="true" />
            <span>全部题目</span>
          </span>
          <span className="text-xs opacity-75 tnum">{totalCount}</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectFolder?.(-2)}
          className={cn(
            'md-state-layer flex w-full items-center justify-between rounded-[12px] px-3 py-2 text-[13px] transition-colors',
            activeFolderId === -2
              ? 'bg-warning-container font-medium text-on-warning-container'
              : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
          )}
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-warning" aria-hidden="true" />
            <span>待修正错题</span>
          </span>
          {pendingCount > 0 && (
            <span className="rounded-full bg-warning-container px-2 py-0.5 text-[11px] font-semibold text-on-warning-container tnum">
              {pendingCount}
            </span>
          )}
        </button>
      </div>

      <div className="h-px bg-outline-variant/60" />

      <div className="space-y-0.5 pr-0.5 lg:max-h-[440px] lg:overflow-y-auto">
        {tree.map((root) => (
          <FolderNodeRow
            key={root.id}
            node={root}
            depth={0}
            activeFolderId={activeFolderId}
            collapsedIds={collapsedIds}
            renamingId={renamingId}
            renameText={renameText}
            creatingParentId={creatingParentId}
            newFolderName={newFolderName}
            dragOverId={dragOverId}
            onToggleCollapse={toggleCollapse}
            onSelectFolder={onSelectFolder}
            onStartCreateChild={(id) => { setCreatingParentId(id); setNewFolderName(''); }}
            onNewFolderNameChange={setNewFolderName}
            onSubmitCreate={handleSubmitCreate}
            onCancelCreate={() => setCreatingParentId(null)}
            onStartRename={(node) => { setRenamingId(node.id); setRenameText(node.name); }}
            onRenameTextChange={setRenameText}
            onSubmitRename={handleSubmitRename}
            onCancelRename={() => setRenamingId(null)}
            onRequestMoveFolder={onRequestMoveFolder}
            onRequestClearFolder={onRequestClearFolder}
            onRequestDeleteFolder={onRequestDeleteFolder}
            onDragOverFolder={(id) => { if (dragOverId !== id) setDragOverId(id); }}
            onDragLeaveFolder={(id) => { if (dragOverId === id) setDragOverId(null); }}
            onDropOnFolder={handleDropOnFolder}
          />
        ))}
      </div>
    </div>
  );
}

export default FolderTree;
