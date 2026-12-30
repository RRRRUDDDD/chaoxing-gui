import { useMemo } from 'react';
import { Input, Label, SegmentedButton, Textarea } from '../../components/ui';
import {
  MAX_TOOL_URLS,
  cleanUrlLines,
  isValidHomeworkUrl,
  isValidStudentStudyUrl,
  validateHomeworkUrlOptions,
  validateReadUrlOptions,
  validateVisits,
  type CourseTaskType,
  type ToolOptions,
} from './courseToolHelpers';
import { DownloadDirField } from './DownloadDirField';
import { UrlLineInspector } from './UrlLineInspector';

export interface CourseToolPanelProps {
  taskType: CourseTaskType;
  options: ToolOptions;
  onOptionsChange: (nextOptions: ToolOptions) => void;
  disabled?: boolean;
}

const numberInputCls = 'tnum [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

const VISITS_FIELDS: readonly [keyof Pick<ToolOptions, 'count' | 'interval'>, string, number, string][] = [
  ['count', '每门课程提交次数', 1000, '次'],
  ['interval', '提交间隔（秒）', 3600, '秒'],
];

export function CourseToolPanel({
  taskType,
  options,
  onOptionsChange,
  disabled = false,
}: CourseToolPanelProps) {
  const visitsErrors = useMemo(
    () => (taskType === 'visits' ? validateVisits(options) : { count: '', interval: '' }),
    [taskType, options],
  );
  const videoMode = options.videoMode === 'full_course' ? 'full_course' : 'select';
  const rawVideoSpeed = Number(options.videoSpeed ?? 1.0);
  const videoSpeed = Number.isFinite(rawVideoSpeed) ? Math.min(2.0, Math.max(1.0, rawVideoSpeed)) : 1.0;

  const readMode = options.readMode === 'url' ? 'url' : 'catalog';
  const readValidation = useMemo(
    () => (taskType === 'read_time' && readMode === 'url'
      ? validateReadUrlOptions(options)
      : { urls: '', minutes: '', analysis: null }),
    [taskType, readMode, options],
  );

  const homeworkMode = options.homeworkMode === 'url' ? 'url' : 'catalog';
  const homeworkValidation = useMemo(
    () => (taskType === 'homework' && homeworkMode === 'url'
      ? validateHomeworkUrlOptions(options)
      : { urls: '', analysis: null }),
    [taskType, homeworkMode, options],
  );

  if (taskType === 'homework') {
    return (
      <div className="space-y-4">
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium text-on-surface">目标来源</span>
          <SegmentedButton
            ariaLabel="独立作业来源"
            fullWidth
            size="sm"
            disabled={disabled}
            value={homeworkMode}
            onChange={(value) => {
              if (value === 'catalog' || value === 'url') {
                onOptionsChange({ ...options, homeworkMode: value });
              }
            }}
            options={[
              { value: 'catalog', label: '按课程读取' },
              { value: 'url', label: '按作业链接' },
            ]}
          />
        </div>
        {homeworkMode === 'catalog' ? (
          <p className="text-[13px] leading-relaxed text-on-surface-variant">
            先读取所选课程的独立作业与任务随堂测验列表，再勾选待做项批量求解。是否自动交卷受下方提交策略统一控制。
          </p>
        ) : (
          <div className="space-y-2">
            <Label htmlFor="homework-urls">作业链接（每行一条，最多 50 条）</Label>
            <Textarea
              id="homework-urls"
              rows={4}
              value={options.homeworkUrls ?? ''}
              disabled={disabled}
              onChange={(event) => onOptionsChange({ ...options, homeworkUrls: event.target.value })}
              placeholder="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=...&classId=...&workId=..."
              invalid={Boolean(options.homeworkUrls?.trim() && homeworkValidation.urls)}
              aria-describedby="homework-urls-hint"
              spellCheck={false}
              className="font-mono text-xs leading-relaxed"
            />
            {homeworkValidation.analysis && (
              <UrlLineInspector
                analysis={homeworkValidation.analysis}
                errorText={homeworkValidation.urls}
                emptyHint="支持 dowork 作业页、mycourse/stu（作业/随堂测验）以及 mobilelearn 随堂测验链接，无需勾选课程。"
                disabled={disabled}
                hintId="homework-urls-hint"
                onClean={() => onOptionsChange({
                  ...options,
                  homeworkUrls: cleanUrlLines(options.homeworkUrls, isValidHomeworkUrl, MAX_TOOL_URLS),
                })}
              />
            )}
          </div>
        )}
      </div>
    );
  }

  if (taskType === 'visits') {
    return (
      <div className="space-y-4">
        {VISITS_FIELDS.map(([field, label, max, unit]) => (
          <div key={field} className="space-y-1.5">
            <Label htmlFor={`visits-${field}`}>{label}</Label>
            <Input
              id={`visits-${field}`}
              type="number"
              inputMode="numeric"
              min="1"
              max={max}
              step="1"
              value={options[field]}
              disabled={disabled}
              onChange={(event) => onOptionsChange({ ...options, [field]: event.target.value })}
              invalid={Boolean(visitsErrors[field])}
              aria-describedby={`visits-${field}-hint`}
              className={numberInputCls}
            />
            <p
              id={`visits-${field}-hint`}
              role={visitsErrors[field] ? 'alert' : undefined}
              className={`text-xs ${visitsErrors[field] ? 'text-error' : 'text-on-surface-variant'}`}
            >
              {visitsErrors[field] || `范围 1–${max} ${unit}`}
            </p>
          </div>
        ))}
        <p className="text-[13px] leading-relaxed text-on-surface-variant">
          逐次提交并显示执行结果。平台实际统计可能延迟更新，可在任务进度页查看前后次数对比。
        </p>
      </div>
    );
  }

  if (taskType === 'video_time') {
    return (
      <div className="space-y-4">
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium text-on-surface">执行方式</span>
          <SegmentedButton
            ariaLabel="视频时长方式"
            fullWidth
            size="sm"
            disabled={disabled}
            value={videoMode}
            onChange={(value) => {
              if (value === 'select' || value === 'full_course') {
                onOptionsChange({ ...options, videoMode: value });
              }
            }}
            options={[
              { value: 'select', label: '按列表选择' },
              { value: 'full_course', label: '强制刷满全课' },
            ]}
          />
        </div>
        {videoMode === 'select' ? (
          <p className="text-[13px] leading-relaxed text-on-surface-variant">
            先读取所选课程的音视频列表（含音频与非任务点），再勾选条目并选择增加时长或按原片完整播放 1 遍。
          </p>
        ) : (
          <div className="space-y-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="video-full-speed">播放倍速</Label>
                <span className="font-mono text-xs font-semibold text-primary tnum">
                  {videoSpeed.toFixed(1)}x
                </span>
              </div>
              <input
                id="video-full-speed"
                type="range"
                min="1"
                max="2"
                step="0.1"
                value={videoSpeed}
                disabled={disabled}
                onChange={(event) => onOptionsChange({ ...options, videoSpeed: parseFloat(event.target.value) })}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-surface-container-highest accent-primary"
              />
              <p className="text-xs text-on-surface-variant">范围 1.0–2.0x</p>
            </div>
            <p
              role="note"
              className="rounded-[12px] bg-warning-container px-3 py-2.5 text-xs leading-relaxed text-on-warning-container"
            >
              耗时提示：将重播所选课程全部章节音视频（含非任务点及已完成项），整体耗时较长，请仅在课程考核总观看时长时使用。
            </p>
          </div>
        )}
      </div>
    );
  }

  if (taskType === 'read_time') {
    return (
      <div className="space-y-4">
        <div className="space-y-1.5">
          <span className="block text-[13px] font-medium text-on-surface">目标来源</span>
          <SegmentedButton
            ariaLabel="阅读时长来源"
            fullWidth
            size="sm"
            disabled={disabled}
            value={readMode}
            onChange={(value) => {
              if (value === 'catalog' || value === 'url') {
                onOptionsChange({ ...options, readMode: value });
              }
            }}
            options={[
              { value: 'catalog', label: '按课程读取' },
              { value: 'url', label: '按章节链接' },
            ]}
          />
        </div>
        {readMode === 'catalog' ? (
          <p className="text-[13px] leading-relaxed text-on-surface-variant">
            先读取所选课程的阅读任务与文档列表，再勾选条目并设置每项增加的阅读时长。按实际时间每 30 秒上报一次心跳。
          </p>
        ) : (
          <>
            <div className="space-y-2">
              <Label htmlFor="read-urls">章节链接（每行一条，最多 50 条）</Label>
              <Textarea
                id="read-urls"
                rows={4}
                value={options.readUrls ?? ''}
                disabled={disabled}
                onChange={(event) => onOptionsChange({ ...options, readUrls: event.target.value })}
                placeholder="https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=...&courseId=...&clazzid=..."
                invalid={Boolean(options.readUrls?.trim() && readValidation.urls)}
                aria-describedby="read-urls-hint"
                spellCheck={false}
                className="font-mono text-xs leading-relaxed"
              />
              {readValidation.analysis && (
                <UrlLineInspector
                  analysis={readValidation.analysis}
                  errorText={readValidation.urls}
                  emptyHint="支持 mooc1 / mooc1-2 等 studentstudy 章节链接（自动识别拓展阅读与文档），无需勾选课程。"
                  disabled={disabled}
                  hintId="read-urls-hint"
                  onClean={() => onOptionsChange({
                    ...options,
                    readUrls: cleanUrlLines(options.readUrls, isValidStudentStudyUrl, MAX_TOOL_URLS),
                  })}
                />
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="read-url-minutes">每个链接增加阅读时长（分钟）</Label>
              <Input
                id="read-url-minutes"
                type="number"
                inputMode="decimal"
                min="0.1"
                max="1440"
                step="any"
                value={options.readMinutes ?? '30'}
                disabled={disabled}
                onChange={(event) => onOptionsChange({ ...options, readMinutes: event.target.value })}
                invalid={Boolean(readValidation.minutes)}
                aria-describedby="read-url-minutes-hint"
                className={numberInputCls}
              />
              <p
                id="read-url-minutes-hint"
                role={readValidation.minutes ? 'alert' : undefined}
                className={`text-xs ${readValidation.minutes ? 'text-error' : 'text-on-surface-variant'}`}
              >
                {readValidation.minutes || '范围 0.1–1440 分钟。按实际时间运行，平台统计可能次日更新。'}
              </p>
            </div>
          </>
        )}
      </div>
    );
  }

  if (taskType === 'download') {
    return <DownloadDirField disabled={disabled} />;
  }

  return null;
}

export default CourseToolPanel;
