import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ClipboardEdit,
  Download,
  FileText,
  Loader2,
  MonitorPlay,
  Search,
} from 'lucide-react';
import { validateMinutes } from '../../lib/courseTools';
import { Badge, Button, FilterChip, Input, Label, Switch } from '../../components/ui';
import { loadDownloadDir } from '../../lib/downloadDir';
import { validTaskId } from '../../lib/sessionStore';
import { isTerminalStatus } from '../../lib/taskPolling';
import { cn } from '../../lib/utils';
import { formatToolAmount, type CourseToolResultItem } from './CourseToolResults';

export interface CourseToolResource {
  id: string;
  course_id: string | number;
  name?: string;
  title?: string;
  course_title?: string;
  chapter_title?: string;
  kind?: string;
  status?: string;
  deadline?: string;
  duration?: number | null;
  doable?: boolean;
  watchable?: boolean;
  readable?: boolean;
  downloadable?: boolean;
  expired?: boolean;
  submitted?: boolean;
  not_started?: boolean;
}

export interface CourseToolCurrentProgress {
  name?: string;
  completed?: number;
  total?: number;
  unit?: string;
}

export interface CourseToolData {
  purpose?: string;
  course_ids?: (string | number)[];
  resources?: CourseToolResource[];
  results?: CourseToolResultItem[];
  completed_units?: number;
  total_units?: number;
  unit?: string;
  current?: CourseToolCurrentProgress | null;
  output_dir?: string;
}

