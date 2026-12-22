import { useState } from 'react';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ToggleSwitch } from '../aiShared';
import {
  Check, CheckCircle2, ChevronDown, ChevronUp, Loader2, PlugZap, Plus,
  RefreshCw, Sparkles, Trash2, XCircle,
} from 'lucide-react';

export function RoleRoutingSummaryBar({
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  modelLookup,
}) {
  return (
    <div className="grid gap-2.5 rounded-xl border border-line bg-surface p-3.5 text-xs shadow-card sm:grid-cols-2 xl:grid-cols-4">
      <div className="rounded-xl bg-canvas/80 px-3 py-2">
        <p className="text-[11px] text-faint">基础答题模型 ({selectedTextModels.length}/5)</p>
        <p className="mt-0.5 truncate font-medium text-ink">
          {selectedTextModels.length > 0
            ? selectedTextModels.map((id) => modelLookup.get(id) || id).join('、')
            : '未选择（请在下方勾选「答题」）'}
        </p>
      </div>
      <div className="rounded-xl bg-canvas/80 px-3 py-2">
        <p className="text-[11px] text-faint">汇总复核模型</p>
        <p className="mt-0.5 truncate font-medium text-ink">
          {selectedSummaryModel ? (modelLookup.get(selectedSummaryModel) || selectedSummaryModel) : '自动多数投票'}
        </p>
      </div>
      <div className="rounded-xl bg-canvas/80 px-3 py-2">
        <p className="text-[11px] text-faint">图片视觉直答模型</p>
        <p className="mt-0.5 truncate font-medium text-ink">
          {selectedVisionModel ? (modelLookup.get(selectedVisionModel) || selectedVisionModel) : '自动选用已配视觉模型'}
        </p>
      </div>
      <div className="rounded-xl bg-canvas/80 px-3 py-2">
        <p className="text-[11px] text-faint">AI 助教 / 图谱模型</p>
        <p className="mt-0.5 truncate font-medium text-ink">
          {selectedAgentModel ? (modelLookup.get(selectedAgentModel) || selectedAgentModel) : '默认跟随首个答题模型'}
        </p>
      </div>
    </div>
  );
}

