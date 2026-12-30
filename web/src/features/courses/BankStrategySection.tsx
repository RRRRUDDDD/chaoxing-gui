import { ChevronRight, Database } from 'lucide-react';
import { Button, Label, SegmentedButton, Switch } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { BankHealthSummary, CourseTaskType, SubmitMode } from './courseToolHelpers';

export interface BankStrategySectionProps {
  taskType: CourseTaskType;
  submitMode: SubmitMode;
  onSubmitModeChange: (mode: SubmitMode) => void;
  includeHomework: boolean;
  onIncludeHomeworkChange: (checked: boolean) => void;
  bankHealth: BankHealthSummary;
  onOpenEngineSettings: () => void;
  disabled?: boolean;
}

/**
 * Task-level answering & homework strategy section:
 * - 3-state submit SegmentedButton (`仅保存` / `人工核验` / `自动提交`)
 * - Optional `同步处理独立作业` Switch (`study` mode)
 * - Read-only question bank health status card linking to `/settings/engine`
 *   (strictly never duplicates a second question bank editor)
 */
export function BankStrategySection({
  taskType,
  submitMode,
  onSubmitModeChange,
  includeHomework,
  onIncludeHomeworkChange,
  bankHealth,
  onOpenEngineSettings,
  disabled = false,
}: BankStrategySectionProps) {
  return (
    <div className="space-y-3.5 border-t border-outline-variant/50 pt-4">
      <div className="space-y-2">
        <span className="block text-[13px] font-medium text-on-surface">
          自动提交策略
        </span>
        <SegmentedButton
          ariaLabel="自动提交策略"
          fullWidth
          size="sm"
          disabled={disabled}
          value={submitMode}
          onChange={(value) => {
            if (value === 'save' || value === 'review' || value === 'auto') {
              onSubmitModeChange(value);
            }
          }}
          options={[
            { value: 'save', label: '仅保存' },
            { value: 'review', label: '人工核验' },
            { value: 'auto', label: '自动提交' },
          ]}
        />
      </div>

      {taskType === 'study' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="study-include-homework" className="cursor-pointer">
              同步处理独立作业
            </Label>
            <Switch
              id="study-include-homework"
              size="sm"
              checked={includeHomework}
              disabled={disabled}
              onCheckedChange={(checked) => onIncludeHomeworkChange(Boolean(checked))}
            />
          </div>
          {includeHomework && !bankHealth.configured && (
            <p
              role="note"
              className="rounded-[12px] bg-warning-container px-3 py-2 text-xs leading-relaxed text-on-warning-container"
            >
              未配置题库，运行时将跳过独立作业
            </p>
          )}
        </div>
      )}

      <div
        data-testid="bank-health-card"
        className="rounded-[16px] bg-surface-container-high p-3.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-2.5">
            <Database className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-semibold text-on-surface">
                  题库状态
                </span>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-semibold',
                    bankHealth.configured
                      ? 'bg-secondary-container text-on-secondary-container'
                      : 'bg-warning-container text-on-warning-container',
                  )}
                >
                  {bankHealth.label}
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-on-surface-variant tnum">
                {bankHealth.detail}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="text"
            size="sm"
            onClick={onOpenEngineSettings}
            disabled={disabled}
            className="shrink-0 px-2 text-xs"
          >
            <span>配置题库</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  );
}

export default BankStrategySection;
