import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  Eraser,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { Button, Input } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { FolderTreeNode } from './questionBankConstants';

export interface FolderNodeRowProps {
  node: FolderTreeNode;
  depth?: number;
  activeFolderId: number;
  collapsedIds: Set<number>;
  renamingId: number | null;
  renameText: string;
  creatingParentId: number | null;
  newFolderName: string;
  dragOverId: number | null;
  onToggleCollapse: (id: number) => void;
  onSelectFolder?: (id: number) => void;
  onStartCreateChild: (parentId: number) => void;
  onNewFolderNameChange: (value: string) => void;
  onSubmitCreate: (e: FormEvent<HTMLFormElement>) => void | Promise<void>;
  onCancelCreate: () => void;
  onStartRename: (node: FolderTreeNode) => void;
  onRenameTextChange: (value: string) => void;
  onSubmitRename: (e: FormEvent<HTMLFormElement>) => void | Promise<void>;
  onCancelRename: () => void;
  onRequestMoveFolder?: (node: FolderTreeNode) => void;
  onRequestClearFolder?: (node: FolderTreeNode) => void;
  onRequestDeleteFolder?: (node: FolderTreeNode) => void;
  onDragOverFolder: (id: number) => void;
  onDragLeaveFolder: (id: number) => void;
  onDropOnFolder: (e: DragEvent<HTMLDivElement>, targetId: number) => void;
}

