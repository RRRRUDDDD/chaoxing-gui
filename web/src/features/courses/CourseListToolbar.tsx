import type { Ref } from 'react';
import { BookOpen, Link2, Search, X } from 'lucide-react';
import { Button, FilterChip, Input, SourceChip } from '../../components/ui';
import {
  COURSE_TOOL_LABELS,
  TASK_TYPE_ORDER,
  type CourseItem,
  type CourseTaskType,
} from './courseToolHelpers';

export type SelectionFilter = 'all' | 'selected' | 'unselected';

export interface CourseListToolbarProps {
  taskType: CourseTaskType;
  onTaskTypeChange: (nextType: CourseTaskType) => void;
  disabled?: boolean;
  canSelect: boolean;
  isLinkMode: boolean;
  linkModeHint: string;
  query: string;
  onQueryChange: (value: string) => void;
  searchInputRef?: Ref<HTMLInputElement>;
  selectionFilter: SelectionFilter;
  onSelectionFilterChange: (filter: SelectionFilter) => void;
  totalCount: number;
  selectedCount: number;
  unselectedCount: number;
  filteredCount: number;
  selectedCourseObjects: CourseItem[];
  onSelectAllVisible: () => void;
  onClearSelection: () => void;
  onRemoveSelectedCourse: (courseId: string) => void;
}

const MAX_VISIBLE_SOURCE_CHIPS = 8;

export function CourseListToolbar({
  taskType,
  onTaskTypeChange,
  disabled,
  canSelect,
  isLinkMode,
  linkModeHint,
  query,
  onQueryChange,
  searchInputRef,
  selectionFilter,
  onSelectionFilterChange,
  totalCount,
  selectedCount,
  unselectedCount,
  filteredCount,
  selectedCourseObjects,
  onSelectAllVisible,
  onClearSelection,
  onRemoveSelectedCourse,
}: CourseListToolbarProps) {
  const visibleSourceChips = selectedCourseObjects.slice(0, MAX_VISIBLE_SOURCE_CHIPS);
  const overflowChipCount = Math.max(0, selectedCourseObjects.length - visibleSourceChips.length);

  return (
    <div className="min-w-0 shrink-0 space-y-3 border-b border-outline-variant/50 px-4 pb-3.5 pt-4 sm:px-5">
      {/* 顶部 6 枚 MD3 FilterChip 任务模式栏（移动端单行横滑） */}
      <div
        role="group"
        aria-label="执行功能"
        className="flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible"
      >
        {TASK_TYPE_ORDER.map((type) => (
          <FilterChip
            key={type}
            selected={taskType === type}
            disabled={disabled}
            onClick={() => onTaskTypeChange(type)}
            className="shrink-0"
          >
            {COURSE_TOOL_LABELS[type]}
          </FilterChip>
        ))}
      </div>

      {/* 工具栏：全圆角 Pill 搜索栏 + 全部/已选/未选筛选 + 批量操作 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative w-full min-w-[200px] flex-1 basis-[220px] sm:max-w-sm">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant"
            aria-hidden="true"
          />
          <Input
            ref={searchInputRef}
            variant="pill"
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="搜索课程名或 ID（按 / 聚焦）"
            aria-label="搜索课程"
            className="h-10 pl-10 pr-9"
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange('')}
              aria-label="清空搜索"
              className="md-state-layer absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label="课程筛选" className="flex items-center gap-1.5">
            <FilterChip
              selected={selectionFilter === 'all'}
              onClick={() => onSelectionFilterChange('all')}
              className="tnum"
            >
              全部 ({totalCount})
            </FilterChip>
            <FilterChip
              selected={selectionFilter === 'selected'}
              onClick={() => onSelectionFilterChange('selected')}
              className="tnum"
            >
              已选 ({selectedCount})
            </FilterChip>
            <FilterChip
              selected={selectionFilter === 'unselected'}
              onClick={() => onSelectionFilterChange('unselected')}
              className="tnum"
            >
              未选 ({unselectedCount})
            </FilterChip>
          </div>

          <div className="ml-auto flex items-center gap-1 sm:ml-1">
            <Button
              type="button"
              variant="text"
              size="sm"
              onClick={onSelectAllVisible}
              disabled={!canSelect || isLinkMode || filteredCount === 0}
              title="Ctrl+A / ⌘A 全选当前可见课程"
              aria-keyshortcuts="Control+A Meta+A"
            >
              全选
            </Button>
            <Button
              type="button"
              variant="text"
              size="sm"
              onClick={onClearSelection}
              disabled={!canSelect || isLinkMode || selectedCount === 0}
            >
              清空
            </Button>
          </div>
        </div>
      </div>

      {/* 已选课程 SourceChip 微条 */}
      {!isLinkMode && selectedCourseObjects.length > 0 && (
        <div
          aria-label="已选课程摘要"
          className="flex min-w-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain pb-1 pt-0.5"
        >
          {visibleSourceChips.map((course) => (
            <SourceChip
              key={course.courseId}
              icon={<BookOpen className="h-3.5 w-3.5" />}
              disabled={!canSelect}
              removeLabel={`移除已选课程 ${course.courseId}`}
              onRemove={() => onRemoveSelectedCourse(course.courseId)}
              className="max-w-[180px] shrink-0"
            >
              {course.title}
            </SourceChip>
          ))}
          {overflowChipCount > 0 && (
            <span className="shrink-0 rounded-[8px] bg-surface-container-high px-2.5 py-1.5 text-xs font-medium text-on-surface-variant tnum">
              等 {overflowChipCount} 门
            </span>
          )}
        </div>
      )}

      {/* 按链接模式联动提示 */}
      {isLinkMode && (
        <div
          role="status"
          className="flex items-center gap-2.5 rounded-[14px] bg-secondary-container/60 px-3.5 py-2.5 text-[13px] text-on-secondary-container"
        >
          <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{linkModeHint}</span>
        </div>
      )}
    </div>
  );
}

export default CourseListToolbar;
