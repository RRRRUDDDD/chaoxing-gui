import { useState } from 'react';
import {
  AlertCircle,
  Bell,
  ChevronRight,
  Loader2,
  Play,
  Power,
  SlidersHorizontal,
} from 'lucide-react';
import { Button, ConfirmDialog, Label, Skeleton, SkeletonCard, Switch } from '../../components/ui';
import { useCapabilities } from '../../lib/capabilities';
import { normalizeSubmitMode, updateTikuSettings } from '../../lib/courseSelection';
import { cn } from '../../lib/utils';
import { BankStrategySection } from './BankStrategySection';
import {
  COURSE_TOOL_LABELS,
  NOTIFICATION_PROVIDER_LABELS,
  STUDY_PRESETS,
  getBankHealthSummary,
  type CourseTaskType,
  type StudyPreset,
  type StudyPresetId,
  type StudySettings,
  type SubmitMode,
  type ToolOptions,
} from './courseToolHelpers';
import { CourseToolPanel } from './CourseToolPanel';
import { StudyQuickControls } from './StudyQuickControls';
import type { SaveStatus } from './useAutoSaveConfig';

export interface StudyConfigPanelProps {
  taskType: CourseTaskType;
  settings: StudySettings;
  onSettingsChange: (nextSettings: StudySettings) => void;
  toolOptions: ToolOptions;
  onToolOptionsChange: (nextOptions: ToolOptions) => void;
  onFieldValidity?: (field: string, valid: boolean) => void;
  onOpenEngineSettings: () => void;
  onOpenNotificationSettings: () => void;
  onStart: () => void;
  startLabel: string;
  targetSummary: string;
  canStart: boolean;
  starting?: boolean;
  taskRunning?: boolean;
  hasActiveTask?: boolean;
  onViewRunningTask?: () => void;
  startError?: string;
  notice?: string;
  saving?: boolean;
  saveStatus?: SaveStatus | null;
  onRetrySave?: () => void;
  loading?: boolean;
  disabled?: boolean;
  showHeader?: boolean;
  showFooter?: boolean;
  embeddedInSheet?: boolean;
  className?: string;
}

type PendingAutoAction =
  | { kind: 'submit' }
  | { kind: 'preset'; preset: StudyPreset };

