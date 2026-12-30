import { useState } from 'react';
import {
  ArrowLeft, Cpu, Eye, EyeOff, RefreshCw, Trash2,
} from 'lucide-react';
import {
  Badge, Button, Card, ConfirmDialog, Input, Label, Select, Switch,
} from '../../components/ui';
import { AddModelForm, type AutofillLocalServicePayload } from './AddModelForm';
import { CollapsibleRow, SettingCardFooter, SettingCardHeader } from './components';
import { CustomHeadersEditor } from './CustomHeadersEditor';
import { ModelRowItem } from './ModelRowItem';
import {
  normalizeCustomHeaders,
  type AiModel,
  type AiModelTestResult,
  type AiPlatform,
  type CreateModelEntryInput,
} from './settingsHelpers';

export interface ProviderDetailPanelProps {
  platform: AiPlatform | null;
  selectedTextModels: string[];
  selectedSummaryModel: string;
  selectedVisionModel: string;
  selectedAgentModel: string;
  discoveringModels: boolean;
  syncingPresets: boolean;
  testingModelId: string | null;
  testResults: Record<string, AiModelTestResult>;
  onBack?: () => void;
  onUpdatePlatform: (platformId: string, patch: Partial<AiPlatform>) => void;
  onDeletePlatform: (platformId: string) => void;
  onDiscoverOllamaModels: (platform: AiPlatform) => void;
  onSyncPresetModels: (platform: AiPlatform) => void;
  onTestModel: (platform: AiPlatform, model: AiModel) => void;
  onUpdateModel: (platformId: string, modelId: string, patch: Partial<AiModel>) => void;
  onDeleteModel: (platformId: string, modelId: string) => void;
  onAddModel: (payload: CreateModelEntryInput) => void;
  onAutofillLocalService?: (payload: AutofillLocalServicePayload) => void;
  onToggleRoleText: (modelId: string) => void;
  onToggleRoleSummary: (modelId: string) => void;
  onToggleRoleVision: (modelId: string) => void;
  onToggleRoleAgent: (modelId: string) => void;
}

function protocolShortLabel(apiProtocol: string | undefined): string {
  if (apiProtocol === 'openai_responses') return 'OpenAI Responses';
  if (apiProtocol === 'anthropic') return 'Anthropic Messages';
  return 'OpenAI Chat';
}

function hostFromUrl(rawUrl: string | undefined): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '未设置地址';
  try {
    return new URL(trimmed).host || trimmed;
  } catch {
    return trimmed;
  }
}

/**
 * Detail panel for a single AI provider (keyed by `activePlatform.id` by parent):
 * - SettingCardHeader + enable Switch
 * - 2-col primary credentials (Display Name + API Key)
 * - Stacked CollapsibleRows: Advanced connection settings & Custom headers
 * - Model rows + inline AddModelForm + SettingCardFooter
 * Reused on desktop (right column) and mobile (drill-down subpage with back bar).
 */
