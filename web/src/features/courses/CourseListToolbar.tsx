import { useCallback, useEffect, useRef, type KeyboardEvent, type Ref, type RefObject } from 'react';
import {
  BookOpen,
  CheckCheck,
  ClipboardCheck,
  Download,
  GraduationCap,
  Link2,
  PlayCircle,
  Repeat,
  RotateCcw,
  Search,
  X,
  type LucideIcon,
} from 'lucide-react';
import { Input, SourceChip } from '../../components/ui';
import { cn } from '../../lib/utils';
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
  onOpenLinkConfig?: () => void;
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

const TASK_TYPE_ICONS: Readonly<Record<CourseTaskType, LucideIcon>> = Object.freeze({
  study: GraduationCap,
  homework: ClipboardCheck,
  visits: Repeat,
  video_time: PlayCircle,
  read_time: BookOpen,
  download: Download,
});

function useHorizontalFadeHints(ref: RefObject<HTMLDivElement | null>, depKey: string | number) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;

    const supportsScrollTimeline =
      typeof CSS !== 'undefined'
      && typeof CSS.supports === 'function'
      && CSS.supports('animation-timeline', 'scroll(self inline)');
    if (supportsScrollTimeline) return undefined;

    const syncFades = () => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 2) {
        el.classList.remove('has-fade-start', 'has-fade-end');
        return;
      }
      el.classList.toggle('has-fade-start', el.scrollLeft > 4);
      el.classList.toggle('has-fade-end', el.scrollLeft < maxScroll - 4);
    };

    syncFades();
    el.addEventListener('scroll', syncFades, { passive: true });
    window.addEventListener('resize', syncFades, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncFades);
      ro.observe(el);
    }

    return () => {
      el.removeEventListener('scroll', syncFades);
      window.removeEventListener('resize', syncFades);
      ro?.disconnect();
    };
  }, [ref, depKey]);
}

