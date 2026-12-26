import { useState } from 'react';
import {
  ArrowLeft, ChevronDown, ChevronUp, Eye, EyeOff, RefreshCw, Trash2,
} from 'lucide-react';
import {
  Badge, Button, Card, ConfirmDialog, Input, Label, Select, Switch,
} from '../../components/ui';
import { AddModelForm } from './AddModelForm';
import { CustomHeadersEditor } from './CustomHeadersEditor';
import { ModelRowItem } from './ModelRowItem';
import { normalizeCustomHeaders } from './settingsHelpers';

/**
 * Detail panel for a single AI provider:
 * - Credentials & protocol settings
 * - Collapsible `customHeaders` key-value editor
 * - Ollama local model discovery + sync latest preset models
 * - Slim model rows + inline add-model form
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
  onToggleRoleText,
  onToggleRoleSummary,
  onToggleRoleVision,
  onToggleRoleAgent,
}) {
  const [showKey, setShowKey] = useState(false);
  const [headersOpen, setHeadersOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  if (!platform) return null;

  const isOllama = platform.id === 'ollama' || /ollama|11434/i.test(platform.baseUrl || '');
  const headerCount = Object.keys(normalizeCustomHeaders(platform.customHeaders)).length;

  return (
    <Card variant="outlined" padding="md" className="space-y-5" data-testid="provider-detail-panel">
      {onBack && (
        <div className="flex items-center gap-2 border-b border-outline-variant/60 pb-3">
          <Button type="button" variant="text" size="sm" onClick={onBack} className="-ml-2 px-2">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>返回供应商列表</span>
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-outline-variant/60 pb-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="text-base font-semibold text-on-surface">{platform.displayName}</h3>
          <div className="flex items-center gap-2">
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
        </div>

        {!platform.isPreset && (
          <Button
            type="button"
            size="sm"
            variant="error-tonal"
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>删除供应商</span>
          </Button>
        )}
      </div>

      <div className="grid gap-3.5 sm:grid-cols-2">
        <div className="space-y-1">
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

        <div className="space-y-1">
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

        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`provider-url-${platform.id}`}>Base URL</Label>
          <Input
            id={`provider-url-${platform.id}`}
            value={platform.baseUrl || ''}
            onChange={(e) => onUpdatePlatform(platform.id, { baseUrl: e.target.value })}
            placeholder="https://api.deepseek.com/v1"
            className="font-mono text-xs"
          />
        </div>

        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`provider-key-${platform.id}`}>API Key</Label>
          <div className="relative">
            <Input
              id={`provider-key-${platform.id}`}
              type={showKey ? 'text' : 'password'}
              value={platform.apiKey || ''}
              onChange={(e) => onUpdatePlatform(platform.id, { apiKey: e.target.value })}
              placeholder="输入该平台的 API Key（如 sk-...）"
              className="pr-10 font-mono text-xs"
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

      {/* Collapsible customHeaders key-value editor */}
      <div className="rounded-[12px] border border-outline-variant/70 bg-app-card-tonal px-3.5 py-2.5">
        <button
          type="button"
          aria-expanded={headersOpen}
          onClick={() => setHeadersOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 py-0.5 text-left text-xs font-medium text-on-surface"
        >
          <span className="inline-flex items-center gap-2">
            <span>自定义请求头 (customHeaders)</span>
            <Badge variant={headerCount > 0 ? 'primary' : 'neutral'} size="sm" className="tnum">
              {headerCount} 项
            </Badge>
          </span>
          {headersOpen
            ? <ChevronUp className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
            : <ChevronDown className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />}
        </button>
        {headersOpen && (
          <div className="mt-3 border-t border-outline-variant/60 pt-3">
            <CustomHeadersEditor
              platformId={platform.id}
              headers={platform.customHeaders}
              onChange={(nextHeaders) => onUpdatePlatform(platform.id, { customHeaders: nextHeaders })}
            />
          </div>
        )}
      </div>

      {/* Model list */}
      <div className="space-y-3 border-t border-outline-variant/60 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-semibold text-on-surface tnum">
            模型列表（{(platform.models || []).length}）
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
                variant="outlined"
                loading={syncingPresets}
                onClick={() => onSyncPresetModels(platform)}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>同步最新预设模型</span>
              </Button>
            )}
          </div>
        </div>

        <div className="divide-y divide-outline-variant/60 overflow-hidden rounded-[14px] border border-outline-variant/70">
          {(platform.models || []).length === 0 ? (
            <p className="bg-app-canvas py-6 text-center text-xs text-on-surface-variant">
              暂无模型，可在下方添加自定义模型
            </p>
          ) : (
            (platform.models || []).map((model) => (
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

        <AddModelForm platform={platform} onAddModel={onAddModel} />
      </div>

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
