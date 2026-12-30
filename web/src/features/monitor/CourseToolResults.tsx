import { memo } from 'react';
import { Badge, CopyButton } from '../../components/ui';
import { resultLabels } from '../../lib/taskPolling';

export interface CourseToolResultItem {
  id?: string;
  name?: string;
  course_title?: string;
  status?: string;
  message?: string;
  submitted?: number | boolean;
  before?: number | null;
  after?: number | null;
  seconds?: number | null;
  bytes?: number | null;
  path?: string;
  total_questions?: number | null;
  solved_count?: number | null;
  saved?: boolean;
  unsupported_numbers?: (number | string)[];
  undecodable_numbers?: (number | string)[];
  unanswered_numbers?: (number | string)[];
}

export interface CourseToolResultsProps {
  results?: CourseToolResultItem[];
  taskType?: string;
}

const labelsMap: Record<string, string> = resultLabels;

export function formatToolAmount(value: number | string | null | undefined, unit = ''): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '未知';
  const number = Math.max(0, Number(value));
  if (unit === '字节') {
    const scale = number > 0 ? Math.min(3, Math.floor(Math.log(number) / Math.log(1024))) : 0;
    return `${(number / (1024 ** scale)).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ${['B', 'KB', 'MB', 'GB'][Math.max(0, scale)]}`;
  }
  return `${number.toLocaleString('zh-CN', { maximumFractionDigits: unit === '分钟' ? 2 : 1 })}${unit ? ` ${unit}` : ''}`;
}

function resultBadgeVariant(status?: string): 'error' | 'success' | 'warning' | 'neutral' {
  if (status === 'error') return 'error';
  if (status === 'completed') return 'success';
  if (status === 'partial' || status === 'skipped') return 'warning';
  return 'neutral';
}

function collectManualLines(result: CourseToolResultItem): string[] {
  const lines: string[] = [];
  if (Array.isArray(result.unsupported_numbers) && result.unsupported_numbers.length > 0) {
    lines.push(`暂不支持题型（需人工补答）：第 ${result.unsupported_numbers.join('、')} 题`);
  }
  if (Array.isArray(result.undecodable_numbers) && result.undecodable_numbers.length > 0) {
    lines.push(`加密字体未解码（需人工补答）：第 ${result.undecodable_numbers.join('、')} 题`);
  }
  if (Array.isArray(result.unanswered_numbers) && result.unanswered_numbers.length > 0) {
    lines.push(`未解答题号（需人工补答）：第 ${result.unanswered_numbers.join('、')} 题`);
  }
  return lines;
}

export const CourseToolResults = memo(function CourseToolResults({
  results = [],
  taskType,
}: CourseToolResultsProps) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const isHomeworkTask = taskType === 'homework';

  return (
    <section
      aria-label="工具执行结果"
      className="rounded-[20px] bg-app-card-tonal p-5"
    >
      <div className="mb-3.5 flex items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-on-surface">执行结果</h2>
        <Badge variant="neutral" size="sm" className="tnum">
          共 {results.length} 项
        </Badge>
      </div>

      <ul className="space-y-2.5">
        {results.map((result, index) => {
          const manualLines = isHomeworkTask ? collectManualLines(result) : [];
          const manualCopyText = manualLines.length > 0
            ? `${result.course_title ? `${result.course_title} · ` : ''}${result.name || '独立作业'}\n${manualLines.join('\n')}`
            : '';

          return (
            <li
              key={`${result.id || index}-${index}`}
              className="space-y-2 rounded-[16px] bg-app-canvas p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="break-words text-sm font-medium text-on-surface">{result.name}</p>
                  {result.course_title && (
                    <p className="mt-0.5 text-xs text-on-surface-variant">{result.course_title}</p>
                  )}
                </div>
                <Badge variant={resultBadgeVariant(result.status)} size="sm">
                  {(result.status && labelsMap[result.status]) || result.status}
                </Badge>
              </div>

              {result.message && (
                <p
                  className={
                    result.status === 'error'
                      ? 'whitespace-pre-wrap text-xs leading-relaxed text-error'
                      : 'whitespace-pre-wrap text-xs leading-relaxed text-on-surface-variant'
                  }
                >
                  {result.message}
                </p>
              )}

              {taskType === 'visits' && (
                <dl className="grid grid-cols-1 gap-2 rounded-[12px] bg-surface-container p-3 text-xs sm:grid-cols-3">
                  <div>
                    <dt className="text-on-surface-variant">已提交次数</dt>
                    <dd className="mt-1 font-semibold text-on-surface tnum">
                      {formatToolAmount(typeof result.submitted === 'number' ? result.submitted : null, '次')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-on-surface-variant">平台次数（开始）</dt>
                    <dd className="mt-1 font-semibold text-on-surface tnum">
                      {result.before == null ? '不可用' : formatToolAmount(result.before, '次')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-on-surface-variant">平台次数（结束）</dt>
                    <dd className="mt-1 font-semibold text-on-surface tnum">
                      {result.after == null ? '不可用' : formatToolAmount(result.after, '次')}
                    </dd>
                  </div>
                </dl>
              )}

              {result.seconds != null && (
                <p className="text-xs text-on-surface-variant tnum">
                  已记录时长：{formatToolAmount(result.seconds, '秒')}
                </p>
              )}

              {result.bytes != null && (
                <p className="text-xs text-on-surface-variant tnum">
                  已保存：{formatToolAmount(result.bytes, '字节')}
                </p>
              )}

              {result.path && (
                <p className="selectable-content break-all font-mono text-[11px] text-on-surface-variant">
                  {result.path}
                </p>
              )}

              {isHomeworkTask && result.total_questions != null && (
                <div className="space-y-1.5 rounded-[12px] bg-surface-container p-3 text-xs text-on-surface">
                  <p className="font-medium tnum">
                    暂存统计：{result.solved_count ?? 0} / {result.total_questions} 题
                    {result.submitted ? '（已提交）' : result.saved ? '（已暂存，未交卷）' : '（未暂存）'}
                  </p>
                  {manualLines.map((line) => (
                    <p key={line} className="text-warning">{line}</p>
                  ))}
                  {manualCopyText && (
                    <div className="pt-1">
                      <CopyButton
                        text={manualCopyText}
                        label="复制需补答题号"
                        copiedLabel="已复制题号"
                        variant="tonal"
                        size="xs"
                      />
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
});

export default CourseToolResults;
