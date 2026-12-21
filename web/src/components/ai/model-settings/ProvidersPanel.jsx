import { useState, useMemo } from 'react';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ToggleSwitch } from '../aiShared';
import { Cpu, Eye, EyeOff, Plus, Search, Trash2 } from 'lucide-react';
import RoleRoutingPanel, { RoleRoutingSummaryBar } from './RoleRoutingPanel';

export default function ProvidersPanel({
  platforms,
  activePlatformId,
  activePlatform,
  showKey,
  apiKeyInputRef,
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  modelLookup,
  discoveringModels,
  testingModelId,
  testResults,
  onSelectPlatform,
  onToggleShowKey,
  onAddPlatform,
  onUpdatePlatform,
  onRequestDeletePlatform,
  onDiscoverOllamaModels,
  onTestModel,
  onUpdateModel,
  onDeleteModel,
  onAddModel,
  onToggleRoleText,
  onToggleRoleSummary,
  onToggleRoleVision,
  onToggleRoleAgent,
}) {
  const [platformQuery, setPlatformQuery] = useState('');

  const filteredPlatforms = useMemo(() => {
    const q = platformQuery.trim().toLowerCase();
    if (!q) return platforms;
    return platforms.filter(
      (p) => (p.displayName || '').toLowerCase().includes(q) || (p.id || '').toLowerCase().includes(q)
    );
  }, [platforms, platformQuery]);

  return (
    <div className="space-y-4">
      <RoleRoutingSummaryBar
        selectedTextModels={selectedTextModels}
        selectedSummaryModel={selectedSummaryModel}
        selectedVisionModel={selectedVisionModel}
        selectedAgentModel={selectedAgentModel}
        modelLookup={modelLookup}
      />

      <div className="grid gap-4 lg:grid-cols-12">
        <aside className="h-fit space-y-2.5 rounded-xl border border-line bg-surface p-3.5 shadow-card lg:col-span-3">
          <div className="flex items-center justify-between px-1">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-ink">
              <Cpu className="h-3.5 w-3.5 text-brand" />
              AI 供应商 ({platforms.length})
            </span>
            <button
              type="button"
              onClick={() => {
                onAddPlatform();
                setPlatformQuery('');
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-brand hover:bg-brand-soft"
            >
              <Plus className="h-3.5 w-3.5" />
              新增
            </button>
          </div>

          {platforms.length > 6 && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <Input
                value={platformQuery}
                onChange={(e) => setPlatformQuery(e.target.value)}
                placeholder="筛选平台..."
                className="h-8 pl-8 text-xs"
              />
            </div>
          )}

          <div className="max-h-[480px] space-y-1 overflow-y-auto pr-0.5">
            {filteredPlatforms.map((p) => {
              const active = activePlatformId === p.id;
              const enabledCount = (p.models || []).filter((m) => m.enabled !== false).length;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectPlatform(p.id)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition ${
                    active ? 'bg-brand-soft font-medium text-brand' : 'text-body hover:bg-soft hover:text-ink'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate">{p.displayName}</p>
                    <p className="text-[10px] text-faint tnum">
                      {enabledCount} 模型 {p.enabled === false ? '· 已停用' : ''}
                    </p>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      p.enabled === false
                        ? 'bg-soft text-faint'
                        : p.apiKey
                          ? 'bg-success/10 text-success-ink'
                          : 'bg-soft text-faint'
                    }`}
                  >
                    {p.enabled === false ? '已停用' : p.apiKey ? '已配' : '未配'}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        {activePlatform && (
          <div className="space-y-5 rounded-xl border border-line bg-surface p-5 shadow-card lg:col-span-9">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3.5">
              <div className="flex items-center gap-3">
                <h3 className="text-base font-semibold text-ink">{activePlatform.displayName}</h3>
                <ToggleSwitch
                  id={`plat-en-${activePlatform.id}`}
                  checked={activePlatform.enabled !== false}
                  onChange={(v) => onUpdatePlatform(activePlatform.id, { enabled: v })}
                  label="启用平台"
                />
              </div>
              {!activePlatform.isPreset && (
                <Button size="sm" variant="ghost" onClick={() => onRequestDeletePlatform(activePlatform)}>
                  <Trash2 className="h-3.5 w-3.5 text-danger" />
                  删除平台
                </Button>
              )}
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>显示名称</Label>
                <Input
                  value={activePlatform.displayName}
                  onChange={(e) => onUpdatePlatform(activePlatform.id, { displayName: e.target.value, name: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label>接口协议</Label>
                <Select
                  value={activePlatform.apiProtocol}
                  onChange={(e) => onUpdatePlatform(activePlatform.id, { apiProtocol: e.target.value })}
                >
                  <option value="openai_chat">OpenAI Chat Completions (/chat/completions)</option>
                  <option value="openai_responses">OpenAI Responses (/responses)</option>
                  <option value="anthropic">Anthropic Messages (/messages)</option>
                </Select>
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label>Base URL</Label>
                <Input
                  value={activePlatform.baseUrl}
                  onChange={(e) => onUpdatePlatform(activePlatform.id, { baseUrl: e.target.value })}
                  placeholder="https://api.deepseek.com/v1"
                />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label>API Key</Label>
                <div className="relative">
                  <Input
                    ref={apiKeyInputRef}
                    type={showKey ? 'text' : 'password'}
                    value={activePlatform.apiKey || ''}
                    onChange={(e) => onUpdatePlatform(activePlatform.id, { apiKey: e.target.value })}
                    placeholder="输入该平台的 API Key（如 sk-...）"
                    className="pr-10 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={onToggleShowKey}
                    aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-faint hover:bg-soft hover:text-ink"
                  >
                    {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
            </div>

            <RoleRoutingPanel
              platform={activePlatform}
              selectedTextModels={selectedTextModels}
              selectedSummaryModel={selectedSummaryModel}
              selectedVisionModel={selectedVisionModel}
              selectedAgentModel={selectedAgentModel}
              discoveringModels={discoveringModels}
              testingModelId={testingModelId}
              testResults={testResults}
              onDiscoverOllamaModels={onDiscoverOllamaModels}
              onTestModel={onTestModel}
              onUpdateModel={onUpdateModel}
              onDeleteModel={onDeleteModel}
              onAddModel={onAddModel}
              onToggleRoleText={onToggleRoleText}
              onToggleRoleSummary={onToggleRoleSummary}
              onToggleRoleVision={onToggleRoleVision}
              onToggleRoleAgent={onToggleRoleAgent}
            />
          </div>
        )}
      </div>
    </div>
  );
}