export interface CourseToolFollowupPayload {
  task_type: string;
  course_list: string[];
  tool_options: {
    urls?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface CourseToolSelectionProps {
  taskId: string | null;
  taskStatus?: { status?: string; task_type?: string } | null;
  tool?: CourseToolData | null;
  resources: CourseToolResource[];
  isHomeworkList: boolean;
  ready: boolean;
  onStartStudy?: (payload: CourseToolFollowupPayload) => unknown | Promise<unknown>;
  starting?: boolean;
  startError?: string;
  disabled?: boolean;
}

interface ErrorWithResponse {
  message?: string;
  response?: {
    data?: {
      msg?: string;
    };
  };
}

const KINDS: Record<string, string> = {
  video: '视频',
  audio: '音频',
  document: '文档',
  read: '阅读',
  file: '文件',
  homework: '作业',
};

export function CourseToolSelection({
  taskId,
  taskStatus,
  tool,
  resources,
  isHomeworkList,
  ready,
  onStartStudy,
  starting = false,
  startError = '',
  disabled = false,
}: CourseToolSelectionProps) {
  const hideSwitchId = useId();
  const fullDurSwitchId = useId();

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [hideUnavailable, setHideUnavailable] = useState(false);
  const [minutes, setMinutes] = useState('30');
  const [fullDuration, setFullDuration] = useState(false);
  const [videoSpeed, setVideoSpeed] = useState(1.0);
  const [submitting, setSubmitting] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const startController = useRef<AbortController | null>(null);

  useEffect(() => () => {
    startController.current?.abort();
  }, []);

  const purpose = tool?.purpose;
  const durationTask = purpose === 'video_time' || purpose === 'read_time';
  const durationId = purpose === 'read_time' ? 'read-minutes' : 'video-minutes';
  const StartIcon = isHomeworkList ? ClipboardEdit : purpose === 'video_time' ? MonitorPlay : purpose === 'read_time' ? BookOpen : Download;

  const rawCourseIds = tool?.course_ids;
  const courseIds = useMemo(
    () => new Set((Array.isArray(rawCourseIds) ? rawCourseIds : []).map(String)),
    [rawCourseIds],
  );

  const available = useCallback((resource: CourseToolResource): boolean => (
    typeof resource.id === 'string' && Boolean(resource.id)
    && courseIds.has(String(resource.course_id))
    && (isHomeworkList
      ? resource.doable === true
      : purpose === 'video_time'
        ? resource.watchable === true
        : purpose === 'read_time'
          ? resource.readable === true
          : purpose === 'download' && resource.downloadable === true)
  ), [courseIds, purpose, isHomeworkList]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selected = useMemo(
    () => resources.filter((r) => selectedIdSet.has(r.id) && available(r)),
    [resources, selectedIdSet, available],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return resources.filter((resource) => {
      if (hideUnavailable && !available(resource)) return false;
      const matchesKind = isHomeworkList || kind === 'all' || resource.kind === kind;
      if (!matchesKind) return false;
      if (!needle) return true;
      const hay = [resource.name, resource.title, resource.course_title, resource.chapter_title, resource.status, resource.deadline]
        .filter(Boolean).join(' ').toLowerCase();
      return hay.includes(needle);
    });
  }, [resources, hideUnavailable, available, isHomeworkList, kind, query]);

  const isVideoFullMode = purpose === 'video_time' && fullDuration;
  const minutesError = durationTask && !isVideoFullMode ? validateMinutes(minutes) : '';
  const busy = starting || submitting;
  const canSelect = ready && !busy && !disabled;
  const canStart = canSelect && Boolean(onStartStudy) && validTaskId(taskId) && selected.length > 0 && !minutesError;

  const estimatedSummary = useMemo(() => {
    if (!durationTask || selected.length === 0) return '';
    if (isVideoFullMode) {
      const knownSeconds = selected.reduce(
        (sum, item) => sum + (Number.isFinite(Number(item.duration)) ? Number(item.duration) : 0),
        0,
      );
      if (knownSeconds > 0) {
        const estMinutes = Math.max(1, Math.round(knownSeconds / Math.max(1, videoSpeed) / 60));
        return `已选 ${selected.length} 项，按 ${videoSpeed.toFixed(1)}x 预计耗时约 ${estMinutes} 分钟`;
      }
      return `已选 ${selected.length} 项，将按 ${videoSpeed.toFixed(1)}x 原片时长完整播放`;
    }
    const minsNum = Number(minutes);
    if (!Number.isFinite(minsNum) || minsNum <= 0) return '';
    const totalMins = Math.round(selected.length * minsNum * 10) / 10;
    return `已选 ${selected.length} 项，预计累计约 ${totalMins} 分钟`;
  }, [durationTask, selected, isVideoFullMode, videoSpeed, minutes]);

  const handleStart = async () => {
    if (!canStart || !onStartStudy || !taskId || startController.current) return;
    const controller = new AbortController();
    startController.current = controller;
    setSubmitting(true);
    setSelectionError('');
    try {
      await onStartStudy(isHomeworkList ? {
        task_type: 'homework',
        course_list: [...new Set(selected.map((r) => String(r.course_id)))],
        tool_options: { source_task_id: taskId, homework_ids: selected.map((r) => r.id) },
      } : {
        task_type: purpose || 'download',
        course_list: [...new Set(selected.map((r) => String(r.course_id)))],
        tool_options: {
          source_task_id: taskId,
          resource_ids: selected.map((r) => r.id),
          ...(isVideoFullMode ? { mode: 'full', speed: videoSpeed } : durationTask ? { minutes: Number(minutes) } : {}),
          ...(purpose === 'download' ? { download_dir: loadDownloadDir() } : {}),
        },
      });
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        const err = error as ErrorWithResponse | null | undefined;
        setSelectionError(err?.response?.data?.msg || err?.message || '启动任务失败，请重试');
      }
    } finally {
      if (!controller.signal.aborted && startController.current === controller) {
        startController.current = null;
        setSubmitting(false);
      }
    }
  };

  return (
    <section
      id="resource-selection"
      tabIndex={-1}
      aria-label={isHomeworkList ? '作业选择' : '资源选择'}
      className="space-y-4 rounded-[20px] bg-app-card-tonal p-5 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-on-surface">
          {isHomeworkList ? <ClipboardEdit className="h-4 w-4 text-primary" aria-hidden="true" /> : <FileText className="h-4 w-4 text-primary" aria-hidden="true" />}
          {isHomeworkList ? '独立作业列表' : purpose === 'video_time' ? '视频列表' : purpose === 'read_time' ? '阅读列表' : '资源列表'}
        </h2>
        <Badge variant="primary" size="sm" className="tnum">
          已选 {selected.length} / 共 {resources.length}
        </Badge>
      </div>

      <p className="text-xs leading-relaxed text-on-surface-variant">
        {ready
          ? taskStatus?.status === 'partial'
            ? (isHomeworkList ? '部分课程作业读取失败，可勾选已读取的待做作业继续。' : '部分资源读取失败，可勾选已读取的资源继续。')
            : (isHomeworkList ? '请勾选需要处理的待做作业；已提交、已过期或未开放项已自动禁用。' : '请勾选需要处理的资源。')
          : (taskStatus?.status === 'completed' || taskStatus?.status === 'partial')
            ? (isHomeworkList ? '正在获取最终作业列表…' : '正在获取最终资源列表…')
            : isTerminalStatus(taskStatus?.status)
              ? '本次读取未完成，请返回课程选择重新读取。'
              : (isHomeworkList ? '正在扫描独立作业，请等待完成后勾选。' : '正在扫描课程资源，请等待完成后勾选。')}
      </p>

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-[12rem] flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
          <Input
            type="search"
            aria-label={isHomeworkList ? '搜索作业' : '搜索资源'}
            placeholder={isHomeworkList ? '搜索作业名称、课程或状态' : '搜索名称、课程或章节'}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="rounded-full bg-surface-container-high pl-10"
          />
        </div>
        <div className="flex items-center gap-2">
          <Switch id={hideSwitchId} size="sm" checked={hideUnavailable} onCheckedChange={setHideUnavailable} />
          <label htmlFor={hideSwitchId} className="cursor-pointer text-xs font-medium text-on-surface-variant">
            隐藏不可用项
          </label>
        </div>
      </div>

      {purpose === 'download' && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="资源类型筛选">
          <FilterChip selected={kind === 'all'} onClick={() => setKind('all')}>全部</FilterChip>
          {Object.entries(KINDS).filter(([val]) => val !== 'homework').map(([val, label]) => (
            <FilterChip key={val} selected={kind === val} onClick={() => setKind(val)}>{label}</FilterChip>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="text"
          size="sm"
          disabled={!canSelect || !filtered.some(available)}
          onClick={() => setSelectedIds((prev) => [...new Set([...prev, ...filtered.filter(available).map((r) => r.id)])])}
        >
          全选当前列表
        </Button>
        <Button type="button" variant="text" size="sm" disabled={!canSelect || selected.length === 0} onClick={() => setSelectedIds([])}>
          清空选择
        </Button>
      </div>

      <ul className="max-h-[26rem] divide-y divide-outline-variant/50 overflow-y-auto rounded-[16px] bg-app-canvas">
        {filtered.map((resource) => {
          const usable = available(resource);
          return (
            <li key={resource.id}>
              <label className={cn('flex items-start gap-3 px-4 py-3', canSelect && usable ? 'cursor-pointer hover:bg-surface-container/60' : 'opacity-60')}>
                <input
                  type="checkbox"
                  aria-label={isHomeworkList ? `选择作业 ${resource.name}` : `选择资源 ${resource.name}`}
                  checked={selectedIdSet.has(resource.id) && usable}
                  disabled={!canSelect || !usable}
                  onChange={(e) => setSelectedIds((prev) => (
                    e.target.checked ? [...new Set([...prev, resource.id])] : prev.filter((id) => id !== resource.id)
                  ))}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--md-sys-color-primary)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block break-words text-sm font-medium text-on-surface">{resource.name}</span>
                  <span className="mt-0.5 block text-xs text-on-surface-variant">
                    {isHomeworkList
                      ? `${[resource.course_title, resource.status, resource.deadline].filter(Boolean).join(' · ')} · ${usable ? '可求解并暂存' : resource.expired ? '已过期' : resource.submitted ? '已提交' : resource.not_started ? '尚未开放' : '暂不可作答'}`
                      : `${resource.course_title} · ${resource.chapter_title} · ${(resource.kind && KINDS[resource.kind]) || '资源'}${resource.duration != null ? ` · ${formatToolAmount(resource.duration, '秒')}` : ''}${!usable ? (durationTask ? ' · 不可累计时长' : ' · 不可下载') : ''}`}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
        {filtered.length === 0 && (
          <li className="px-4 py-8 text-center text-sm text-on-surface-variant">
            {resources.length ? (isHomeworkList ? '没有匹配的作业' : '没有匹配的资源') : (isHomeworkList ? '暂无可用作业' : '暂无可用资源')}
          </li>
        )}
      </ul>

      {durationTask && (
        <div className="space-y-3 rounded-[16px] bg-app-canvas p-4">
          {purpose === 'video_time' && (
            <div className="flex items-center justify-between gap-3">
              <div>
                <label htmlFor={fullDurSwitchId} className="cursor-pointer text-sm font-medium text-on-surface">
                  按原片时长完整播放 1 遍
                </label>
                <p className="mt-0.5 text-xs text-on-surface-variant">对所选音视频逐一从 0 秒起完整播放至结束。</p>
              </div>
              <Switch id={fullDurSwitchId} size="sm" checked={fullDuration} disabled={!canSelect} onCheckedChange={setFullDuration} />
            </div>
          )}

          {isVideoFullMode ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="video-list-speed">播放倍速</Label>
                <span className="font-mono text-xs font-semibold text-primary tnum">{videoSpeed.toFixed(1)}x</span>
              </div>
              <input
                id="video-list-speed"
                type="range"
                min="1"
                max="2"
                step="0.1"
                value={videoSpeed}
                disabled={!canSelect}
                onChange={(e) => setVideoSpeed(parseFloat(e.target.value))}
                className="h-1.5 w-full cursor-pointer accent-[var(--md-sys-color-primary)]"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor={durationId}>{purpose === 'read_time' ? '每项增加阅读时长（分钟）' : '每个视频增加时长（分钟）'}</Label>
              <Input
                id={durationId}
                type="number"
                inputMode="decimal"
                min="0.1"
                max="1440"
                step="any"
                value={minutes}
                disabled={!canSelect}
                onChange={(e) => setMinutes(e.target.value)}
                aria-invalid={Boolean(minutesError)}
                aria-describedby={`${durationId}-hint`}
              />
              <p id={`${durationId}-hint`} role={minutesError ? 'alert' : undefined} className={cn('text-xs', minutesError ? 'text-error' : 'text-on-surface-variant')}>
                {minutesError || (purpose === 'read_time' ? '范围 0.1–1440 分钟。每 30 秒上报心跳，平台统计可能次日更新。' : '范围 0.1–1440 分钟。超出原片长度后从头继续。')}
              </p>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <p className="text-xs text-on-surface-variant tnum">
          {estimatedSummary || (selected.length === 0 ? (isHomeworkList ? '请至少勾选一项待做作业' : '请至少勾选一项可用资源') : `已选 ${selected.length} 项`)}
        </p>
        <Button type="button" variant="filled" onClick={() => void handleStart()} disabled={!canStart}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <StartIcon className="h-4 w-4" aria-hidden="true" />}
          {busy ? '任务启动中' : isHomeworkList ? '开始求解并暂存' : isVideoFullMode ? '开始强制刷满时长' : purpose === 'video_time' ? '开始累计时长' : purpose === 'read_time' ? '开始累计阅读时长' : '下载所选资源'}
        </Button>
      </div>

      {(startError || selectionError) && (
        <p role="alert" className="rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs font-medium text-on-error-container">
          {startError || selectionError}
        </p>
      )}
    </section>
  );
}

export default CourseToolSelection;
