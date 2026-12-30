import type { ReactNode } from 'react';
import {
  BookOpen,
  ChevronDown,
  List,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Sparkles,
} from 'lucide-react';
import { Button, SegmentedButton } from '../../components/ui';
import type { StudyGraphViewMode, StudySubject } from './types';

interface ViewOption {
  value: StudyGraphViewMode;
  label: string;
  icon: ReactNode;
}

const DESKTOP_VIEW_OPTIONS: ViewOption[] = [
  { value: 'graph', label: '图谱', icon: <Network className="h-3.5 w-3.5" /> },
  { value: 'outline', label: '大纲', icon: <List className="h-3.5 w-3.5" /> },
  { value: 'focus', label: '专注复习', icon: <BookOpen className="h-3.5 w-3.5" /> },
];

const MOBILE_VIEW_OPTIONS: ViewOption[] = [
  { value: 'outline', label: '复习大纲', icon: <List className="h-3.5 w-3.5" /> },
  { value: 'graph', label: '交互图谱', icon: <Network className="h-3.5 w-3.5" /> },
];

function isStudyGraphViewMode(value: unknown): value is StudyGraphViewMode {
  return value === 'graph' || value === 'outline' || value === 'focus';
}

export interface StudyGraphMobileBarProps {
  activeSubjectLabel: string;
  viewMode: StudyGraphViewMode;
  onOpenSubjectSheet: () => void;
  onViewModeChange: (mode: StudyGraphViewMode) => void;
  onOpenGenerate: () => void;
  onOpenAddNode?: () => void;
}

export function StudyGraphMobileBar({
  activeSubjectLabel,
  viewMode,
  onOpenSubjectSheet,
  onViewModeChange,
  onOpenGenerate,
  onOpenAddNode,
}: StudyGraphMobileBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 lg:hidden">
      <Button
        type="button"
        size="sm"
        variant="tonal"
        className="min-w-[120px] flex-1 justify-between rounded-[12px]"
        onClick={onOpenSubjectSheet}
      >
        <span className="truncate">{activeSubjectLabel}</span>
        <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
      </Button>

      <SegmentedButton
        ariaLabel="移动端视图切换"
        size="sm"
        showCheckIcon={false}
        options={MOBILE_VIEW_OPTIONS}
        value={viewMode === 'graph' ? 'graph' : 'outline'}
        onChange={(next) => {
          if (isStudyGraphViewMode(next)) {
            onViewModeChange(next);
          }
        }}
      />

      {onOpenAddNode && (
        <Button type="button" size="sm" variant="outlined" onClick={onOpenAddNode} aria-label="添加节点">
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden min-[420px]:inline">添加节点</span>
        </Button>
      )}

      <Button type="button" size="sm" variant="filled" onClick={onOpenGenerate}>
        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
        AI 生成
      </Button>
    </div>
  );
}

export interface StudyGraphDesktopHeaderProps {
  subject: StudySubject;
  sidebarOpen: boolean;
  viewMode: StudyGraphViewMode;
  onToggleSidebar: () => void;
  onViewModeChange: (mode: StudyGraphViewMode) => void;
  onOpenGenerate: () => void;
  onOpenAddNode: () => void;
}

export function StudyGraphDesktopHeader({
  subject,
  sidebarOpen,
  viewMode,
  onToggleSidebar,
  onViewModeChange,
  onOpenGenerate,
  onOpenAddNode,
}: StudyGraphDesktopHeaderProps) {
  return (
    <div
      data-testid="study-graph-desktop-toolbar"
      className="hidden h-11 shrink-0 items-center justify-between gap-2.5 lg:flex"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={sidebarOpen ? '折叠学科栏' : '展开学科栏'}
          onClick={onToggleSidebar}
        >
          {sidebarOpen ? (
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          ) : (
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
        <h2
          className="truncate text-sm font-semibold text-on-surface"
          title={subject.description ? `${subject.name} — ${subject.description}` : subject.name}
        >
          {subject.name}
        </h2>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <SegmentedButton
          ariaLabel="知识图谱视图模式"
          size="sm"
          options={DESKTOP_VIEW_OPTIONS}
          value={viewMode}
          onChange={(next) => {
            if (isStudyGraphViewMode(next)) {
              onViewModeChange(next);
            }
          }}
        />
        <Button type="button" size="sm" variant="tonal" className="h-8" onClick={onOpenGenerate}>
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          AI 一键生成
        </Button>
        <Button type="button" size="sm" variant="outlined" className="h-8" onClick={onOpenAddNode}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          添加节点
        </Button>
      </div>
    </div>
  );
}
