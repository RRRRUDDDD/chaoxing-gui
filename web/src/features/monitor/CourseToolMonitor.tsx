import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, FolderOpen, Loader2 } from 'lucide-react';
import api from '../../api/axios';
import { isAndroidShell, openAndroidDownloadsFolder } from '../../lib/androidBridge';
import { courseToolLabels } from '../../lib/courseTools';
import { Badge, Button, Progress } from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { validTaskId } from '../../lib/sessionStore';
import { cn } from '../../lib/utils';
import { CourseToolResults, formatToolAmount } from './CourseToolResults';
import {
  CourseToolSelection,
  type CourseToolData,
  type CourseToolFollowupPayload,
} from './CourseToolSelection';

export { formatToolAmount };

export interface CourseToolMonitorTaskStatus {
  status?: string;
  task_type?: string;
  task_label?: string;
}

export interface CourseToolMonitorProps {
  taskId: string | null;
  username?: string;
  taskStatus?: CourseToolMonitorTaskStatus | null;
  tool?: CourseToolData | null;
  catalogReady?: boolean;
  onStartStudy?: (payload: CourseToolFollowupPayload) => unknown | Promise<unknown>;
  starting?: boolean;
  startError?: string;
  disabled?: boolean;
}

interface OpenDownloadsResponse {
  status?: boolean;
  msg?: string;
}

interface ErrorWithResponse {
  message?: string;
  response?: {
    data?: {
      msg?: string;
    };
  };
}

const toolLabelsMap: Record<string, string> = courseToolLabels;

const STEPS = [
  { num: 1, label: '扫描课程清单', shortLabel: '扫描清单' },
  { num: 2, label: '勾选目标与参数', shortLabel: '勾选参数' },
  { num: 3, label: '执行与结果', shortLabel: '执行结果' },
] as const;

