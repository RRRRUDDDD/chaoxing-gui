import { memo } from 'react';
import { MonitorPlay, Radio } from 'lucide-react';
import { Badge, Progress } from '../../components/ui';

export interface ActiveJob {
  job_type?: string;
  job_name?: string;
  course_name?: string;
  progress?: number | string;
  current_time?: number | string | null;
  duration?: number | string | null;
}

export type ActiveJobEntry = [string, ActiveJob];

export interface ActiveJobsCardProps {
  activeJobs?: ActiveJobEntry[];
}

export function formatTime(seconds: number | string | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds === '') return '--:--';
  const num = Number(seconds);
  if (!Number.isFinite(num) || num < 0) return '--:--';
  const totalSeconds = Math.floor(num);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const ActiveJobsCard = memo(function ActiveJobsCard({ activeJobs = [] }: ActiveJobsCardProps) {
  if (!Array.isArray(activeJobs) || activeJobs.length === 0) return null;

  const liveCount = activeJobs.filter(([, job]) => job?.job_type === 'live').length;
  const heading = liveCount === activeJobs.length
    ? '正在观看直播'
    : liveCount > 0
      ? '正在学习视频 / 直播'
      : '正在播放视频';

  return (
    <section
      aria-label={heading}
      className="rounded-[20px] bg-app-card-tonal p-5"
    >
      <div className="mb-3.5 flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-on-surface">
          <MonitorPlay className="h-4 w-4 text-primary" aria-hidden="true" />
          <span>{heading}</span>
        </h2>
        <Badge variant="primary" size="sm" className="tnum">
          {activeJobs.length} 项进行中
        </Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {activeJobs.map(([jobKey, job]) => {
          const rawPct = Number(job?.progress);
          const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
          const isLive = job?.job_type === 'live';
          const currentLabel = formatTime(job?.current_time);
          const durationLabel = formatTime(job?.duration);

          return (
            <div
              key={jobKey}
              className="flex flex-col justify-between gap-3 rounded-[16px] bg-app-canvas p-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {isLive ? (
                      <Badge variant="primary" size="sm">
                        <Radio className="h-3 w-3" aria-hidden="true" />
                        直播
                      </Badge>
                    ) : (
                      <Badge variant="neutral" size="sm">视频</Badge>
                    )}
                    <h3
                      className="truncate text-sm font-medium text-on-surface"
                      title={job?.job_name || '未知任务'}
                    >
                      {job?.job_name || '未知任务'}
                    </h3>
                  </div>
                  {job?.course_name && (
                    <p
                      className="mt-1 truncate text-xs text-on-surface-variant"
                      title={job.course_name}
                    >
                      {job.course_name}
                    </p>
                  )}
                </div>

                <span className="shrink-0 text-sm font-semibold text-primary tnum">
                  {Math.round(pct)}%
                </span>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between font-mono text-[11px] text-on-surface-variant tnum">
                  <span>{currentLabel} / {durationLabel}</span>
                  <span>{isLive ? '实时同步' : '播放进度'}</span>
                </div>
                <Progress
                  value={pct}
                  max={100}
                  size="md"
                  ariaLabel={`${job?.job_name || '视频任务'}进度`}
                />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});

export default ActiveJobsCard;