export function ProviderDetailPanel({
  platform,
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  discoveringModels,
  syncingPresets,
  testingModelId,
  testResults,
  onBack,
  onUpdatePlatform,
  onDeletePlatform,
  onDiscoverOllamaModels,
  onSyncPresetModels,
  onTestModel,
  onUpdateModel,
  onDeleteModel,
  onAddModel,
  onAutofillLocalService,
  onToggleRoleText,
  onToggleRoleSummary,
  onToggleRoleVision,
  onToggleRoleAgent,
}: ProviderDetailPanelProps) {
  const [showKey, setShowKey] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  if (!platform) return null;

  const isOllama = platform.id === 'ollama' || /ollama|11434/i.test(platform.baseUrl || '');
  const models = platform.models || [];
  const headerCount = Object.keys(normalizeCustomHeaders(platform.customHeaders)).length;
  const protocolLabel = protocolShortLabel(platform.apiProtocol);
  const hostLabel = hostFromUrl(platform.baseUrl);

  return (
    <Card
      variant="tonal"
      className="space-y-4 rounded-[16px] p-4 sm:p-5"
      data-testid="provider-detail-panel"
    >
      {onBack && (
        <div className="flex items-center gap-2 border-b border-outline-variant/50 pb-3">
          <Button type="button" variant="text" size="sm" onClick={onBack} className="-ml-2 px-2">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>返回供应商列表</span>
          </Button>
        </div>
      )}

      <SettingCardHeader
        icon={Cpu}
        tone={platform.enabled === false ? 'neutral' : 'secondary'}
        title={platform.displayName || '未命名供应商'}
        description={`${protocolLabel} · ${models.length} 个模型`}
        action={(
          <div className="flex items-center gap-2 pt-1">
            <Switch
              id={`provider-enabled-${platform.id}`}
              size="sm"
              checked={platform.enabled !== false}
              onCheckedChange={(checked) => onUpdatePlatform(platform.id, { enabled: Boolean(checked) })}
            />
            <Label htmlFor={`provider-enabled-${platform.id}`} className="cursor-pointer text-xs">
              启用供应商
            </Label>
          </div>
        )}
      />

      {/* Primary 2-Column Credentials Grid */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`provider-name-${platform.id}`}>显示名称</Label>
          <Input
            id={`provider-name-${platform.id}`}
            value={platform.displayName || ''}
            onChange={(e) => onUpdatePlatform(platform.id, {
              displayName: e.target.value,
              name: e.target.value,
            })}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`provider-key-${platform.id}`}>API Key</Label>
          <div className="relative">
            <Input
              id={`provider-key-${platform.id}`}
              type={showKey ? 'text' : 'password'}
              value={platform.apiKey || ''}
              onChange={(e) => onUpdatePlatform(platform.id, { apiKey: e.target.value })}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={
                isOllama
                  ? '本地 Ollama 通常无需填写'
                  : '输入该平台的 API Key（如 sk-...）'
              }
              className="pr-10 font-mono text-base [@media(pointer:fine)]:text-xs"
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
              className="md-state-layer absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant"
            >
              {showKey ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>

      {/* Stacked Progressive-Disclosure Accordions */}
      <div className="space-y-2.5">
        <CollapsibleRow
          title="高级连接设置"
          summary={`${protocolLabel} · ${hostLabel}`}
          defaultOpen={!platform.isPreset}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`provider-protocol-${platform.id}`}>接口协议</Label>
              <Select
                id={`provider-protocol-${platform.id}`}
                value={platform.apiProtocol || 'openai_chat'}
                onChange={(e) => onUpdatePlatform(platform.id, { apiProtocol: e.target.value })}
              >
                <option value="openai_chat">OpenAI Chat Completions (/chat/completions)</option>
                <option value="openai_responses">OpenAI Responses (/responses)</option>
                <option value="anthropic">Anthropic Messages (/messages)</option>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`provider-url-${platform.id}`}>Base URL</Label>
              <Input
                id={`provider-url-${platform.id}`}
                value={platform.baseUrl || ''}
                onChange={(e) => onUpdatePlatform(platform.id, { baseUrl: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
                className="font-mono text-xs"
              />
            </div>
          </div>
        </CollapsibleRow>

        <CollapsibleRow
          title="自定义请求头 (customHeaders)"
          summary={(
            <Badge variant={headerCount > 0 ? 'primary' : 'neutral'} size="sm" className="tnum">
              {headerCount} 项
            </Badge>
          )}
          defaultOpen={false}
        >
          <CustomHeadersEditor
            platformId={platform.id}
            headers={platform.customHeaders}
            onChange={(nextHeaders) => onUpdatePlatform(platform.id, { customHeaders: nextHeaders })}
          />
        </CollapsibleRow>
      </div>

      {/* Model List Block */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-on-surface tnum">
            模型列表（{models.length}）
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {isOllama && (
              <Button
                type="button"
                size="sm"
                variant="tonal"
                loading={discoveringModels}
                onClick={() => onDiscoverOllamaModels(platform)}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>发现本地模型</span>
              </Button>
            )}
            {platform.isPreset && (
              <Button
                type="button"
                size="sm"
                variant="tonal"
                loading={syncingPresets}
                onClick={() => onSyncPresetModels(platform)}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>同步最新预设模型</span>
              </Button>
            )}
          </div>
        </div>

        <div className="divide-y divide-outline-variant/50 overflow-hidden rounded-[14px] border border-outline-variant/60 bg-app-canvas">
          {models.length === 0 ? (
            <p className="py-6 text-center text-xs text-on-surface-variant">
              暂无模型，可在下方添加自定义模型
            </p>
          ) : (
            models.map((model) => (
              <ModelRowItem
                key={model.id}
                platform={platform}
                model={model}
                isText={selectedTextModels.includes(model.id)}
                isSummary={selectedSummaryModel === model.id}
                isVision={selectedVisionModel === model.id}
                isAgent={selectedAgentModel === model.id}
                testing={testingModelId === model.id}
                testResult={testResults[model.id]}
                onTest={onTestModel}
                onUpdateModel={onUpdateModel}
                onDeleteModel={onDeleteModel}
                onToggleRoleText={onToggleRoleText}
                onToggleRoleSummary={onToggleRoleSummary}
                onToggleRoleVision={onToggleRoleVision}
                onToggleRoleAgent={onToggleRoleAgent}
              />
            ))
          )}
        </div>

        <AddModelForm
          platform={platform}
          onAddModel={onAddModel}
          onAutofillLocalService={onAutofillLocalService}
        />
      </div>

      <SettingCardFooter
        meta={(
          <span className="tnum">
            平台 ID：<span className="font-mono">{platform.id}</span>
            {platform.isPreset ? ' · 预设平台' : ' · 自定义平台'}
          </span>
        )}
        actions={!platform.isPreset ? (
          <Button
            type="button"
            size="sm"
            variant="error-tonal"
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>删除供应商</span>
          </Button>
        ) : null}
      />

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={`删除自定义供应商「${platform.displayName}」`}
        message="确认移除该供应商及其下全部模型配置吗？需点击底部「保存全部设置」后生效。"
        confirmLabel="移除供应商"
        cancelLabel="取消"
        variant="danger"
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => {
          setConfirmDeleteOpen(false);
          onDeletePlatform(platform.id);
        }}
      />
    </Card>
  );
}

export default ProviderDetailPanel;
