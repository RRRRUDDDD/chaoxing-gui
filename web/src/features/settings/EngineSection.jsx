import { SlidersHorizontal } from 'lucide-react';
import { Card, Input, Label, Select, Switch } from '../../components/ui';
import { ExternalOcsSubmitCard } from './ExternalOcsSubmitCard';
import { LocalOcsServerCard } from './LocalOcsServerCard';
import { WebSearchCard } from './WebSearchCard';
import { PRIORITY_OPTIONS } from './settingsHelpers';

/**
 * `/settings/engine` — Single source of truth for dual-bank cooperation,
 * external OCS rules, answer submission policies, web search, and local OCS HTTP server.
 */
export function EngineSection({
  chaoxingDraft,
  aiDraft,
  folders = [],
  searchProviders = [],
  isCompact,
  onUpdateTiku,
  onUpdateAi,
  onSyncPersistedEngine,
  onSyncCooperation,
  onFieldValidity,
}) {
  if (!chaoxingDraft || !aiDraft) return null;

  const tiku = chaoxingDraft.tiku_config || {};
  const engine = aiDraft.engine || {};
  const aiEnabled = engine.enabled === true || tiku.ai_enabled === true || String(tiku.ai_enabled) === 'true';
  const priority = engine.priority || tiku.ai_priority || 'local_ocs_ai';

  return (
    <div className="space-y-4">
      <Card variant="tonal" padding="md" className="space-y-4" data-testid="dual-bank-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-on-surface">双题库协同策略</h3>
              <p className="mt-0.5 text-xs text-on-surface-variant">
                统一控制自动学习与独立作业时的查题顺序、超时重试与本地题库沉淀规则。
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Switch
              id="engine-ai-enabled"
              checked={aiEnabled}
              onCheckedChange={(checked) => onSyncCooperation({ enabled: Boolean(checked) })}
            />
            <Label htmlFor="engine-ai-enabled" className="cursor-pointer text-xs">
              启用 AI 题库协同
            </Label>
          </div>
        </div>

        <div className="space-y-2">
          <span className="block text-[13px] font-medium text-on-surface">查题优先级策略</span>
          <div role="radiogroup" aria-label="查题优先级策略" className="grid gap-2.5 sm:grid-cols-2">
            {PRIORITY_OPTIONS.map((opt) => {
              const active = priority === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onSyncCooperation({ priority: opt.id })}
                  className={`md-state-layer rounded-[14px] border p-3.5 text-left transition-colors ${
                    active
                      ? 'border-primary bg-secondary-container text-on-secondary-container'
                      : 'border-outline-variant bg-app-canvas text-on-surface hover:border-outline'
                  }`}
                >
                  <p className="text-xs font-semibold">{opt.title}</p>
                  <p className="mt-1 text-[11px] leading-relaxed opacity-85">{opt.description}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-3.5 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="engine-default-folder">新答案默认入库文件夹</Label>
            <Select
              id="engine-default-folder"
              value={String(engine.defaultFolderId ?? 0)}
              onChange={(e) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), defaultFolderId: Number(e.target.value) },
              }))}
            >
              {folders.length > 0
                ? folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)
                : <option value="0">默认文件夹</option>}
            </Select>
          </div>

          <div className="space-y-1">
            <Label htmlFor="engine-model-timeout">模型超时（秒）</Label>
            <Input
              id="engine-model-timeout"
              type="number"
              min={5}
              max={300}
              value={engine.modelTimeout ?? 45}
              onChange={(e) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), modelTimeout: Number(e.target.value) || 45 },
              }))}
              className="tnum"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="engine-model-retry">模型重试次数</Label>
            <Input
              id="engine-model-retry"
              type="number"
              min={0}
              max={5}
              value={engine.modelRetryCount ?? 2}
              onChange={(e) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), modelRetryCount: Math.max(0, Number(e.target.value) || 0) },
              }))}
              className="tnum"
            />
          </div>
        </div>

        <div className="grid gap-3 rounded-[14px] bg-app-canvas p-3.5 sm:grid-cols-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <Label htmlFor="engine-auto-save" className="cursor-pointer text-xs">新答案自动入库</Label>
              <p className="mt-0.5 text-[11px] text-on-surface-variant">查到的新题自动沉淀本地</p>
            </div>
            <Switch
              id="engine-auto-save"
              size="sm"
              checked={engine.autoSaveToBank !== false}
              onCheckedChange={(checked) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), autoSaveToBank: Boolean(checked) },
              }))}
            />
          </div>

          <div className="flex items-start justify-between gap-2">
            <div>
              <Label htmlFor="engine-same-check" className="cursor-pointer text-xs">AI 同题判重</Label>
              <p className="mt-0.5 text-[11px] text-on-surface-variant">识别微调变体复用答案</p>
            </div>
            <Switch
              id="engine-same-check"
              size="sm"
              checked={engine.enableSameQuestionCheck !== false}
              onCheckedChange={(checked) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), enableSameQuestionCheck: Boolean(checked) },
              }))}
            />
          </div>

          <div className="flex items-start justify-between gap-2">
            <div>
              <Label htmlFor="engine-vision-direct" className="cursor-pointer text-xs">视觉直答图片题</Label>
              <p className="mt-0.5 text-[11px] text-on-surface-variant">含图题目直连视觉模型</p>
            </div>
            <Switch
              id="engine-vision-direct"
              size="sm"
              checked={engine.enableVisionForImages !== false}
              onCheckedChange={(checked) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), enableVisionForImages: Boolean(checked) },
              }))}
            />
          </div>
        </div>
      </Card>

      <ExternalOcsSubmitCard
        tiku={tiku}
        engine={engine}
        onUpdateTiku={onUpdateTiku}
        onSyncCooperation={onSyncCooperation}
        onFieldValidity={onFieldValidity}
      />

      <WebSearchCard aiDraft={aiDraft} searchProviders={searchProviders} onUpdateAi={onUpdateAi} />

      <LocalOcsServerCard
        aiDraft={aiDraft}
        isCompact={isCompact}
        onUpdateAi={onUpdateAi}
        onSyncPersistedEngine={onSyncPersistedEngine}
      />
    </div>
  );
}

export default EngineSection;
