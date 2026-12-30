import { memo, type ComponentType } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardEdit,
  Clock,
  FileText,
  Loader2,
  StopCircle,
  XCircle,
} from 'lucide-react';
import { Badge, CopyButton } from '../../components/ui';
import { chapterState, resultLabels } from '../../lib/taskPolling';
import { cn } from '../../lib/utils';

export interface ChapterItem {
  id: string;
  title: string;
  status?: string;
  has_finished?: boolean;
}

export interface HomeworkItem {
  id?: string;
  name: string;
  deadline?: string;
  status?: string;
  saved?: boolean;
  submitted?: boolean;
  total_questions?: number;
  solved_count?: number;
  unsupported_numbers?: (number | string)[];
  undecodable_numbers?: (number | string)[];
  unanswered_numbers?: (number | string)[];
  message?: string;
}

export interface CourseVerification {
  status?: string;
  reason?: string;
}

export interface MonitorCourseDetail {
  id: string;
  title: string;
  status?: string;
  chapters?: ChapterItem[];
  homeworks?: HomeworkItem[];
  verification?: CourseVerification | null;
  homework_notice?: string;
  homework_error?: string;
}

export interface ChapterCourseRowProps {
  course: MonitorCourseDetail;
  doneCount: number;
  open: boolean;
  currentCourse: string;
  currentChapter: string;
  onToggle: (courseId: string) => void;
  registerRowRef: (key: string, el: HTMLElement | null) => void;
}

export interface StatusIconProps {
  status?: string;
  className?: string;
}

interface VerificationBadgeInfo {
  text: string;
  variant: 'success' | 'warning' | 'neutral';
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
}

const labelsMap: Record<string, string> = resultLabels;

export function statusToneClass(state?: string): string {
  if (state === 'error') return 'text-error';
  if (state === 'skipped' || state === 'partial') return 'text-warning';
  if (state === 'completed') return 'text-tertiary';
  if (state === 'running') return 'text-primary';
  return 'text-on-surface-variant';
}

export function StatusIcon({ status, className = 'h-4 w-4' }: StatusIconProps) {
  switch (status) {
    case 'running':
      return <Loader2 className={cn(className, 'animate-spin text-primary')} aria-hidden="true" />;
    case 'completed':
      return <CheckCircle2 className={cn(className, 'text-tertiary')} aria-hidden="true" />;
    case 'empty':
      return <FileText className={cn(className, 'text-on-surface-variant')} aria-hidden="true" />;
    case 'partial':
    case 'skipped':
      return <AlertCircle className={cn(className, 'text-warning')} aria-hidden="true" />;
    case 'error':
      return <XCircle className={cn(className, 'text-error')} aria-hidden="true" />;
    case 'cancelled':
      return <StopCircle className={cn(className, 'text-on-surface-variant')} aria-hidden="true" />;
    default:
      return <Clock className={cn(className, 'text-on-surface-variant')} aria-hidden="true" />;
  }
}

export function collectManualHomeworkNumbers(hw?: HomeworkItem | null): string[] {
  const sections: string[] = [];
  if (Array.isArray(hw?.unsupported_numbers) && hw.unsupported_numbers.length > 0) {
    sections.push(`暂不支持题型：第 ${hw.unsupported_numbers.join('、')} 题`);
  }
  if (Array.isArray(hw?.undecodable_numbers) && hw.undecodable_numbers.length > 0) {
    sections.push(`加密字体未解码：第 ${hw.undecodable_numbers.join('、')} 题`);
  }
  if (Array.isArray(hw?.unanswered_numbers) && hw.unanswered_numbers.length > 0) {
    sections.push(`未解答题号：第 ${hw.unanswered_numbers.join('、')} 题`);
  }
  return sections;
}

function getVerificationBadge(verification?: CourseVerification | null): VerificationBadgeInfo {
  switch (verification?.status) {
    case 'confirmed':
      return { text: '平台已确认完成', variant: 'success', icon: CheckCircle2 };
    case 'pending':
      return { text: '平台仍有未完成任务', variant: 'warning', icon: AlertCircle };
    case 'cancelled':
      return { text: '平台复核已停止', variant: 'neutral', icon: StopCircle };
    default:
      return { text: '执行已结束，平台完成状态未确认', variant: 'warning', icon: Clock };
  }
}

