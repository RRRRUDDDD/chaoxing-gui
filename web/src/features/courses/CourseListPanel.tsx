import { useCallback, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, BookX, Check, RefreshCw, Search } from 'lucide-react';
import { Button, EmptyState, Skeleton } from '../../components/ui';
import { useKeyboardShortcut } from '../../hooks';
import { cn } from '../../lib/utils';
import type { CourseItem, CourseTaskType } from './courseToolHelpers';
import { CourseListToolbar, type SelectionFilter } from './CourseListToolbar';

export interface CourseListPanelProps {
  courses?: CourseItem[];
  selectedCourses?: string[];
  onSelectedCoursesChange: (nextIds: string[]) => void;
  taskType?: CourseTaskType;
  onTaskTypeChange: (nextType: CourseTaskType) => void;
  disabled?: boolean;
  canSelect?: boolean;
  loading?: boolean;
  loadError?: string;
  onReload?: () => void;
  isLinkMode?: boolean;
  linkModeHint?: string;
  isDesktopDual?: boolean;
  onOpenLinkConfig?: () => void;
  className?: string;
}

interface CourseRowProps {
  course: CourseItem;
  selected: boolean;
  disabled: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}

const VIRTUALIZE_THRESHOLD = 40;

function CourseRow({ course, selected, disabled, onClick }: CourseRowProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      disabled={disabled}
      title={course.title}
      className={cn(
        'md-state-layer group flex min-h-[56px] w-full items-center gap-3.5 rounded-[14px] px-3.5 py-2.5 text-left transition-colors duration-150 ease-md-emphasized',
        'disabled:pointer-events-none disabled:opacity-45',
        selected ? 'bg-secondary-container/55 text-on-surface' : 'hover:bg-surface-container-low text-on-surface',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150',
          selected
            ? 'border-primary bg-primary text-on-primary'
            : 'border-outline text-transparent group-hover:border-on-surface',
        )}
      >
        {selected && <Check className="h-3 w-3 stroke-[3]" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-sm font-medium leading-snug text-on-surface">
          {course.title}
        </span>
        <span className="mt-0.5 block font-mono text-xs text-on-surface-variant tnum">
          ID: {course.courseId}
        </span>
      </span>
    </button>
  );
}