export default function RoleRoutingPanel({
  platform,
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  discoveringModels,
  testingModelId,
  testResults,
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
  const [expandedModelId, setExpandedModelId] = useState(null);
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelVision, setNewModelVision] = useState(false);
  const [newModelThinking, setNewModelThinking] = useState(false);

  const handleSubmitAddModel = (e) => {
    e.preventDefault();
    if (!newModelId.trim()) return;
    const ok = onAddModel({
      rawModelId: newModelId.trim(),
      displayName: newModelName.trim(),
      hasVision: newModelVision,
      enableThinking: newModelThinking,
    });
    if (ok) {
      setNewModelId('');
      setNewModelName('');
      setNewModelVision(false);
      setNewModelThinking(false);
    }
  };

  return (
    <div className="space-y-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-ink">模型列表与角色分配（{platform.models.length}）</p>
        <div className="flex flex-wrap items-center gap-2">
          {(platform.id === 'ollama' || /ollama|11434/i.test(platform.baseUrl || '')) && (
            <Button
              size="sm"
              variant="outline"
              disabled={discoveringModels}
              onClick={() => void onDiscoverOllamaModels(platform)}
            >
              {discoveringModels
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                : <RefreshCw className="h-3.5 w-3.5" />}
              {discoveringModels ? '读取中...' : '读取本地模型'}
            </Button>
          )}
          <span className="text-[11px] text-faint">可直接点「测试」验证连通性，并就地分配为答题 / 复核 / 视觉 / 助教</span>
        </div>
      </div>

      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {platform.models.length === 0 ? (
          <p className="py-6 text-center text-xs text-faint">暂无模型，可在下方添加</p>
        ) : (
          platform.models.map((m) => {
            const tr = testResults[m.id];
            const expanded = expandedModelId === m.id;
            const isText = selectedTextModels.includes(m.id);
            const isSummary = selectedSummaryModel === m.id;
            const isVision = selectedVisionModel === m.id;
            const isAgent = selectedAgentModel === m.id;
            const disabledModel = m.enabled === false || platform.enabled === false;
            return (
              <div key={m.id} className="bg-surface">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 text-xs">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ToggleSwitch
                        id={`m-en-${m.id}`}
                        checked={m.enabled !== false}
                        onChange={(v) => onUpdateModel(platform.id, m.id, { enabled: v })}
                      />
                      <span className={`font-medium ${m.enabled === false ? 'text-faint line-through' : 'text-ink'}`}>
                        {m.displayName}
                      </span>
                      <span className="rounded bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-faint">
                        {m.modelId}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pl-11 text-[11px]">
                      <button
                        type="button"
                        disabled={disabledModel}
                        onClick={() => onToggleRoleText(m.id)}
                        title="设为并发基础答题模型（最多5个）"
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors disabled:opacity-45 ${
                          isText
                            ? 'border-brand bg-brand text-white shadow-xs'
                            : 'border-line bg-surface text-body hover:border-brand/40 hover:text-brand'
                        }`}
                      >
                        {isText && <Check className="h-3 w-3" />}
                        答题
                      </button>
                      <button
                        type="button"
                        disabled={disabledModel}
                        onClick={() => onToggleRoleSummary(m.id)}
                        title="设为汇总复核模型"
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors disabled:opacity-45 ${
                          isSummary
                            ? 'border-accent bg-accent text-white shadow-xs'
                            : 'border-line bg-surface text-body hover:border-accent/40 hover:text-accent-ink'
                        }`}
                      >
                        {isSummary && <Check className="h-3 w-3" />}
                        复核
                      </button>
                      {m.hasVision && (
                        <button
                          type="button"
                          disabled={disabledModel}
                          onClick={() => onToggleRoleVision(m.id)}
                          title="设为图片题视觉直答模型"
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors disabled:opacity-45 ${
                            isVision
                              ? 'border-success bg-success text-white shadow-xs'
                              : 'border-line bg-surface text-body hover:border-success/40 hover:text-success-ink'
                          }`}
                        >
                          {isVision && <Check className="h-3 w-3" />}
                          视觉直答
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={disabledModel}
                        onClick={() => onToggleRoleAgent(m.id)}
                        title="设为 AI 助教与知识图谱专用模型"
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-medium transition-colors disabled:opacity-45 ${
                          isAgent
                            ? 'border-warning bg-warning text-white shadow-xs'
                            : 'border-line bg-surface text-body hover:border-warning/40 hover:text-warning-ink'
                        }`}
                      >
                        {isAgent ? <Check className="h-3 w-3" /> : <Sparkles className="h-2.5 w-2.5" />}
                        助教
                      </button>

                      <span className="mx-0.5 text-line">|</span>

                      <button
                        type="button"
                        onClick={() => onUpdateModel(platform.id, m.id, { hasVision: !m.hasVision })}
                        className={`rounded-md border px-2 py-0.5 transition-colors ${
                          m.hasVision
                            ? 'border-accent/25 bg-accent-soft font-medium text-accent-ink'
                            : 'border-line bg-canvas text-faint hover:text-ink'
                        }`}
                      >
                        视觉多模态
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdateModel(platform.id, m.id, { enableThinking: !m.enableThinking })}
                        className={`rounded-md border px-2 py-0.5 transition ${
                          m.enableThinking
                            ? 'border-brand/25 bg-brand-soft font-medium text-brand'
                            : 'border-line bg-canvas text-faint hover:text-ink'
                        }`}
                      >
                        深度思考
                      </button>
                      <button
                        type="button"
                        onClick={() => setExpandedModelId(expanded ? null : m.id)}
                        className="inline-flex items-center gap-0.5 text-faint hover:text-ink"
                      >
                        高级参数
                        {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                      </button>
                      {tr && (
                        <span className={`inline-flex items-center gap-1 font-medium ${tr.ok ? 'text-success-ink' : 'text-danger'}`}>
                          {tr.ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                          {tr.ok ? `连通成功 (${tr.latencyMs}ms)` : tr.error}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={testingModelId === m.id}
                      onClick={() => void onTestModel(platform, m)}
                    >
                      {testingModelId === m.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
                      测试
                    </Button>
                    <button
                      type="button"
                      onClick={() => onDeleteModel(platform.id, m.id)}
                      title="删除模型"
                      className="rounded-lg p-1.5 text-faint hover:bg-soft hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {expanded && (
                  <div className="grid gap-3 border-t border-line bg-canvas/60 px-4 py-3 text-xs sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label>Temperature</Label>
                      <Input
                        type="number"
                        step="0.1"
                        min="0"
                        max="2"
                        className="h-8 text-xs"
                        value={m.temperature ?? 0.2}
                        onChange={(e) => onUpdateModel(platform.id, m.id, { temperature: Number(e.target.value) })}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>Max Tokens</Label>
                      <Input
                        type="number"
                        step="256"
                        min="256"
                        max="65536"
                        className="h-8 text-xs"
                        value={m.maxTokens ?? 4096}
                        onChange={(e) => onUpdateModel(platform.id, m.id, { maxTokens: Number(e.target.value) || 4096 })}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>思考强度</Label>
                      <Select
                        className="h-8 text-xs"
                        value={m.thinkingEffort || 'medium'}
                        onChange={(e) => onUpdateModel(platform.id, m.id, { thinkingEffort: e.target.value })}
                      >
                        <option value="low">低 (low)</option>
                        <option value="medium">中 (medium)</option>
                        <option value="high">高 (high)</option>
                      </Select>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <form onSubmit={handleSubmitAddModel} className="space-y-2.5 rounded-xl border border-dashed border-line bg-canvas/70 p-3.5">
        <p className="text-xs font-medium text-body">向 {platform.displayName} 添加新模型</p>
        <div className="grid gap-2 sm:grid-cols-12">
          <Input
            className="h-9 text-xs sm:col-span-5"
            placeholder="模型 ID（如 gpt-6.2-sol、deepseek-flash）"
            value={newModelId}
            onChange={(e) => setNewModelId(e.target.value)}
          />
          <Input
            className="h-9 text-xs sm:col-span-4"
            placeholder="显示名称（选填）"
            value={newModelName}
            onChange={(e) => setNewModelName(e.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" className="h-9 sm:col-span-3" disabled={!newModelId.trim()}>
            <Plus className="h-3.5 w-3.5" />
            添加模型
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-4 pt-0.5 text-xs">
          <ToggleSwitch id="new-m-vision" checked={newModelVision} onChange={setNewModelVision} label="支持视觉图片题" />
          <ToggleSwitch id="new-m-thinking" checked={newModelThinking} onChange={setNewModelThinking} label="支持深度思考" />
        </div>
      </form>
    </div>
  );
}