export function FolderNodeRow({
  node,
  depth = 0,
  activeFolderId,
  collapsedIds,
  renamingId,
  renameText,
  creatingParentId,
  newFolderName,
  dragOverId,
  onToggleCollapse,
  onSelectFolder,
  onStartCreateChild,
  onNewFolderNameChange,
  onSubmitCreate,
  onCancelCreate,
  onStartRename,
  onRenameTextChange,
  onSubmitRename,
  onCancelRename,
  onRequestMoveFolder,
  onRequestClearFolder,
  onRequestDeleteFolder,
  onDragOverFolder,
  onDragLeaveFolder,
  onDropOnFolder,
}: FolderNodeRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const active = activeFolderId === node.id;
  const hasChildren = node.children.length > 0;
  const isCollapsed = collapsedIds.has(node.id);
  const isRenaming = renamingId === node.id;
  const isCreatingChild = creatingParentId === node.id;
  const isDragTarget = dragOverId === node.id;

  return (
    <div>
      {isRenaming ? (
        <form
          onSubmit={onSubmitRename}
          className="flex items-center gap-1 py-1 pr-1"
          style={{ paddingLeft: `${8 + depth * 14}px` }}
        >
          <Input
            aria-label="重命名目录"
            value={renameText}
            onChange={(e) => onRenameTextChange(e.target.value)}
            className="h-8 text-xs"
          />
          <Button type="submit" size="icon-sm" variant="tonal" aria-label="确认重命名">
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="取消重命名" onClick={onCancelRename}>
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </form>
      ) : (
        <div
          draggable={node.id !== 0}
          onDragStart={(e) => {
            if (node.id === 0) return;
            e.dataTransfer.setData('text/plain', String(node.id));
            e.dataTransfer.effectAllowed = 'move';
          }}
          onDragOver={(e) => {
            e.preventDefault();
            onDragOverFolder(node.id);
          }}
          onDragLeave={() => onDragLeaveFolder(node.id)}
          onDrop={(e) => onDropOnFolder(e, node.id)}
          className={cn(
            'flex items-center gap-1 rounded-[12px] pr-1 text-[13px] transition-colors',
            active
              ? 'bg-secondary-container font-medium text-on-secondary-container'
              : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
            isDragTarget && 'ring-2 ring-primary',
          )}
          style={{ paddingLeft: `${6 + depth * 14}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              aria-label={isCollapsed ? `展开 ${node.name}` : `折叠 ${node.name}`}
              onClick={() => onToggleCollapse(node.id)}
              className="inline-flex h-7 w-5 shrink-0 items-center justify-center rounded-md text-current hover:bg-surface-container-highest/60"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          ) : (
            <span className="inline-block w-5 shrink-0" aria-hidden="true" />
          )}

          <button
            type="button"
            onClick={() => onSelectFolder?.(node.id)}
            className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left"
          >
            {active ? (
              <FolderOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <Folder className="h-4 w-4 shrink-0 opacity-75" aria-hidden="true" />
            )}
            <span className="truncate">{node.name}</span>
          </button>

          <span className="shrink-0 px-1 text-[11px] opacity-75 tnum">{node.questionCount}</span>

          <div ref={menuWrapRef} className="relative shrink-0">
            <button
              type="button"
              aria-label={`目录操作：${node.name}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
              className="md-state-layer inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-current hover:bg-surface-container-highest/60"
            >
              <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                aria-label={`${node.name} 目录操作菜单`}
                className="absolute right-0 top-8 z-40 min-w-[10.5rem] rounded-[12px] bg-surface-container-high p-1.5 text-on-surface shadow-md-2"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); onStartCreateChild(node.id); }}
                  className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-on-surface hover:bg-secondary-container/70"
                >
                  <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>新建子目录</span>
                </button>
                {node.id !== 0 && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setMenuOpen(false); onStartRename(node); }}
                      className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-on-surface hover:bg-secondary-container/70"
                    >
                      <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>重命名</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setMenuOpen(false); onRequestMoveFolder?.(node); }}
                      className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-on-surface hover:bg-secondary-container/70"
                    >
                      <FolderInput className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>移动到…</span>
                    </button>
                  </>
                )}
                <div className="my-1 h-px bg-outline-variant/60" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); onRequestClearFolder?.(node); }}
                  className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-error hover:bg-error-container/70 hover:text-on-error-container"
                >
                  <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>清空目录题目</span>
                </button>
                {node.id !== 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setMenuOpen(false); onRequestDeleteFolder?.(node); }}
                    className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-error hover:bg-error-container/70 hover:text-on-error-container"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>删除目录</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {isCreatingChild && (
        <form
          onSubmit={onSubmitCreate}
          className="mt-1 flex items-center gap-1 pr-1"
          style={{ paddingLeft: `${20 + depth * 14}px` }}
        >
          <Input
            aria-label="子目录名称"
            value={newFolderName}
            onChange={(e) => onNewFolderNameChange(e.target.value)}
            placeholder="子目录名称..."
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" variant="tonal">添加</Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="取消新建子目录" onClick={onCancelCreate}>
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </form>
      )}

      {hasChildren && !isCollapsed && (
        <div className="mt-0.5 space-y-0.5">
          {node.children.map((child) => (
            <FolderNodeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              activeFolderId={activeFolderId}
              collapsedIds={collapsedIds}
              renamingId={renamingId}
              renameText={renameText}
              creatingParentId={creatingParentId}
              newFolderName={newFolderName}
              dragOverId={dragOverId}
              onToggleCollapse={onToggleCollapse}
              onSelectFolder={onSelectFolder}
              onStartCreateChild={onStartCreateChild}
              onNewFolderNameChange={onNewFolderNameChange}
              onSubmitCreate={onSubmitCreate}
              onCancelCreate={onCancelCreate}
              onStartRename={onStartRename}
              onRenameTextChange={onRenameTextChange}
              onSubmitRename={onSubmitRename}
              onCancelRename={onCancelRename}
              onRequestMoveFolder={onRequestMoveFolder}
              onRequestClearFolder={onRequestClearFolder}
              onRequestDeleteFolder={onRequestDeleteFolder}
              onDragOverFolder={onDragOverFolder}
              onDragLeaveFolder={onDragLeaveFolder}
              onDropOnFolder={onDropOnFolder}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default FolderNodeRow;
