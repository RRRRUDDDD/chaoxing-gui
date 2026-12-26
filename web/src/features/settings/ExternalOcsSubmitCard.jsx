import { useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, Database, Link2, ShieldAlert } from 'lucide-react';
import ExternalLink from '../../components/ExternalLink';
import {
  Card, ConfirmDialog, Label, NumberInput, SegmentedButton, Select, Switch, Textarea,
} from '../../components/ui';
import { normalizeSubmitMode } from '../../lib/courseSelection';
import { desktopBridge } from '../../lib/desktopBridge';
import { validateOcsConfigInput } from './settingsHelpers';

/**
 * External OCS Question Bank + Answer Submission Strategy card inside `/settings/engine`.
 */
export function ExternalOcsSubmitCard({
  tiku,
  engine,
  onUpdateTiku,
  onSyncCooperation,
  onFieldValidity,
}) {
  const [pendingAutoSubmit, setPendingAutoSubmit] = useState(false);

  const submitMode = normalizeSubmitMode(tiku.submit);
  const verifySsl = tiku.verify_ssl !== false;
  const autoRetryEnabled = tiku.auto_retry_on_fail === true
    || String(tiku.auto_retry_on_fail).toLowerCase() === 'true';
  const rawMaxRetry = Number(tiku.max_retry_attempts ?? 1);
  const maxRetryAttempts = Number.isFinite(rawMaxRetry)
    ? Math.max(1, Math.min(2, Math.trunc(rawMaxRetry)))
    : 1;
  const batchSize = Number(tiku.batch_size ?? engine.batchSize ?? 5);

  const ocsValidation = useMemo(
    () => validateOcsConfigInput(tiku.config || ''),
    [tiku.config],
  );

  const handleSubmitModeChange = (next) => {
    if (next === 'auto' && submitMode !== 'auto') {
      setPendingAutoSubmit(true);
      return;
    }
    onUpdateTiku('submit', next);
  };

  return (
    <>
      <Card variant="tonal" padding="md" className="space-y-4" data-testid="ocs-and-submit-card">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <Database className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-on-surface">外部 OCS 题库与答题提交策略</h3>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              配置兼容 OCS 的第三方题库规则，以及章节测验和独立作业的提交与重做行为。
            </p>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="engine-ocs-config">外部 OCS 题库配置（JSON 数组或订阅链接）</Label>
            <ExternalLink
              href="https://docs.ocsjs.com/docs/work"
              openDesktop={desktopBridge.openOcsDocs}
              className="text-xs font-medium text-primary hover:underline"
            >
              查看 OCS 题库格式文档
            </ExternalLink>
          </div>
          <Textarea
            id="engine-ocs-config"
            rows={7}
            spellCheck={false}
            invalid={ocsValidation.status === 'error'}
            value={tiku.config || ''}
            onChange={(e) => onUpdateTiku('config', e.target.value)}
            placeholder={'[\n  {\n    "name": "示例题库",\n    "url": "https://example.com/search",\n    "method": "get",\n    "data": { "question": "${title}" }\n  }\n]'}
            className="font-mono text-xs"
          />
          <p
            role={ocsValidation.status === 'error' ? 'alert' : 'status'}
            data-testid="ocs-validation-hint"
            className={`flex items-center gap-1.5 text-xs ${
              ocsValidation.status === 'error'
                ? 'font-medium text-error'
                : ocsValidation.status === 'valid' || ocsValidation.status === 'url'
                  ? 'text-tertiary'
                  : 'text-on-surface-variant'
            }`}
          >
            {ocsValidation.status === 'error' && <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            {ocsValidation.status === 'valid' && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            {ocsValidation.status === 'url' && <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{ocsValidation.message}</span>
          </p>
        </div>

        <div className="space-y-2 rounded-[12px] bg-app-canvas p-3">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="engine-verify-ssl" className="cursor-pointer text-xs">
              校验外部题库 HTTPS 证书
            </Label>
            <Switch
              id="engine-verify-ssl"
              size="sm"
              checked={verifySsl}
              onCheckedChange={(checked) => onUpdateTiku('verify_ssl', Boolean(checked))}
            />
          </div>
          {!verifySsl && (
            <p
              role="alert"
              className="flex items-start gap-1.5 rounded-[10px] bg-error-container px-3 py-2 text-xs text-on-error-container"
            >
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>已关闭证书校验：题库请求可能被窃听或篡改，仅在确认地址可信时使用。</span>
            </p>
          )}
        </div>

        <div className="space-y-2 border-t border-outline-variant/60 pt-4">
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
          <p className="text-xs text-on-surface-variant">
            {submitMode === 'review'
              ? '答题完成后将暂停并弹出核验抽屉，确认修改后再决定提交或仅保存。'
              : submitMode === 'auto'
                ? '覆盖率达到设定阈值后将直接提交测验与作业，交卷后通常不可撤回。'
                : '仅填涂并保存答案，不自动交卷。'}
          </p>
        </div>

        <div className="grid gap-3.5 sm:grid-cols-3">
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

        <div className="space-y-3 rounded-[12px] bg-app-canvas p-3.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <Label htmlFor="engine-auto-retry" className="cursor-pointer text-xs">
                测验批改未及格自动重做
              </Label>
              <p className="mt-0.5 text-[11px] text-on-surface-variant">
                锁定已答对题目并排除已错选项，在平台允许重做时自动重新作答。
              </p>
            </div>
            <Switch
              id="engine-auto-retry"
              size="sm"
              checked={autoRetryEnabled}
              onCheckedChange={(checked) => onUpdateTiku('auto_retry_on_fail', Boolean(checked))}
            />
          </div>
          {autoRetryEnabled && (
            <div className="max-w-xs space-y-1">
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

export default ExternalOcsSubmitCard;
