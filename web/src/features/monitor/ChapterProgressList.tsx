import { memo, useCallback, useMemo, useRef, useState } from 'react';
import { BookOpen, Crosshair } from 'lucide-react';
import { Badge, Button, EmptyState, FilterChip } from '../../components/ui';
import { chapterState } from '../../lib/taskPolling';
import {
  ChapterCourseRow,
  collectManualHomeworkNumbers,
  type MonitorCourseDetail,
} from './ChapterCourseRow';

export type ChapterFilter = 'all' | 'running' | 'issues' | 'completed';

export interface ChapterProgressListProps {
  courses?: readonly MonitorCourseDetail[];
  expandedCourses?: Set<string>;
  onToggleCourse?: (courseId: string) => void;
  currentCourse?: string;
  currentChapter?: string;
  filter?: ChapterFilter;
  onFilterChange?: (nextFilter: ChapterFilter) => void;
}

const ISSUE_STATES = new Set(['error', 'partial', 'skipped']);
const DONE_STATES = new Set(['completed', 'empty']);

function courseMatchesFilter(course: MonitorCourseDetail, filter: ChapterFilter): boolean {
  if (filter === 'all') return true;
  const chapters = Array.isArray(course.chapters) ? course.chapters : [];
  const homeworks = Array.isArray(course.homeworks) ? course.homeworks : [];

  if (filter === 'running') {
    return course.status === 'running' || chapters.some((ch) => chapterState(ch) === 'running');
  }
  if (filter === 'issues') {
    const verificationUnconfirmed = course.verification && course.verification.status !== 'confirmed';
    const hasChapterIssue = chapters.some((ch) => ISSUE_STATES.has(chapterState(ch)));
    const hasHwIssue = homeworks.some((hw) => (
      (hw.status ? ISSUE_STATES.has(hw.status) : false) || collectManualHomeworkNumbers(hw).length > 0
    ));
    return (course.status ? ISSUE_STATES.has(course.status) : false)
      || Boolean(verificationUnconfirmed)
      || hasChapterIssue
      || hasHwIssue;
  }
  if (filter === 'completed') {
    return course.status ? DONE_STATES.has(course.status) : false;
  }
  return true;
}

