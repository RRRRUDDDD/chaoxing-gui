import { useEffect, useRef, useState } from 'react';
import { Edit3, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { StudyGraphNode, StudySubject } from './types';

interface SubjectRowProps {
  subject: StudySubject;
  active: boolean;
  onSelect?: (subjectId: number) => void;
  onEdit?: (subject: StudySubject) => void;
  onDelete?: (subject: StudySubject) => void;
}

function SubjectRow({ subject, active, onSelect, onEdit, onDelete }: SubjectRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <div
      className={cn(
        'flex items-center justify-between gap-1 rounded-[12px] py-1.5 pl-3 pr-1 text-xs transition-colors',
        active
          ? 'bg-secondary-container font-medium text-on-secondary-container'
          : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
      )}
    >
      <button type="button" onClick={() => onSelect?.(subject.id)} className="min-w-0 flex-1 py-0.5 text-left">
        <p className="truncate font-medium">{subject.name}</p>
        <p className="mt-0.5 text-[10px] opacity-75 tnum">
          {subject.nodeCount ?? 0} 节点 · {subject.edgeCount ?? 0} 连边
        </p>
      </button>

      <div ref={wrapRef} className="relative shrink-0">
        <button
          type="button"
          aria-label={`学科操作：${subject.name}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          className="md-state-layer inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-current hover:bg-surface-container-highest/60"
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label={`${subject.name} 学科操作菜单`}
            className="absolute right-0 top-8 z-40 min-w-[9.5rem] rounded-[12px] bg-surface-container-high p-1.5 text-on-surface shadow-md-2"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => { setMenuOpen(false); onEdit?.(subject); }}
              className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-on-surface hover:bg-secondary-container/70"
            >
              <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>编辑学科</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => { setMenuOpen(false); onDelete?.(subject); }}
              className="md-state-layer flex w-full items-center gap-2 rounded-[8px] px-3 py-2 text-left text-[13px] text-error hover:bg-error-container/70 hover:text-on-error-container"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>删除学科</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export interface SubjectSidebarListProps {
  subjects?: readonly StudySubject[];
  activeSubjectId?: number | null;
  dueNodes?: readonly StudyGraphNode[];
  selectedNodeId?: number | null;
  onSelectSubject?: (subjectId: number) => void;
  onCreateSubject?: () => void;
  onEditSubject?: (subject: StudySubject) => void;
  onDeleteSubject?: (subject: StudySubject) => void;
  onFocusNode?: (nodeId: number) => void;
}

export function SubjectSidebarList({
  subjects = [],
  activeSubjectId = null,
  dueNodes = [],
  selectedNodeId = null,
  onSelectSubject,
  onCreateSubject,
  onEditSubject,
  onDeleteSubject,
  onFocusNode,
}: SubjectSidebarListProps) {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-xs font-semibold tracking-wide text-on-surface-variant">学习学科</h2>
          <Button type="button" size="sm" variant="text" className="h-7 px-2 text-xs" onClick={onCreateSubject}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            新建
          </Button>
        </div>

        {subjects.length === 0 ? (
          <p className="py-5 text-center text-xs text-on-surface-variant">
            点击「新建」或「AI 一键生成」开始构建学科图谱
          </p>
        ) : (
          <div className="space-y-1">
            {subjects.map((subject) => (
              <SubjectRow
                key={subject.id}
                subject={subject}
                active={activeSubjectId === subject.id}
                onSelect={onSelectSubject}
                onEdit={onEditSubject}
                onDelete={onDeleteSubject}
              />
            ))}
          </div>
        )}
      </div>

      {dueNodes.length > 0 && (
        <div className="space-y-2 border-t border-outline-variant/60 pt-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-on-surface">优先复习节点</span>
            <span className="text-[10px] text-on-surface-variant">按留存升序</span>
          </div>
          <div className="space-y-1">
            {dueNodes.map((node) => {
              const pct = Math.round((node.retention || 0) * 100);
              const active = selectedNodeId === node.id;
              return (
                <button
                  key={node.id}
                  type="button"
                  onClick={() => onFocusNode?.(node.id)}
                  className={cn(
                    'md-state-layer flex w-full items-center justify-between gap-2 rounded-[10px] px-2.5 py-1.5 text-left text-xs transition-colors',
                    active
                      ? 'bg-secondary-container font-medium text-on-secondary-container'
                      : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
                  )}
                >
                  <span className="truncate">{node.name}</span>
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium tnum',
                      pct < 70
                        ? 'bg-warning-container text-on-warning-container'
                        : 'bg-surface-container-highest text-on-surface-variant',
                    )}
                  >
                    {pct}%
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default SubjectSidebarList;
