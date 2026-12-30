import { useState } from 'react';
import {
  Brain, CheckCircle2, ChevronDown, ChevronUp, Eye, PlugZap, Trash2, XCircle,
} from 'lucide-react';
import {
  Badge, Button, ConfirmDialog, FilterChip, Input, Label, Select, Switch,
} from '../../components/ui';
import type { AiModel, AiModelTestResult, AiPlatform } from './settingsHelpers';

export interface ModelRowItemProps {
  platform: AiPlatform;
  model: AiModel;
  isText: boolean;
  isSummary: boolean;
  isVision: boolean;
  isAgent: boolean;
  testing: boolean;
  testResult?: AiModelTestResult;
  onTest: (platform: AiPlatform, model: AiModel) => void;
  onUpdateModel: (platformId: string, modelId: string, patch: Partial<AiModel>) => void;
  onDeleteModel: (platformId: string, modelId: string) => void;
  onToggleRoleText: (modelId: string) => void;
  onToggleRoleSummary: (modelId: string) => void;
  onToggleRoleVision: (modelId: string) => void;
  onToggleRoleAgent: (modelId: string) => void;
}

/**
 * Slim MD3 model row:
 * - Primary row: enable switch, name & modelId, vision/thinking icons, role badges, latency, test, expand, delete
 * - Collapsible drawer: 4 role assignment chips, capability toggles, Temperature / MaxTokens / ThinkingEffort
 */
