import { useState, useMemo } from 'react';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import {
  AlertTriangle, Check, Database, Edit3, Folder, FolderOpen, FolderPlus, Trash2, X,
} from 'lucide-react';

export default function FolderTreeSidebar({
  folders,
  activeFolderId,
  pendingCount = 0,
  onSelectFolder,
  onCreateFolder,
  onRenameFolder,
  onRequestDeleteFolder,
}) {
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [renamingFolderId, setRenamingFolderId] = useState(null);
  const [renameText, setRenameText] = useState('');

  const totalFolderQuestions = useMemo(
    () => folders.reduce((sum, f) => sum + (Number(f.questionCount) || 0), 0),
    [folders]
  );

  const folderTree = useMemo(() => {
    const map = new Map();
    folders.forEach((f) => map.set(f.id, { ...f, children: [] }));
    const roots = [];
    map.forEach((node) => {
      if (node.id !== 0 && node.parentId && map.has(node.parentId)) {
        map.get(node.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    });
    return roots;
  }, [folders]);

  const handleSubmitCreate = async (e) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    const ok = await onCreateFolder(newFolderName.trim());
    if (ok) {
      setNewFolderName('');
      setShowNewFolder(false);
    }
  };

  const handleSubmitRename = async (e) => {
    e.preventDefault();
    if (renamingFolderId == null || !renameText.trim()) return;
    const ok = await onRenameFolder(renamingFolderId, renameText.trim());
    if (ok) {
      setRenamingFolderId(null);
      setRenameText('');
    }
  };

  const renderFolderNode = (node, depth = 0) => {
    const active = activeFolderId === node.id;
    const isRenaming = renamingFolderId === node.id;
    return (
      <div key={node.id}>
        {isRenaming ? (
          <form onSubmit={handleSubmitRename} className="flex items-center gap-1 py-1" style={{ paddingLeft: `${8 + depth * 12}px` }}>
            <Input
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              className="h-7 text-xs"
              autoFocus
            />
            <button type="submit" className="rounded p-1 text-brand hover:bg-brand-soft" title="确认重命名">
              <Check className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={() => setRenamingFolderId(null)} className="rounded p-1 text-faint hover:bg-soft" title="取消">
              <X className="h-3.5 w-3.5" />
            </button>
          </form>
        ) : (
          <div
            className={`group flex items-center justify-between rounded-lg px-2.5 py-2 text-xs transition ${
              active ? 'bg-brand-soft font-medium text-brand' : 'text-body hover:bg-soft hover:text-ink'
            }`}
            style={{ paddingLeft: `${10 + depth * 14}px` }}
          >
            <button
              type="button"
              onClick={() => onSelectFolder(node.id)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              {active ? <FolderOpen className="h-3.5 w-3.5 shrink-0" /> : <Folder className="h-3.5 w-3.5 shrink-0 text-faint" />}
              <span className="truncate">{node.name}</span>
            </button>
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-faint tnum">{node.questionCount}</span>
              {node.id !== 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => { setRenamingFolderId(node.id); setRenameText(node.name); }}
                    title="重命名文件夹"
                    className="hidden rounded p-0.5 text-faint hover:text-brand group-hover:inline-flex"
                  >
                    <Edit3 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onRequestDeleteFolder(node)}
                    title="删除文件夹"
                    className="hidden rounded p-0.5 text-faint hover:text-danger group-hover:inline-flex"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </>
              )}
            </div>
          </div>
        )}
        {node.children.map((child) => renderFolderNode(child, depth + 1))}
      </div>
    );
  };

  return (
    <aside className="h-fit space-y-2.5 rounded-xl border border-line bg-surface p-3.5 shadow-card lg:sticky lg:top-0 lg:col-span-3">
      <div className="flex items-center justify-between px-1">
        <h3 className="text-xs font-semibold text-ink">题库目录</h3>
        <button
          type="button"
          onClick={() => setShowNewFolder((v) => !v)}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand hover:bg-brand-soft"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          新建
        </button>
      </div>

      {showNewFolder && (
        <form onSubmit={handleSubmitCreate} className="flex gap-1.5 rounded-xl border border-line bg-canvas p-2">
          <Input
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="输入文件夹名..."
            className="h-8 text-xs"
            autoFocus
          />
          <Button type="submit" size="sm">添加</Button>
        </form>
      )}

      <div className="space-y-0.5">
        <button
          type="button"
          onClick={() => onSelectFolder(-1)}
          className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs transition ${
            activeFolderId === -1 ? 'bg-brand-soft font-medium text-brand' : 'text-body hover:bg-soft hover:text-ink'
          }`}
        >
          <span className="flex items-center gap-2">
            <Database className="h-3.5 w-3.5" />
            全部题目
          </span>
          <span className="text-[11px] text-faint tnum">{totalFolderQuestions}</span>
        </button>
        <button
          type="button"
          onClick={() => onSelectFolder(-2)}
          className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-xs transition ${
            activeFolderId === -2 ? 'bg-warning/15 font-medium text-warning-ink' : 'text-body hover:bg-soft hover:text-ink'
          }`}
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 text-warning-ink" />
            待修正错题
          </span>
          {pendingCount > 0 && (
            <span className="rounded-full bg-warning/20 px-1.5 py-0.5 text-[10px] font-semibold text-warning-ink tnum">
              {pendingCount}
            </span>
          )}
        </button>

        <div className="my-2 border-t border-line" />
        <div className="max-h-[420px] space-y-0.5 overflow-y-auto pr-0.5">
          {folderTree.map((root) => renderFolderNode(root))}
        </div>
      </div>
    </aside>
  );
}