export function CourseListToolbar({
  taskType,
  onTaskTypeChange,
  disabled,
  canSelect,
  isLinkMode,
  linkModeHint,
  onOpenLinkConfig,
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
  const modeScrollerRef = useRef<HTMLDivElement | null>(null);
  const modeButtonRefs = useRef<Partial<Record<CourseTaskType, HTMLButtonElement | null>>>({});
  const chipsScrollerRef = useRef<HTMLDivElement | null>(null);

  const visibleSourceChips = selectedCourseObjects.slice(0, MAX_VISIBLE_SOURCE_CHIPS);
  const overflowChipCount = Math.max(0, selectedCourseObjects.length - visibleSourceChips.length);

  useHorizontalFadeHints(modeScrollerRef, taskType);
  useHorizontalFadeHints(chipsScrollerRef, selectedCourseObjects.length);

  useEffect(() => {
    const activeBtn = modeButtonRefs.current[taskType];
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
  }, [taskType]);

  const handleModeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      if (disabled) return;

      let nextIndex: number;
      if (event.key === 'ArrowRight') {
        nextIndex = (currentIndex + 1) % TASK_TYPE_ORDER.length;
      } else if (event.key === 'ArrowLeft') {
        nextIndex = (currentIndex - 1 + TASK_TYPE_ORDER.length) % TASK_TYPE_ORDER.length;
      } else if (event.key === 'Home') {
        nextIndex = 0;
      } else if (event.key === 'End') {
        nextIndex = TASK_TYPE_ORDER.length - 1;
      } else {
        return;
      }

      event.preventDefault();
      const nextType = TASK_TYPE_ORDER[nextIndex];
      onTaskTypeChange(nextType);
      modeButtonRefs.current[nextType]?.focus();
    },
    [disabled, onTaskTypeChange],
  );

  const filterOptions: ReadonlyArray<{
    value: SelectionFilter;
    label: string;
    count: number;
    highlightCount?: boolean;
  }> = [
    { value: 'all', label: '全部', count: totalCount },
    { value: 'selected', label: '已选', count: selectedCount, highlightCount: selectedCount > 0 },
    { value: 'unselected', label: '未选', count: unselectedCount },
  ];

  const selectAllDisabled = !canSelect || isLinkMode || filteredCount === 0;
  const clearDisabled = !canSelect || isLinkMode || selectedCount === 0;

  return (
    <>
      {/* 一级：任务模式色调胶囊轨（桌面居中紧凑、移动端单行顺滑横滑 + 边缘渐隐提示） */}
      <div className="min-w-0 shrink-0 border-b border-outline-variant/40 px-3.5 pb-2.5 pt-3 sm:px-5 sm:pb-3 sm:pt-3.5">
        <div
          ref={modeScrollerRef}
          className="no-scrollbar scroll-fade-x flex max-w-full min-w-0 items-center overflow-x-auto overscroll-x-contain py-0.5 snap-x snap-proximity"
        >
          <div
            role="group"
            aria-label="执行功能"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-surface-container p-1"
          >
            {TASK_TYPE_ORDER.map((type, index) => {
              const Icon = TASK_TYPE_ICONS[type];
              const selected = taskType === type;
              return (
                <button
                  key={type}
                  ref={(node) => {
                    modeButtonRefs.current[type] = node;
                  }}
                  type="button"
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() => onTaskTypeChange(type)}
                  onKeyDown={(event) => handleModeKeyDown(event, index)}
                  className={cn(
                    'course-mode-btn md-state-layer inline-flex h-8 shrink-0 snap-start select-none items-center gap-1.5 rounded-full border px-3 text-[13px] leading-none',
                    'transition-[background-color,color,border-color] duration-150 ease-md-emphasized',
                    'disabled:pointer-events-none disabled:opacity-38',
                    selected
                      ? 'border-primary/15 bg-secondary-container font-semibold text-on-secondary-container'
                      : 'border-transparent bg-transparent font-medium text-on-surface-variant hover:text-on-surface',
                  )}
                >
                  <Icon
                    className={cn(
                      'h-3.5 w-3.5 shrink-0',
                      selected ? 'text-primary' : 'text-on-surface-variant/85',
                    )}
                    aria-hidden="true"
                  />
                  <span className="whitespace-nowrap">{COURSE_TOOL_LABELS[type]}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 二级：搜索、筛选与批量操作栏（移动端滚动时吸顶常驻；基于容器查询自适应单/双行） */}
      <div className="course-toolbar-container min-w-0 shrink-0 border-b border-outline-variant/45 bg-app-canvas/95 px-3.5 py-2.5 backdrop-blur-md sm:px-5 sm:py-3 max-[839px]:sticky max-[839px]:top-0 max-[839px]:z-10">
        <div className="course-toolbar-controls">
          {/* 搜索输入框：桌面端内置 / 快捷键提示，输入后切换清除按钮 */}
          <div className="course-toolbar-search relative">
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
              placeholder="搜索课程名或 ID"
              aria-label="搜索课程"
              className="h-9 border-transparent bg-surface-container pl-9 pr-9 text-[13.5px] hover:bg-surface-container-high/80 focus:bg-app-canvas sm:text-[13px] [@media(pointer:coarse)]:h-10"
            />
            {query ? (
              <button
                type="button"
                onClick={() => onQueryChange('')}
                aria-label="清空搜索"
                className="md-state-layer absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : (
              <kbd
                aria-hidden="true"
                className="kbd-chip pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 sm:inline-flex"
              >
                /
              </kbd>
            )}
          </div>

          {/* 筛选分段切换器 + 批量操作（低视觉噪音、触控友好、320px+ 不拥挤） */}
          <div className="course-toolbar-actions">
            <div
              role="group"
              aria-label="课程筛选"
              className="course-toolbar-filter-track inline-flex items-center rounded-full bg-surface-container p-0.5"
            >
              {filterOptions.map((option) => {
                const active = selectionFilter === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectionFilterChange(option.value)}
                    className={cn(
                      'course-filter-btn md-state-layer inline-flex h-8 items-center justify-center gap-1 rounded-full border px-2.5 text-xs leading-none',
                      'transition-[background-color,color,box-shadow,border-color] duration-150 ease-md-emphasized',
                      active
                        ? 'border-outline-variant/45 bg-app-canvas font-semibold text-on-surface shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:bg-surface-container-high'
                        : 'border-transparent font-medium text-on-surface-variant hover:text-on-surface',
                    )}
                  >
                    <span className="whitespace-nowrap">{option.label}</span>
                    <span
                      className={cn(
                        'tnum text-[11px] leading-none',
                        option.highlightCount
                          ? 'rounded-full bg-primary/12 px-1.5 py-0.5 font-semibold text-primary'
                          : active
                            ? 'text-on-surface-variant'
                            : 'text-on-surface-variant/80',
                      )}
                    >
                      {option.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <span
              role="separator"
              aria-orientation="vertical"
              className="course-toolbar-divider h-4 w-px shrink-0 bg-outline-variant/60"
            />

            <div role="group" aria-label="批量操作" className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={onSelectAllVisible}
                disabled={selectAllDisabled}
                title="Ctrl+A / ⌘A 全选当前可见课程"
                aria-keyshortcuts="Control+A Meta+A"
                className={cn(
                  'course-batch-btn md-state-layer inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-primary',
                  'transition-colors duration-150 ease-md-emphasized',
                  'disabled:pointer-events-none disabled:opacity-38',
                )}
              >
                <CheckCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="whitespace-nowrap">全选</span>
              </button>
              <button
                type="button"
                onClick={onClearSelection}
                disabled={clearDisabled}
                className={cn(
                  'course-batch-btn md-state-layer inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium text-on-surface-variant hover:text-error',
                  'transition-colors duration-150 ease-md-emphasized',
                  'disabled:pointer-events-none disabled:opacity-38',
                )}
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="whitespace-nowrap">清空</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 三级上下文条：已选课程摘要（非吸顶，避免移动端占满首屏） */}
      {!isLinkMode && selectedCourseObjects.length > 0 && (
        <div className="min-w-0 shrink-0 border-b border-outline-variant/40 bg-surface-container-low/55 px-3.5 py-2 sm:px-5">
          <div
            ref={chipsScrollerRef}
            aria-label="已选课程摘要"
            className="no-scrollbar scroll-fade-x flex min-w-0 items-center gap-1.5 overflow-x-auto overscroll-x-contain py-0.5"
          >
            {visibleSourceChips.map((course) => (
              <SourceChip
                key={course.courseId}
                icon={<BookOpen className="h-3.5 w-3.5" />}
                disabled={!canSelect}
                removeLabel={`移除已选课程 ${course.courseId}`}
                onRemove={() => onRemoveSelectedCourse(course.courseId)}
                className="h-7 max-w-[220px] shrink-0 rounded-full border border-outline-variant/65 bg-app-canvas px-2.5 dark:bg-surface-container-high"
              >
                {course.title}
              </SourceChip>
            ))}
            {overflowChipCount > 0 && (
              <span className="shrink-0 rounded-full bg-surface-container-high px-2.5 py-1 text-xs font-medium text-on-surface-variant tnum">
                等 {overflowChipCount} 门
              </span>
            )}
          </div>
        </div>
      )}

      {/* 按链接模式联动提示 */}
      {isLinkMode && (
        <div className="min-w-0 shrink-0 border-b border-outline-variant/40 px-3.5 py-2.5 sm:px-5">
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] bg-secondary-container/60 px-3.5 py-2.5 text-[13px] text-on-secondary-container"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{linkModeHint}</span>
            </span>
            {onOpenLinkConfig && (
              <button
                type="button"
                onClick={onOpenLinkConfig}
                className="md-state-layer inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-primary px-3 text-xs font-medium text-on-primary"
              >
                <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>粘贴链接</span>
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export default CourseListToolbar;
