import { Edit3, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui';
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

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`学科操作：${subject.name}`}
            className="md-state-layer inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-current hover:bg-surface-container-highest/60 sm:h-7 sm:w-7"
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" aria-label={`${subject.name} 学科操作菜单`} className="min-w-[9.5rem]">
          <DropdownMenuItem onSelect={() => onEdit?.(subject)}>
            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>编辑学科</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => onDelete?.(subject)}
            className="text-error focus:bg-error-container/70 focus:text-on-error-container"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>删除学科</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