export function CourseListPanel({
  courses = [],
  selectedCourses = [],
  onSelectedCoursesChange,
  taskType = 'study',
  onTaskTypeChange,
  disabled = false,
  canSelect = true,
  loading = false,
  loadError = '',
  onReload,
  isLinkMode = false,
  linkModeHint = '当前为按链接执行模式，无需勾选课程，请在配置面板粘贴链接',
  isDesktopDual = true,
  onOpenLinkConfig,
  className = '',
}: CourseListPanelProps) {
  const [query, setQuery] = useState('');
  const [selectionFilter, setSelectionFilter] = useState<SelectionFilter>('all');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const lastClickedIndexRef = useRef<number | null>(null);

  const selectedCourseSet = useMemo(() => new Set(selectedCourses), [selectedCourses]);
  const selectedCount = selectedCourses.length;
  const unselectedCount = Math.max(0, courses.length - selectedCount);

  const selectedCourseObjects = useMemo(() => {
    if (selectedCount === 0) return [];
    const byId = new Map(courses.map((item) => [item.courseId, item]));
    return selectedCourses
      .map((id) => byId.get(id))
      .filter((item): item is CourseItem => Boolean(item));
  }, [courses, selectedCourses, selectedCount]);

  const filteredCourses = useMemo(() => {
    const q = query.trim().toLowerCase();
    return courses.filter((course) => {
      if (selectionFilter === 'selected' && !selectedCourseSet.has(course.courseId)) return false;
      if (selectionFilter === 'unselected' && selectedCourseSet.has(course.courseId)) return false;
      if (!q) return true;
      return course.title?.toLowerCase().includes(q) || String(course.courseId).toLowerCase().includes(q);
    });
  }, [courses, query, selectionFilter, selectedCourseSet]);

  const selectAllVisible = useCallback(() => {
    if (!canSelect || isLinkMode || filteredCourses.length === 0) return;
    const next = [...new Set([...selectedCourses, ...filteredCourses.map((course) => course.courseId)])];
    onSelectedCoursesChange(next);
  }, [canSelect, isLinkMode, filteredCourses, selectedCourses, onSelectedCoursesChange]);

  const clearSelection = useCallback(() => {
    if (!canSelect || selectedCount === 0) return;
    lastClickedIndexRef.current = null;
    onSelectedCoursesChange([]);
  }, [canSelect, selectedCount, onSelectedCoursesChange]);

  const handleRowClick = useCallback((
    course: CourseItem,
    index: number,
    event: MouseEvent<HTMLButtonElement>,
  ) => {
    if (!canSelect || isLinkMode) return;
    const isShift = Boolean(event?.shiftKey);
    const anchor = lastClickedIndexRef.current;

    if (isShift && anchor !== null && anchor >= 0 && anchor < filteredCourses.length) {
      const start = Math.min(anchor, index);
      const end = Math.max(anchor, index);
      const rangeIds = filteredCourses.slice(start, end + 1).map((item) => item.courseId);
      const targetSelected = !selectedCourseSet.has(course.courseId);
      const nextSet = new Set(selectedCourses);
      for (const id of rangeIds) {
        if (targetSelected) nextSet.add(id);
        else nextSet.delete(id);
      }
      onSelectedCoursesChange([...nextSet]);
      lastClickedIndexRef.current = index;
      return;
    }

    lastClickedIndexRef.current = index;
    const next = selectedCourseSet.has(course.courseId)
      ? selectedCourses.filter((id) => id !== course.courseId)
      : [...selectedCourses, course.courseId];
    onSelectedCoursesChange(next);
  }, [canSelect, isLinkMode, filteredCourses, selectedCourseSet, selectedCourses, onSelectedCoursesChange]);

  useKeyboardShortcut('/', () => {
    searchInputRef.current?.focus();
  }, { enabled: canSelect });

  useKeyboardShortcut('mod+a', selectAllVisible, {
    enabled: canSelect && !isLinkMode && filteredCourses.length > 0,
  });

  const shouldVirtualize = isDesktopDual && filteredCourses.length > VIRTUALIZE_THRESHOLD;
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual hook is standard for large lists
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? filteredCourses.length : 0,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => 62,
    overscan: 8,
  });

  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  const renderVirtualized = shouldVirtualize && virtualItems.length > 0;

  return (
    <section
      aria-label="课程与模式选择"
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col rounded-[24px] bg-app-canvas text-on-surface',
        className,
      )}
    >
      <CourseListToolbar
        taskType={taskType}
        onTaskTypeChange={onTaskTypeChange}
        disabled={disabled}
        canSelect={canSelect}
        isLinkMode={isLinkMode}
        linkModeHint={linkModeHint}
        onOpenLinkConfig={onOpenLinkConfig}
        query={query}
        onQueryChange={setQuery}
        searchInputRef={searchInputRef}
        selectionFilter={selectionFilter}
        onSelectionFilterChange={setSelectionFilter}
        totalCount={courses.length}
        selectedCount={selectedCount}
        unselectedCount={unselectedCount}
        filteredCount={filteredCourses.length}
        selectedCourseObjects={selectedCourseObjects}
        onSelectAllVisible={selectAllVisible}
        onClearSelection={clearSelection}
        onRemoveSelectedCourse={(courseId) => onSelectedCoursesChange(
          selectedCourses.filter((id) => id !== courseId),
        )}
      />

      <div
        ref={listScrollRef}
        className={cn(
          'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-2 sm:px-3.5',
          isLinkMode && 'opacity-55',
        )}
      >
        {loadError ? (
          <div
            role="alert"
            className="m-2 flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-error-container px-4 py-3.5 text-sm text-on-error-container"
          >
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </span>
            {onReload && (
              <Button type="button" variant="outlined" size="sm" onClick={onReload}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重新加载</span>
              </Button>
            )}
          </div>
        ) : loading ? (
          <div className="space-y-2 p-2" aria-label="正在加载课程列表">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="flex items-center gap-3.5 rounded-[14px] px-3 py-3">
                <Skeleton className="h-[18px] w-[18px] rounded-[5px]" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-28" />
                </div>
              </div>
            ))}
          </div>
        ) : courses.length === 0 ? (
          <EmptyState
            icon={BookX}
            title="暂无课程"
            description="未能从学习通获取课程，请确认账号登录状态后重试"
            action={onReload ? (
              <Button type="button" variant="outlined" size="sm" onClick={onReload}>
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重新加载</span>
              </Button>
            ) : null}
          />
        ) : filteredCourses.length === 0 ? (
          <EmptyState
            compact
            icon={Search}
            title="没有匹配的课程"
            description={query ? `未找到与「${query}」匹配的课程` : '当前筛选条件下暂无课程'}
            action={(query || selectionFilter !== 'all') ? (
              <Button
                type="button"
                variant="text"
                size="sm"
                onClick={() => {
                  setQuery('');
                  setSelectionFilter('all');
                }}
              >
                重置筛选
              </Button>
            ) : null}
          />
        ) : renderVirtualized ? (
          <div
            role="list"
            aria-label="课程列表"
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualItems.map((virtualRow) => {
              const course = filteredCourses[virtualRow.index];
              const rowKey = course.clazzId ? `${course.courseId}-${course.clazzId}` : `${course.courseId}-${virtualRow.index}`;
              return (
                <div
                  key={rowKey}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  role="listitem"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <CourseRow
                    course={course}
                    selected={selectedCourseSet.has(course.courseId)}
                    disabled={!canSelect || isLinkMode}
                    onClick={(event) => handleRowClick(course, virtualRow.index, event)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <ul aria-label="课程列表" className="space-y-1">
            {filteredCourses.map((course, index) => (
              <li key={course.clazzId ? `${course.courseId}-${course.clazzId}` : `${course.courseId}-${index}`}>
                <CourseRow
                  course={course}
                  selected={selectedCourseSet.has(course.courseId)}
                  disabled={!canSelect || isLinkMode}
                  onClick={(event) => handleRowClick(course, index, event)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export default CourseListPanel;