export const ChapterCourseRow = memo(function ChapterCourseRow({
  course,
  doneCount,
  open,
  currentCourse,
  currentChapter,
  onToggle,
  registerRowRef,
}: ChapterCourseRowProps) {
  const chapters = Array.isArray(course.chapters) ? course.chapters : [];
  const homeworks = Array.isArray(course.homeworks) ? course.homeworks : [];
  const total = chapters.length;
  const savedHomeworks = homeworks.filter((hw) => hw.saved || hw.submitted).length;
  const hasUnsentSaved = homeworks.some((hw) => hw.saved && !hw.submitted);
  const expandable = total > 0 || homeworks.length > 0;
  const verificationBadge = course.verification ? getVerificationBadge(course.verification) : null;
  const VerificationIcon = verificationBadge?.icon;

  return (
    <div
      ref={(el) => registerRowRef(`course:${course.id}`, el)}
      className="overflow-hidden rounded-[12px] border border-outline-variant/50 bg-app-canvas"
    >
      {expandable ? (
        <button
          type="button"
          onClick={() => onToggle(course.id)}
          aria-expanded={open}
          className="md-state-layer flex w-full flex-col gap-2 px-4 py-3.5 text-left sm:flex-row sm:items-center sm:gap-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <StatusIcon status={course.status} />
            <span className="min-w-0 flex-1 break-words text-sm font-medium text-on-surface" title={course.title}>
              {course.title}
            </span>
            <span className="sm:hidden">
              {open
                ? <ChevronDown className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
                : <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-7 sm:shrink-0 sm:pl-0">
            <span className={cn('shrink-0 text-xs font-medium', statusToneClass(course.status))}>
              {(course.status && labelsMap[course.status]) || '等待中'}
            </span>
            {total > 0 && (
              <Badge variant="neutral" size="sm" className="tnum">
                {doneCount} / {total} 章节
              </Badge>
            )}
            {homeworks.length > 0 && (
              <Badge variant="warning" size="sm" className="tnum">
                独立作业 {savedHomeworks} / {homeworks.length}
              </Badge>
            )}
            <span className="hidden sm:inline-flex">
              {open
                ? <ChevronDown className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
                : <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />}
            </span>
          </div>
        </button>
      ) : (
        <div className="flex w-full items-center gap-3 px-4 py-3.5 text-left">
          <StatusIcon status={course.status} />
          <span className="min-w-0 flex-1 break-words text-sm font-medium text-on-surface" title={course.title}>
            {course.title}
          </span>
          <span className={cn('shrink-0 text-xs font-medium', statusToneClass(course.status))}>
            {(course.status && labelsMap[course.status]) || '等待中'}
          </span>
        </div>
      )}

      {verificationBadge && VerificationIcon && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3" role="status">
          <Badge variant={verificationBadge.variant} size="sm">
            <VerificationIcon className="h-3 w-3" aria-hidden="true" />
            {verificationBadge.text}
          </Badge>
          {course.verification?.reason && (
            <span className="min-w-0 break-words text-xs text-on-surface-variant">
              {course.verification.reason}
            </span>
          )}
        </div>
      )}

      {course.homework_notice && (
        <p role="status" className="flex items-start gap-1.5 px-4 pb-2.5 text-xs text-warning">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{course.homework_notice}</span>
        </p>
      )}

      {course.homework_error && (
        <p role="alert" className="flex items-start gap-1.5 px-4 pb-2.5 text-xs text-error">
          <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{course.homework_error}</span>
        </p>
      )}

      {open && total > 0 && (
        <ol className="mx-3 mb-3 space-y-1 rounded-[12px] bg-app-canvas p-2">
          {chapters.map((chapter, idx) => {
            const state = chapterState(chapter);
            const isCurrent = state === 'running' || (
              currentCourse === course.title && currentChapter && currentChapter === chapter.title
            );
            return (
              <li
                key={chapter.id}
                ref={(el) => registerRowRef(`chapter:${course.id}:${chapter.id}`, el)}
                className={cn(
                  'flex items-center gap-3 rounded-[10px] px-2.5 py-2 text-[13px]',
                  isCurrent && 'bg-secondary-container/60 font-medium text-on-secondary-container',
                )}
              >
                <span className="w-6 shrink-0 font-mono text-[11px] text-on-surface-variant tnum">
                  {idx + 1}.
                </span>
                <span className="min-w-0 flex-1 break-words text-on-surface">{chapter.title}</span>
                <span className={cn('flex shrink-0 items-center gap-1 text-xs', statusToneClass(state))}>
                  <StatusIcon status={state} className="h-3.5 w-3.5" />
                  {labelsMap[state] || '等待中'}
                </span>
              </li>
            );
          })}
        </ol>
      )}

      {open && homeworks.length > 0 && (
        <div className="mx-3 mb-3 space-y-2.5 rounded-[12px] bg-warning-container/45 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-on-surface">
              <ClipboardEdit className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              独立作业 ({savedHomeworks} / {homeworks.length})
            </span>
            {hasUnsentSaved && (
              <span className="flex items-center gap-1 text-on-warning-container">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                存在仅暂存作业，请前往学习通核对后交卷
              </span>
            )}
          </div>

          <ul className="space-y-2">
            {homeworks.map((hw, idx) => {
              const manualSections = collectManualHomeworkNumbers(hw);
              const copyText = manualSections.length > 0
                ? `${course.title} · ${hw.name}\n${manualSections.join('\n')}`
                : '';

              return (
                <li key={hw.id || idx} className="space-y-1.5 rounded-[10px] bg-app-canvas p-3 text-xs">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="break-words text-[13px] font-medium text-on-surface">{hw.name}</p>
                      {hw.deadline && <p className="mt-0.5 text-[11px] text-on-surface-variant">{hw.deadline}</p>}
                    </div>
                    <span className={cn('flex shrink-0 items-center gap-1 text-xs', statusToneClass(hw.status))}>
                      <StatusIcon status={hw.status} className="h-3.5 w-3.5" />
                      {(hw.status && labelsMap[hw.status]) || '等待中'}
                    </span>
                  </div>

                  {(hw.total_questions ?? 0) > 0 && (
                    <p className="text-on-surface-variant tnum">
                      答题统计：{hw.solved_count ?? 0} / {hw.total_questions} 题
                      {hw.submitted ? '（已提交）' : hw.saved ? '（已暂存，未交卷）' : '（未保存）'}
                    </p>
                  )}

                  {manualSections.length > 0 && (
                    <div className="space-y-1 rounded-[8px] bg-warning-container/60 px-2.5 py-2 text-on-warning-container">
                      {manualSections.map((line) => (
                        <p key={line} className="selectable-content">{line}</p>
                      ))}
                      <div className="pt-1">
                        <CopyButton
                          text={copyText}
                          label="复制需补答题号"
                          copiedLabel="已复制题号"
                          variant="tonal"
                          size="xs"
                        />
                      </div>
                    </div>
                  )}

                  {hw.message && (hw.status === 'error' || hw.status === 'skipped' || !hw.total_questions) && (
                    <p className={hw.status === 'error' ? 'text-error' : 'text-on-surface-variant'}>
                      {hw.message}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
});

export default ChapterCourseRow;
