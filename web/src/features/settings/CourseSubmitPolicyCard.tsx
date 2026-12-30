import { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import {
  Card, ConfirmDialog, Label, NumberInput, SegmentedButton, Select,
} from '../../components/ui';
import { normalizeSubmitMode } from '../../lib/courseSelection';
import { SettingCardHeader, SettingToggleRow } from './components';
import type { AiEngineConfig, CooperationPatch, TikuConfig } from './settingsHelpers';

export interface CourseSubmitPolicyCardProps {
  tiku: TikuConfig;
  engine: AiEngineConfig;
  onUpdateTiku: (field: string, value: unknown) => void;
  onSyncCooperation: (patch: CooperationPatch) => void;
  onFieldValidity?: (field: string, valid: boolean) => void;
}

/**
 * Card 2 inside `/settings/engine`: Course Answer Submission & Auto-Retry Policy.
 * Decoupled from External OCS rules so AI-only, OCS-only, and hybrid users
 * can manage submission and retry behavior in one focused card.
 */
export function CourseSubmitPolicyCard({
  tiku,
  engine,
  onUpdateTiku,
  onSyncCooperation,
  onFieldValidity,
}: CourseSubmitPolicyCardProps) {
  const [pendingAutoSubmit, setPendingAutoSubmit] = useState(false);

  const submitMode = normalizeSubmitMode(tiku.submit);
  const autoRetryEnabled = tiku.auto_retry_on_fail === true
    || String(tiku.auto_retry_on_fail).toLowerCase() === 'true';
  const rawMaxRetry = Number(tiku.max_retry_attempts ?? 1);
  const maxRetryAttempts = Number.isFinite(rawMaxRetry)
    ? Math.max(1, Math.min(2, Math.trunc(rawMaxRetry)))
    : 1;
  const batchSize = Number(tiku.batch_size ?? engine.batchSize ?? 5);

  const handleSubmitModeChange = (next: string) => {
    if (next === 'auto' && submitMode !== 'auto') {
      setPendingAutoSubmit(true);
      return;
    }
    onUpdateTiku('submit', next);
  };

  return (
    <>
      <Card
        variant="tonal"
        className="space-y-4 rounded-[16px] p-4 sm:p-5"
        data-testid="ocs-and-submit-card"
      >
        <SettingCardHeader
          icon={ClipboardCheck}
          tone="secondary"
          title="课程作答与提交策略"
          description="控制章节测验与独立作业的交卷模式、覆盖率门槛与未及格自动重做"
        />

        <div className="space-y-2">
          <span className="block text-[13px] font-medium text-on-surface">答题提交策略</span>
          <SegmentedButton
            ariaLabel="答题提交策略"
            fullWidth
            value={submitMode}
            onChange={handleSubmitModeChange}
            options={[
              { value: 'save', label: '仅保存' },
              { value: 'review', label: '人工核验' },
              { value: 'auto', label: '自动提交' },
            ]}
          />
          <p className="text-xs leading-relaxed text-on-surface-variant">
            {submitMode === 'review'
              ? '答题完成后将暂停并弹出核验抽屉，确认修改后再决定提交或仅保存。'
              : submitMode === 'auto'
                ? '覆盖率达到设定阈值后将直接提交测验与作业，交卷后通常不可撤回。'
                : '仅填涂并保存答案，不自动交卷。'}
          </p>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-3.5">
          <div className="space-y-1">
            <Label htmlFor="engine-cover-rate">最低覆盖率</Label>
            <NumberInput
              id="engine-cover-rate"
              min={0}
              max={1}
              step="0.1"
              value={tiku.cover_rate ?? 0.9}
              onValueChange={(value) => onUpdateTiku('cover_rate', value)}
              onValidityChange={(valid) => onFieldValidity?.('engine-cover-rate', valid)}
              hint="0.0–1.0，推荐 0.9"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="engine-query-delay">查询延迟（秒）</Label>
            <NumberInput
              id="engine-query-delay"
              min={0}
              step="0.5"
              value={tiku.delay ?? 1.0}
              onValueChange={(value) => onUpdateTiku('delay', value)}
              onValidityChange={(valid) => onFieldValidity?.('engine-query-delay', valid)}
              hint="题库查询间隔"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="engine-batch-size">AI 分批答题题数</Label>
            <NumberInput
              id="engine-batch-size"
              min={1}
              max={20}
              step="1"
              integer
              value={batchSize}
              onValueChange={(value) => onSyncCooperation({ batchSize: value })}
              onValidityChange={(valid) => onFieldValidity?.('engine-batch-size', valid)}
              hint="1–20 题/批，默认 5"
            />
          </div>
        </div>

        <div className="rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4 py-1">
          <SettingToggleRow
            id="engine-auto-retry"
            size="sm"
            title="测验批改未及格自动重做"
            description="锁定已答对题目并排除已错选项，在平台允许重做时自动重新作答。"
            checked={autoRetryEnabled}
            onCheckedChange={(checked) => onUpdateTiku('auto_retry_on_fail', Boolean(checked))}
          />

          {autoRetryEnabled && (
            <div className="border-t border-outline-variant/40 py-3">
              <div className="max-w-xs space-y-1.5">
                <Label htmlFor="engine-max-retry">最大重做次数</Label>
                <Select
                  id="engine-max-retry"
                  value={String(maxRetryAttempts)}
                  onChange={(e) => onUpdateTiku('max_retry_attempts', Number(e.target.value))}
                >
                  <option value="1">1 次（推荐）</option>
                  <option value="2">2 次（上限）</option>
                </Select>
              </div>
            </div>
          )}
        </div>
      </Card>

      <ConfirmDialog
        open={pendingAutoSubmit}
        title="确认开启自动提交答题"
        message={'开启后，当章节测验或独立作业的题库覆盖率达到设定阈值时将直接向学习通正式提交（交卷后通常不可撤回）。\n\n请确认题库与覆盖率配置可靠，避免误交低分测验或作业。'}
        confirmLabel="确认开启"
        cancelLabel="保持原设置"
        readSeconds={3}
        variant="danger"
        onCancel={() => setPendingAutoSubmit(false)}
        onConfirm={() => {
          setPendingAutoSubmit(false);
          onUpdateTiku('submit', 'auto');
        }}
      />
    </>
  );
}

export default CourseSubmitPolicyCard;
