import { useState } from 'react';
import { ChevronDown, Minus, Plus } from 'lucide-react';
import {
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Label,
  NumberInput,
  SegmentedButton,
  Select,
} from '../../components/ui';
import { cn } from '../../lib/utils';
import {
  STUDY_PRESETS,
  detectStudyPreset,
  type StudyPresetId,
  type StudySettings,
} from './courseToolHelpers';

export interface StudyQuickControlsProps {
  settings: StudySettings;
  onSettingsChange: (nextSettings: StudySettings) => void;
  onApplyPreset: (presetId: StudyPresetId) => void;
  onFieldValidity?: (field: string, valid: boolean) => void;
  disabled?: boolean;
}

const SPEED_TICKS = [1.0, 1.5, 2.0] as const;

export function StudyQuickControls({
  settings,
  onSettingsChange,
  onApplyPreset,
  onFieldValidity,
  disabled = false,
}: StudyQuickControlsProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const activePreset = detectStudyPreset(settings);

  const adjustJobs = (delta: number) => {
    const current = Number(settings.jobs ?? 1);
    const next = Math.min(10, Math.max(1, (Number.isFinite(current) ? Math.trunc(current) : 1) + delta));
    onSettingsChange({ ...settings, jobs: next });
  };

  return (
    <div className="space-y-5">
      {/* 3 档场景预设 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-medium text-on-surface">场景预设</span>
          {activePreset && (
            <span className="text-xs text-on-surface-variant tnum">
              {STUDY_PRESETS[activePreset].summary}
            </span>
          )}
        </div>
        <SegmentedButton
          ariaLabel="学习场景预设"
          fullWidth
          size="sm"
          disabled={disabled}
          value={activePreset}
          onChange={(value) => {
            if (value === 'safe' || value === 'balanced' || value === 'fast') {
              onApplyPreset(value);
            }
          }}
          options={[
            { value: 'safe', label: '稳妥' },
            { value: 'balanced', label: '均衡' },
            { value: 'fast', label: '极速' },
          ]}
        />
      </div>

      {/* 播放倍速滑块 */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="study-speed">播放倍速</Label>
          <span className="rounded-full bg-secondary-container px-2.5 py-0.5 font-mono text-xs font-semibold text-on-secondary-container tnum">
            {Number(settings.speed ?? 1.0).toFixed(1)}x
          </span>
        </div>
        <input
          id="study-speed"
          type="range"
          min="1"
          max="2"
          step="0.1"
          value={settings.speed ?? 1.0}
          disabled={disabled}
          onChange={(event) => onSettingsChange({
            ...settings,
            speed: parseFloat(event.target.value),
          })}
          className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-surface-container-highest accent-primary"
        />
        <div className="flex items-center justify-between text-xs text-on-surface-variant">
          {SPEED_TICKS.map((tick) => (
            <button
              key={tick}
              type="button"
              disabled={disabled}
              onClick={() => onSettingsChange({ ...settings, speed: tick })}
              className={cn(
                'rounded-full px-2 py-0.5 font-mono transition-colors tnum hover:bg-surface-container-high hover:text-on-surface',
                Math.abs(Number(settings.speed ?? 1) - tick) < 0.01 && 'font-semibold text-primary',
              )}
            >
              {tick.toFixed(1)}x
            </button>
          ))}
        </div>
      </div>

      {/* 并发章节步进器 (1-10) */}
      <div className="space-y-1.5">
        <Label htmlFor="study-jobs">并发章节数</Label>
        <div className="flex items-start gap-2">
          <Button
            type="button"
            variant="outlined"
            size="icon"
            disabled={disabled || Number(settings.jobs ?? 1) <= 1}
            aria-label="减少并发章节数"
            onClick={() => adjustJobs(-1)}
            className="h-10 w-10 shrink-0 rounded-[10px]"
          >
            <Minus className="h-4 w-4" aria-hidden="true" />
          </Button>
          <div className="min-w-0 flex-1 space-y-1">
            <NumberInput
              id="study-jobs"
              min={1}
              max={10}
              step="1"
              integer
              disabled={disabled}
              value={settings.jobs ?? 1}
              onValueChange={(jobs: number) => onSettingsChange({ ...settings, jobs })}
              onValidityChange={(valid: boolean) => onFieldValidity?.('jobs', valid)}
              hint="同时处理的章节数，建议不超过 4"
              className="text-center"
            />
          </div>
          <Button
            type="button"
            variant="outlined"
            size="icon"
            disabled={disabled || Number(settings.jobs ?? 1) >= 10}
            aria-label="增加并发章节数"
            onClick={() => adjustJobs(1)}
            className="h-10 w-10 shrink-0 rounded-[10px]"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* 未开放章节策略（直出原生 MD3 Select，兼容发布冒烟契约） */}
      <div className="space-y-1.5">
        <Label htmlFor="study-notopen-action">未开放章节处理</Label>
        <Select
          id="study-notopen-action"
          disabled={disabled}
          value={settings.notopen_action || 'retry'}
          onChange={(event) => {
            const nextAction = event.target.value === 'continue' ? 'continue' : 'retry';
            onSettingsChange({ ...settings, notopen_action: nextAction });
          }}
        >
          <option value="retry">重试等待未开放章节</option>
          <option value="continue">跳过未开放章节继续</option>
        </Select>
      </div>

      {/* 折叠区：更多学习参数（retry_interval） */}
      <Collapsible
        open={moreOpen}
        onOpenChange={setMoreOpen}
        className="rounded-[16px] bg-surface-container/70"
      >
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="md-state-layer flex w-full items-center justify-between rounded-[16px] px-3.5 py-2.5 text-[13px] font-medium text-on-surface"
          >
            <span>更多学习参数</span>
            <ChevronDown
              className={cn(
                'h-4 w-4 text-on-surface-variant transition-transform duration-150',
                moreOpen && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-4 px-3.5 pb-3.5 pt-1">
          <div className="space-y-1.5">
            <Label htmlFor="study-retry-interval">重试等待间隔（秒）</Label>
            <NumberInput
              id="study-retry-interval"
              min={0}
              max={300}
              step="0.5"
              disabled={disabled}
              value={typeof settings.retry_interval === 'number' ? settings.retry_interval : 1.0}
              onValueChange={(retry_interval: number) => onSettingsChange({ ...settings, retry_interval })}
              onValidityChange={(valid: boolean) => onFieldValidity?.('retry_interval', valid)}
              hint="范围 0–300 秒，默认 1.0 秒"
            />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

export default StudyQuickControls;