export function StudyConfigPanel({
  taskType,
  settings,
  onSettingsChange,
  toolOptions,
  onToolOptionsChange,
  onFieldValidity,
  onOpenEngineSettings,
  onOpenNotificationSettings,
  onStart,
  startLabel,
  targetSummary,
  canStart,
  starting = false,
  taskRunning = false,
  hasActiveTask = false,
  onViewRunningTask,
  startError = '',
  notice = '',
  saving = false,
  saveStatus = null,
  onRetrySave,
  loading = false,
  disabled = false,
  showHeader = true,
  showFooter = true,
  embeddedInSheet = false,
  className = '',
}: StudyConfigPanelProps) {
  const [pendingAutoAction, setPendingAutoAction] = useState<PendingAutoAction | null>(null);
  const [confirmingShutdown, setConfirmingShutdown] = useState(false);
  const { capabilities } = useCapabilities();
  const canShutdown = capabilities.shutdown;

  const submitMode = normalizeSubmitMode(settings.tiku_config?.submit) as SubmitMode;
  const bankHealth = getBankHealthSummary(settings.tiku_config);
  const includeHomework = settings.include_homework === true;
  const shutdownEnabled = settings.shutdown_on_complete === true;
  const notifProvider = settings.notification_config?.provider || '';
  const notifLabel = NOTIFICATION_PROVIDER_LABELS[notifProvider] || notifProvider || '未开启';

  const applySubmitMode = (nextMode: SubmitMode) => {
    if (nextMode === 'auto' && submitMode !== 'auto') {
      setPendingAutoAction({ kind: 'submit' });
      return;
    }
    onSettingsChange(updateTikuSettings(settings, 'submit', nextMode) as StudySettings);
  };

  const applyPreset = (presetId: StudyPresetId) => {
    const preset = STUDY_PRESETS[presetId];
    if (!preset) return;
    if (preset.submit === 'auto' && submitMode !== 'auto') {
      setPendingAutoAction({ kind: 'preset', preset });
      return;
    }
    onSettingsChange(
      updateTikuSettings({ ...settings, speed: preset.speed, jobs: preset.jobs }, 'submit', preset.submit) as StudySettings,
    );
  };

  const handleConfirmAuto = () => {
    const action = pendingAutoAction;
    setPendingAutoAction(null);
    if (!action) return;
    if (action.kind === 'preset') {
      onSettingsChange(
        updateTikuSettings({ ...settings, speed: action.preset.speed, jobs: action.preset.jobs }, 'submit', 'auto') as StudySettings,
      );
      return;
    }
    onSettingsChange(updateTikuSettings(settings, 'submit', 'auto') as StudySettings);
  };

  const handleShutdownToggle = (checked: boolean) => {
    if (checked && !shutdownEnabled) {
      setConfirmingShutdown(true);
      return;
    }
    onSettingsChange({ ...settings, shutdown_on_complete: Boolean(checked) });
  };

  if (loading) {
    return (
      <aside
        aria-label="任务配置面板"
        aria-busy="true"
        className={cn('flex min-h-0 flex-col rounded-[24px] bg-surface-container-low p-5 text-on-surface', className)}
      >
        <div className="space-y-4">
          <Skeleton className="h-5 w-32" rounded="sm" />
          <SkeletonCard />
          <SkeletonCard />
        </div>
        <div className="mt-auto pt-4">
          <Skeleton className="h-12 w-full" rounded="full" />
        </div>
      </aside>
    );
  }

  return (
    <>
      <aside
        aria-label="任务配置面板"
        className={cn('flex min-h-0 flex-col rounded-[24px] bg-surface-container-low text-on-surface', className)}
      >
        {showHeader && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-outline-variant/50 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <h2 className="truncate text-[15px] font-semibold">
                {COURSE_TOOL_LABELS[taskType]}配置
              </h2>
            </div>

            <div className="shrink-0 text-xs">
              {saving && <span role="status" className="text-on-surface-variant">正在自动保存…</span>}
              {!saving && saveStatus?.type === 'success' && (
                <span role="status" className="text-tertiary">{saveStatus.message}</span>
              )}
              {!saving && saveStatus?.type === 'error' && (
                <span role="alert" className="inline-flex items-center gap-1.5 text-error">
                  <span>保存失败</span>
                  {onRetrySave && (
                    <button type="button" onClick={onRetrySave} className="font-semibold underline underline-offset-2">
                      重试
                    </button>
                  )}
                </span>
              )}
            </div>
          </div>
        )}

        {!showHeader && (saving || saveStatus) && (
          <div className="flex shrink-0 items-center justify-end border-b border-outline-variant/40 px-4 py-2 text-xs">
            {saving && <span role="status" className="text-on-surface-variant">正在自动保存…</span>}
            {!saving && saveStatus?.type === 'success' && (
              <span role="status" className="text-tertiary">{saveStatus.message}</span>
            )}
            {!saving && saveStatus?.type === 'error' && (
              <span role="alert" className="inline-flex items-center gap-1.5 text-error">
                <span>保存失败</span>
                {onRetrySave && (
                  <button type="button" onClick={onRetrySave} className="font-semibold underline underline-offset-2">
                    重试
                  </button>
                )}
              </span>
            )}
          </div>
        )}

        <div className={cn('space-y-5 p-4 sm:p-5', !embeddedInSheet && 'min-h-0 flex-1 overflow-y-auto overscroll-contain')}>
          {taskType === 'study' ? (
            <StudyQuickControls
              settings={settings}
              onSettingsChange={onSettingsChange}
              onApplyPreset={applyPreset}
              onFieldValidity={onFieldValidity}
              disabled={disabled}
            />
          ) : (
            <CourseToolPanel
              taskType={taskType}
              options={toolOptions}
              onOptionsChange={onToolOptionsChange}
              disabled={disabled}
            />
          )}

          {(taskType === 'study' || taskType === 'homework') && (
            <BankStrategySection
              taskType={taskType}
              submitMode={submitMode}
              onSubmitModeChange={applySubmitMode}
              includeHomework={includeHomework}
              onIncludeHomeworkChange={(checked) => onSettingsChange({ ...settings, include_homework: checked })}
              bankHealth={bankHealth}
              onOpenEngineSettings={onOpenEngineSettings}
              disabled={disabled}
            />
          )}

          {/* 任务结束联动快捷行 */}
          <div className="space-y-3 border-t border-outline-variant/50 pt-4">
            {canShutdown && (
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Power className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
                  <Label htmlFor="study-shutdown-on-complete" className="cursor-pointer">
                    完成后自动关机
                  </Label>
                </div>
                <Switch
                  id="study-shutdown-on-complete"
                  size="sm"
                  checked={shutdownEnabled}
                  disabled={disabled}
                  onCheckedChange={handleShutdownToggle}
                />
              </div>
            )}

            <button
              type="button"
              disabled={disabled}
              onClick={onOpenNotificationSettings}
              className="md-state-layer flex w-full items-center justify-between rounded-[12px] bg-surface-container-high/80 px-3 py-2 text-left text-xs text-on-surface-variant hover:text-on-surface"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Bell className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate">通知：{notifLabel}</span>
              </span>
              <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </button>
          </div>
        </div>

        {showFooter && (
          <div className="shrink-0 space-y-2.5 border-t border-outline-variant/50 p-4">
            {(taskRunning || hasActiveTask) && onViewRunningTask && (
              <Button
                type="button"
                variant={taskRunning ? 'tonal' : 'outlined'}
                size="default"
                className="w-full"
                onClick={onViewRunningTask}
              >
                <span>{taskRunning ? '返回运行任务' : '查看上次任务'}</span>
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}

            <Button type="button" variant="filled" size="lg" className="h-12 w-full" disabled={!canStart} onClick={onStart}>
              {starting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>任务启动中</span>
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" aria-hidden="true" />
                  <span>{startLabel}</span>
                </>
              )}
            </Button>

            {targetSummary && <p className="text-center text-xs text-on-surface-variant tnum">{targetSummary}</p>}

            {startError && (
              <div role="alert" className="flex items-start gap-2 rounded-[12px] bg-error-container px-3 py-2 text-xs leading-relaxed text-on-error-container">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{startError}</span>
              </div>
            )}

            {notice && (
              <div role="alert" className="flex items-start gap-2 rounded-[12px] bg-warning-container px-3 py-2 text-xs leading-relaxed text-on-warning-container">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{notice}</span>
              </div>
            )}
          </div>
        )}
      </aside>

      <ConfirmDialog
        open={pendingAutoAction !== null}
        title="确认开启自动提交答题"
        message={'开启后，当章节测验或独立作业的题库覆盖率达到设定阈值时将直接向学习通正式提交（交卷后通常不可撤回）。\n\n请确认题库与覆盖率配置可靠，避免误交低分测验或作业。'}
        confirmLabel="确认开启"
        cancelLabel="保持原设置"
        readSeconds={3}
        variant="danger"
        onConfirm={handleConfirmAuto}
        onCancel={() => setPendingAutoAction(null)}
      />

      {canShutdown && (
        <ConfirmDialog
          open={confirmingShutdown}
          title="确认开启完成后自动关机"
          message={'开启后，刷取任务完成或部分完成时系统将启动 60 秒关机倒计时并关闭计算机，请提前保存其他软件中未保存的工作。\n\n倒计时期间可在进度页取消关机；手动停止或任务异常不会触发关机。'}
          confirmLabel="确认开启"
          cancelLabel="取消"
          readSeconds={3}
          variant="warning"
          onConfirm={() => {
            setConfirmingShutdown(false);
            onSettingsChange({ ...settings, shutdown_on_complete: true });
          }}
          onCancel={() => setConfirmingShutdown(false)}
        />
      )}
    </>
  );
}

export default StudyConfigPanel;