function StepBar({ currentStep }: { currentStep: number }) {
  return (
    <nav aria-label="课程工具执行步骤" className="rounded-[20px] bg-app-card-tonal px-3 py-3 sm:px-4 sm:py-3.5">
      <ol className="flex items-center justify-between gap-2">
        {STEPS.map((step, index) => {
          const done = currentStep > step.num;
          const active = currentStep === step.num;
          return (
            <li key={step.num} className="flex min-w-0 flex-1 items-center gap-2">
              <div className="flex min-w-0 flex-1 flex-col items-center gap-1 text-center min-[600px]:flex-none min-[600px]:flex-row min-[600px]:gap-2 min-[600px]:text-left">
                <span
                  aria-current={active ? 'step' : undefined}
                  className={cn(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tnum',
                    done && 'bg-tertiary text-on-tertiary',
                    active && 'bg-primary text-on-primary',
                    !done && !active && 'bg-surface-container-highest text-on-surface-variant',
                  )}
                >
                  {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : step.num}
                </span>
                <span className={cn('truncate text-[11px] min-[600px]:text-[13px]', active ? 'font-semibold text-on-surface' : 'text-on-surface-variant')}>
                  <span className="min-[600px]:hidden">{step.shortLabel}</span>
                  <span className="hidden min-[600px]:inline">{step.label}</span>
                </span>
              </div>
              {index < STEPS.length - 1 && (
                <span aria-hidden="true" className={cn('h-[2px] min-w-[10px] flex-1 rounded-full', done ? 'bg-tertiary/60' : 'bg-outline-variant/60')} />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function UnitProgress({
  label,
  completed,
  total,
  unit,
}: {
  label: string;
  completed?: number | null;
  total?: number | null;
  unit?: string;
}) {
  const knownTotal = Number.isFinite(Number(total)) && Number(total) > 0;
  const percent = knownTotal ? Math.min(100, Math.max(0, ((Number(completed) || 0) / Number(total)) * 100)) : null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 break-words text-on-surface">{label}</span>
        <span className="text-xs text-on-surface-variant tnum">
          {formatToolAmount(completed, unit)} / {formatToolAmount(total, unit)}
        </span>
      </div>
      <Progress value={percent} indeterminate={percent === null} size="md" ariaLabel={label} />
    </div>
  );
}

function CourseToolMonitorInner({
  taskId,
  username,
  taskStatus,
  tool,
  catalogReady = false,
  onStartStudy,
  starting = false,
  startError = '',
  disabled = false,
}: CourseToolMonitorProps) {
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';
  const androidShell = isAndroidShell();

  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const [openNotice, setOpenNotice] = useState('');
  const openController = useRef<AbortController | null>(null);

  useEffect(() => () => {
    openController.current?.abort();
  }, []);

  const taskType = taskStatus?.task_type;
  const purpose = tool?.purpose;
  const isHomeworkList = taskType === 'homework_list';
  const isHomeworkTask = taskType === 'homework';
  const isSelectionStage = taskType === 'catalog' || isHomeworkList;

  const rawResources = tool?.resources;
  const rawResults = tool?.results;

  const resources = useMemo(() => {
    const raw = Array.isArray(rawResources) ? rawResources : [];
    if (isHomeworkList) return raw;
    if (purpose === 'video_time') return raw.filter((item) => item.kind === 'video' || item.kind === 'audio');
    if (purpose === 'read_time') return raw.filter((item) => item.kind === 'read' || item.kind === 'document');
    return raw;
  }, [rawResources, purpose, isHomeworkList]);

  const results = useMemo(() => (Array.isArray(rawResults) ? rawResults : []), [rawResults]);

  // Strict finalDetailsReady fence before enabling Step 2 selection
  const ready = Boolean(catalogReady) && (taskStatus?.status === 'completed' || taskStatus?.status === 'partial');
  const currentStep = !isSelectionStage ? 3 : ready ? 2 : 1;
  const hasDownloads = results.some((r) => r.status === 'completed' && r.path);
  const canOpen = androidShell
    ? (taskType === 'download' && hasDownloads && !disabled)
    : (taskType === 'download' && Boolean(tool?.output_dir) && hasDownloads && Boolean(username) && validTaskId(taskId) && !disabled);

  const handleOpenDownloads = async () => {
    if (!canOpen) return;
    if (androidShell) {
      setOpenError('');
      setOpenNotice('');
      const result = openAndroidDownloadsFolder();
      if (result.ok) {
        setOpenNotice('已打开下载目录');
      } else {
        setOpenError(`打开下载目录失败：${result.error || '请在系统文件管理器中查看下载目录'}`);
      }
      return;
    }
    if (!taskId || openController.current) return;
    const controller = new AbortController();
    openController.current = controller;
    setOpening(true);
    setOpenError('');
    setOpenNotice('');
    try {
      const response = await api.post<OpenDownloadsResponse>(
        `/task/${encodeURIComponent(taskId)}/open-downloads`,
        { username },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || openController.current !== controller) return;
      if (!response.data?.status) throw new Error(response.data?.msg || '无法打开下载目录');
      setOpenNotice('已打开下载目录');
    } catch (error: unknown) {
      if (!controller.signal.aborted && openController.current === controller) {
        const err = error as ErrorWithResponse | null | undefined;
        setOpenError(`打开下载目录失败：${err?.response?.data?.msg || err?.message || '请重试'}`);
      }
    } finally {
      if (!controller.signal.aborted && openController.current === controller) {
        openController.current = null;
        setOpening(false);
      }
    }
  };

  return (
    <div className="space-y-4">
      <StepBar currentStep={currentStep} />

      <section aria-label="工具执行进度" className="space-y-4 rounded-[20px] bg-app-card-tonal p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-on-surface">
            {taskStatus?.task_label || (taskType && toolLabelsMap[taskType]) || '课程工具'}执行进度
          </h2>
          {isSelectionStage && (
            <Badge variant={ready ? 'success' : 'primary'} size="sm" className="tnum">
              已读取 {resources.length} 项
            </Badge>
          )}
        </div>

        {(isHomeworkList || isHomeworkTask) && (
          <div role="note" className="flex items-start gap-2.5 rounded-[12px] bg-warning-container/70 px-3.5 py-2.5 text-xs leading-relaxed text-on-warning-container">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <p className="font-medium">独立作业是否自动提交受「答题设置 → 自动提交答题」统一调控。</p>
          </div>
        )}

        <UnitProgress label="累计进度" completed={tool?.completed_units ?? 0} total={tool?.total_units} unit={tool?.unit} />

        {tool?.current && (
          <div className="rounded-[16px] bg-app-canvas p-4">
            <UnitProgress
              label={tool.current.name || '当前条目'}
              completed={tool.current.completed ?? 0}
              total={tool.current.total}
              unit={tool.current.unit || tool.unit}
            />
          </div>
        )}

        {taskType === 'download' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-app-canvas p-4">
            <div className="min-w-0 flex-1 space-y-1">
              {tool?.output_dir && (
                <p className="selectable-content break-all font-mono text-xs text-on-surface-variant">
                  下载目录：{tool.output_dir}
                </p>
              )}
              {!hasDownloads && <p className="text-xs text-on-surface-variant">文件保存完成后可打开下载目录。</p>}
              {openNotice && <p role="status" className="text-xs font-medium text-tertiary">{openNotice}</p>}
              {openError && <p role="alert" className="text-xs font-medium text-error">{openError}</p>}
            </div>

            {(!isCompact || androidShell) && (
              <Button type="button" variant="tonal" size="sm" onClick={() => void handleOpenDownloads()} disabled={!canOpen || opening}>
                {opening ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <FolderOpen className="h-4 w-4" aria-hidden="true" />}
                {opening ? '正在打开' : '打开下载目录'}
              </Button>
            )}
          </div>
        )}
      </section>

      {isSelectionStage && (
        <CourseToolSelection
          taskId={taskId}
          taskStatus={taskStatus}
          tool={tool}
          resources={resources}
          isHomeworkList={isHomeworkList}
          ready={ready}
          onStartStudy={onStartStudy}
          starting={starting}
          startError={startError}
          disabled={disabled}
        />
      )}

      <CourseToolResults results={results} taskType={taskType} taskId={taskId} />
    </div>
  );
}

export const CourseToolMonitor = memo(function CourseToolMonitor(props: CourseToolMonitorProps) {
  return <CourseToolMonitorInner key={`${props.username || ''}:${props.taskId || ''}`} {...props} />;
});

export default CourseToolMonitor;