export function ModelRowItem({
  platform,
  model,
  isText,
  isSummary,
  isVision,
  isAgent,
  testing,
  testResult,
  onTest,
  onUpdateModel,
  onDeleteModel,
  onToggleRoleText,
  onToggleRoleSummary,
  onToggleRoleVision,
  onToggleRoleAgent,
}: ModelRowItemProps) {
  const [expanded, setExpanded] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const disabledModel = model.enabled === false || platform.enabled === false;

  const assignedLabels: string[] = [];
  if (isText) assignedLabels.push('答题');
  if (isSummary) assignedLabels.push('复核');
  if (isVision) assignedLabels.push('视觉');
  if (isAgent) assignedLabels.push('助教');

  return (
    <div className="bg-app-canvas" data-testid={`model-row-${model.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Switch
            id={`model-enabled-${model.id}`}
            size="sm"
            aria-label={`启用模型 ${model.displayName}`}
            checked={model.enabled !== false}
            onCheckedChange={(checked) => onUpdateModel(platform.id, model.id, { enabled: Boolean(checked) })}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`truncate font-medium ${
                  model.enabled === false ? 'text-on-surface-variant line-through' : 'text-on-surface'
                }`}
              >
                {model.displayName}
              </span>
              <span className="truncate rounded-[6px] bg-surface-container px-1.5 py-0.5 font-mono text-[11px] text-on-surface-variant">
                {model.modelId}
              </span>
              {model.hasVision && (
                <span
                  title="支持视觉多模态"
                  aria-label="支持视觉多模态"
                  className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-secondary-container text-on-secondary-container"
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                </span>
              )}
              {model.enableThinking && (
                <span
                  title="支持深度思考"
                  aria-label="支持深度思考"
                  className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-surface-container text-primary"
                >
                  <Brain className="h-3 w-3" aria-hidden="true" />
                </span>
              )}
              {assignedLabels.map((roleLabel) => (
                <Badge key={roleLabel} variant="primary" size="sm">
                  {roleLabel}
                </Badge>
              ))}
            </div>

            {testResult && (
              <p
                className={`mt-1 inline-flex items-center gap-1 text-[11px] font-medium tnum ${
                  testResult.ok ? 'text-tertiary' : 'text-error'
                }`}
              >
                {testResult.ok
                  ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  : <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                <span>{testResult.ok ? `连通成功 · ${testResult.latencyMs ?? 0}ms` : testResult.error}</span>
              </p>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant="outlined"
            loading={testing}
            onClick={() => onTest(platform, model)}
          >
            <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />
            <span>测试</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="text"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span>角色与参数</span>
            {expanded
              ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="text"
            aria-label={`删除模型 ${model.displayName}`}
            onClick={() => setConfirmDelete(true)}
            className="text-on-surface-variant hover:text-error"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-outline-variant/50 bg-surface-container px-4 py-3 text-xs">
          <div className="space-y-1.5">
            <span className="block text-[11px] font-medium text-on-surface-variant">角色分配</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <FilterChip
                selected={isText}
                disabled={disabledModel}
                onClick={() => onToggleRoleText(model.id)}
              >
                基础答题
              </FilterChip>
              <FilterChip
                selected={isSummary}
                disabled={disabledModel}
                onClick={() => onToggleRoleSummary(model.id)}
              >
                汇总复核
              </FilterChip>
              <FilterChip
                selected={isVision}
                disabled={disabledModel || !model.hasVision}
                onClick={() => onToggleRoleVision(model.id)}
              >
                视觉直答
              </FilterChip>
              <FilterChip
                selected={isAgent}
                disabled={disabledModel}
                onClick={() => onToggleRoleAgent(model.id)}
              >
                助教图谱
              </FilterChip>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-0.5">
            <div className="flex items-center gap-2">
              <Switch
                id={`model-vision-${model.id}`}
                size="sm"
                checked={Boolean(model.hasVision)}
                onCheckedChange={(checked) => onUpdateModel(platform.id, model.id, { hasVision: Boolean(checked) })}
              />
              <Label htmlFor={`model-vision-${model.id}`} className="cursor-pointer text-xs">
                支持视觉多模态
              </Label>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id={`model-thinking-${model.id}`}
                size="sm"
                checked={Boolean(model.enableThinking)}
                onCheckedChange={(checked) => onUpdateModel(platform.id, model.id, { enableThinking: Boolean(checked) })}
              />
              <Label htmlFor={`model-thinking-${model.id}`} className="cursor-pointer text-xs">
                支持深度思考
              </Label>
            </div>
          </div>

          <div className="grid gap-3 pt-1 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`model-temp-${model.id}`}>Temperature</Label>
              <Input
                id={`model-temp-${model.id}`}
                type="number"
                inputMode="decimal"
                step="0.1"
                min="0"
                max="2"
                value={model.temperature ?? 0.2}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onUpdateModel(platform.id, model.id, {
                    temperature: Number.isFinite(val) ? val : 0.2,
                  });
                }}
                className="h-9 text-base tnum [@media(pointer:fine)]:text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`model-tokens-${model.id}`}>Max Tokens</Label>
              <Input
                id={`model-tokens-${model.id}`}
                type="number"
                inputMode="numeric"
                step="256"
                min="128"
                max="128000"
                value={model.maxTokens ?? 4096}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onUpdateModel(platform.id, model.id, {
                    maxTokens: Number.isFinite(val) && val > 0 ? val : 4096,
                  });
                }}
                className="h-9 text-base tnum [@media(pointer:fine)]:text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`model-effort-${model.id}`}>思考强度</Label>
              <Select
                id={`model-effort-${model.id}`}
                value={model.thinkingEffort || 'medium'}
                onChange={(e) => onUpdateModel(platform.id, model.id, { thinkingEffort: e.target.value })}
                className="h-9 text-base [@media(pointer:fine)]:text-xs"
              >
                <option value="low">低 (low)</option>
                <option value="medium">中 (medium)</option>
                <option value="high">高 (high)</option>
              </Select>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="确认删除模型"
        message={`确定要从「${platform.displayName || platform.id}」中删除模型「${model.displayName}」吗？若该模型已分配角色，请同步检查角色配置。`}
        confirmLabel="确认删除"
        cancelLabel="取消"
        variant="danger"
        onConfirm={() => {
          setConfirmDelete(false);
          onDeleteModel(platform.id, model.id);
        }}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

export default ModelRowItem;
