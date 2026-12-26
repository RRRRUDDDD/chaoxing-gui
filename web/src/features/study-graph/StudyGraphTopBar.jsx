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

const DESKTOP_VIEW_OPTIONS = [
  { value: 'graph', label: '图谱', icon: <Network className="h-3.5 w-3.5" /> },
  { value: 'outline', label: '大纲', icon: <List className="h-3.5 w-3.5" /> },
  { value: 'focus', label: '专注复习', icon: <BookOpen className="h-3.5 w-3.5" /> },
];

const MOBILE_VIEW_OPTIONS = [
  { value: 'outline', label: '复习大纲', icon: <List className="h-3.5 w-3.5" /> },
  { value: 'graph', label: '交互图谱', icon: <Network className="h-3.5 w-3.5" /> },
];

export function StudyGraphMobileBar({
  activeSubjectLabel,
  viewMode,
  onOpenSubjectSheet,
  onViewModeChange,
  onOpenGenerate,
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 lg:hidden">
      <Button
        type="button"
        size="sm"
        variant="tonal"
        className="min-w-0 flex-1 justify-between rounded-[12px]"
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
        onChange={onViewModeChange}
      />

      <Button type="button" size="sm" variant="filled" onClick={onOpenGenerate}>
        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
        AI 生成
      </Button>
    </div>
  );
}

export function StudyGraphDesktopHeader({
  subject,
  sidebarOpen,
  viewMode,
  onToggleSidebar,
  onViewModeChange,
  onOpenGenerate,
  onOpenAddNode,
}) {
  return (
    <div className="hidden flex-wrap items-center justify-between gap-3 lg:flex">
      <div className="flex min-w-0 items-center gap-2.5">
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
        <div className="min-w-0">
          <h1 className="truncate text-base font-semibold text-on-surface">{subject.name}</h1>
          {subject.description && (
            <p className="truncate text-xs text-on-surface-variant">{subject.description}</p>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <SegmentedButton
          ariaLabel="知识图谱视图模式"
          size="sm"
          options={DESKTOP_VIEW_OPTIONS}
          value={viewMode}
          onChange={onViewModeChange}
        />
        <Button type="button" size="sm" variant="tonal" onClick={onOpenGenerate}>
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          AI 一键生成
        </Button>
        <Button type="button" size="sm" variant="outlined" onClick={onOpenAddNode}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          添加节点
        </Button>
      </div>
    </div>
  );
}