export const ChapterProgressList = memo(function ChapterProgressList({
  courses = [],
  expandedCourses,
  onToggleCourse,
  currentCourse = '',
  currentChapter = '',
  filter: controlledFilter,
  onFilterChange,
}: ChapterProgressListProps) {
  const [internalFilter, setInternalFilter] = useState<ChapterFilter>('all');
  const [internalExpanded, setInternalExpanded] = useState<Set<string>>(() => new Set());
  const rowRefs = useRef<Map<string, HTMLElement>>(new Map());

  const activeFilter = controlledFilter ?? internalFilter;
  const setFilter = useCallback((next: ChapterFilter) => {
    if (onFilterChange) onFilterChange(next);
    else setInternalFilter(next);
  }, [onFilterChange]);

  const activeExpanded = expandedCourses ?? internalExpanded;
  const toggleCourse = useCallback((courseId: string) => {
    if (onToggleCourse) {
      onToggleCourse(courseId);
      return;
    }
    setInternalExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(courseId)) next.delete(courseId);
      else next.add(courseId);
      return next;
    });
  }, [onToggleCourse]);

  const registerRowRef = useCallback((key: string, el: HTMLElement | null) => {
    if (el) rowRefs.current.set(key, el);
    else rowRefs.current.delete(key);
  }, []);

  const filterCounts = useMemo(() => ({
    all: courses.length,
    running: courses.filter((c) => courseMatchesFilter(c, 'running')).length,
    issues: courses.filter((c) => courseMatchesFilter(c, 'issues')).length,
    completed: courses.filter((c) => courseMatchesFilter(c, 'completed')).length,
  }), [courses]);

  const visibleCourses = useMemo(
    () => courses.filter((course) => courseMatchesFilter(course, activeFilter)),
    [courses, activeFilter],
  );

  const courseDoneCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const course of courses) {
      const done = Array.isArray(course.chapters)
        ? course.chapters.filter((ch) => DONE_STATES.has(chapterState(ch))).length
        : 0;
      counts.set(course.id, done);
    }
    return counts;
  }, [courses]);

  const locateCurrentChapter = useCallback(() => {
    const targetCourse = courses.find(
      (c) => c.status === 'running' || (currentCourse && c.title === currentCourse),
    );
    if (!targetCourse) return;
    if (activeFilter !== 'all' && !courseMatchesFilter(targetCourse, activeFilter)) {
      setFilter('all');
    }
    if (!activeExpanded.has(targetCourse.id)) {
      toggleCourse(targetCourse.id);
    }
    const chapters = Array.isArray(targetCourse.chapters) ? targetCourse.chapters : [];
    const targetChapter = chapters.find(
      (ch) => chapterState(ch) === 'running' || (currentChapter && ch.title === currentChapter),
    );
    const key = targetChapter ? `chapter:${targetCourse.id}:${targetChapter.id}` : `course:${targetCourse.id}`;
    requestAnimationFrame(() => {
      const node = rowRefs.current.get(key) || rowRefs.current.get(`course:${targetCourse.id}`);
      if (node && typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }, [courses, currentCourse, currentChapter, activeFilter, activeExpanded, setFilter, toggleCourse]);

  const hasLocatableCurrent = Boolean(
    currentCourse || courses.some((c) => c.status === 'running'),
  );

  if (!courses.length) {
    return (
      <section aria-label="课程明细" className="rounded-[16px] bg-app-card-tonal p-4 sm:p-5">
        <EmptyState
          icon={<BookOpen className="h-5 w-5" />}
          title="暂无课程明细"
          description="任务启动后，这里将按课程与章节实时展示完成状态和平台复核结果。"
        />
      </section>
    );
  }

  const filterOptions: { id: ChapterFilter; label: string }[] = [
    { id: 'all', label: `全部 (${filterCounts.all})` },
    { id: 'running', label: `进行中 (${filterCounts.running})` },
    { id: 'issues', label: `异常与跳过 (${filterCounts.issues})` },
    { id: 'completed', label: `已完成 (${filterCounts.completed})` },
  ];

  return (
    <section
      aria-label="课程明细"
      className="space-y-3 rounded-[16px] bg-app-card-tonal p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
          <h2 className="text-[15px] font-semibold text-on-surface">课程明细</h2>
          <Badge variant="neutral" size="sm" className="tnum">
            {visibleCourses.length} / {courses.length}
          </Badge>
        </div>

        {hasLocatableCurrent && (
          <Button type="button" variant="text" size="sm" onClick={locateCurrentChapter} className="h-8 px-2.5 text-xs">
            <Crosshair className="h-3.5 w-3.5" aria-hidden="true" />
            定位当前章节
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="课程状态筛选">
        {filterOptions.map((item) => (
          <FilterChip
            key={item.id}
            selected={activeFilter === item.id}
            onClick={() => setFilter(item.id)}
            className="tnum"
          >
            {item.label}
          </FilterChip>
        ))}
      </div>

      {visibleCourses.length === 0 ? (
        <EmptyState
          compact
          icon={<BookOpen className="h-5 w-5" />}
          title="当前筛选下无匹配课程"
          description="可切换回「全部」查看完整课程进度。"
          action={
            <Button type="button" variant="tonal" size="sm" onClick={() => setFilter('all')}>
              查看全部课程
            </Button>
          }
        />
      ) : (
        <div className="space-y-2.5">
          {visibleCourses.map((course) => (
            <ChapterCourseRow
              key={course.id}
              course={course}
              doneCount={courseDoneCounts.get(course.id) ?? 0}
              open={activeExpanded.has(course.id)}
              currentCourse={currentCourse}
              currentChapter={currentChapter}
              onToggle={toggleCourse}
              registerRowRef={registerRowRef}
            />
          ))}
        </div>
      )}
    </section>
  );
});

export default ChapterProgressList;
