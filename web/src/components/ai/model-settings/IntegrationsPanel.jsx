import { useState } from 'react';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ToggleSwitch } from '../aiShared';
import {
  CheckCircle2, ExternalLink, Eye, EyeOff, Globe, Loader2, Sliders, XCircle,
} from 'lucide-react';

const PRIORITY_CARDS = [
  {
    id: 'local_ocs_ai',
    title: '本地 SQLite → 外部 OCS → 内置 AI',
    desc: '推荐：优先秒答本地题库，未命中再查外部 OCS，最后由 AI 兜底并自动沉淀。',
  },
  {
    id: 'local_ai_ocs',
    title: '本地 SQLite → 内置 AI → 外部 OCS',
    desc: '信任 AI 推理质量时使用，本地未命中优先走多模型答题。',
  },
  {
    id: 'local_ai_only',
    title: '仅本地 SQLite + 内置 AI',
    desc: '不请求任何外部第三方 OCS 题库，完全自给自足。',
  },
  {
    id: 'ocs_only',
    title: '仅外部 OCS（答案自动入库）',
    desc: '不消耗 AI Token，仅通过外部 OCS 查题并将结果沉淀到本地。',
  },
];

const DEFAULT_SEARCH_PROVIDERS = [
  { id: 'tavily', name: 'Tavily', keyField: 'tavilyApiKey', website: 'https://www.tavily.com/' },
  { id: 'brave', name: 'Brave Search', keyField: 'braveApiKey', website: 'https://brave.com/search/api/' },
  { id: 'exa', name: 'Exa', keyField: 'exaApiKey', website: 'https://exa.ai/' },
  { id: 'zhipu', name: '智谱联网搜索', keyField: 'zhipuApiKey', website: 'https://open.bigmodel.cn/' },
  { id: 'you', name: 'You.com', keyField: 'youApiKey', website: 'https://you.com/' },
  { id: 'deepseek', name: 'DeepSeek', keyField: 'deepseekApiKey', website: 'https://api-docs.deepseek.com/' },
];

export default function IntegrationsPanel({
  section,
  draft,
  searchProviders = [],
  folders = [],
  allModels = [],
  testingSearch,
  searchTestResult,
  onUpdateDraft,
  onTestSearch,
}) {
  const [showSearchKey, setShowSearchKey] = useState(false);

  const effectiveSearchProviders = searchProviders.length ? searchProviders : DEFAULT_SEARCH_PROVIDERS;
  const currentSearchProvider =
    effectiveSearchProviders.find((s) => s.id === draft.search?.provider) || effectiveSearchProviders[0];

  if (section === 'search') {
    return (
      <section className="max-w-3xl space-y-5 rounded-xl border border-line bg-surface p-6 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
              <Globe className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-ink">联网搜题增强</h3>
              <p className="text-xs text-faint">AI 答题前先实时检索网络资料，显著提升冷门题与时政题准确率</p>
            </div>
          </div>
          <ToggleSwitch
            id="search-enabled-toggle"
            checked={Boolean(draft.search?.enabled)}
            onChange={(v) => onUpdateDraft({ ...draft, search: { ...draft.search, enabled: v } })}
            label="启用联网检索"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>搜索引擎供应商</Label>
            <Select
              value={draft.search?.provider || 'tavily'}
              onChange={(e) => onUpdateDraft({ ...draft, search: { ...draft.search, provider: e.target.value } })}
            >
              {effectiveSearchProviders.map((sp) => (
                <option key={sp.id} value={sp.id}>{sp.name}</option>
              ))}
            </Select>
            {currentSearchProvider?.website && (
              <a
                href={currentSearchProvider.website}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-[11px] text-brand hover:underline"
              >
                前往 {currentSearchProvider.name} 获取 API Key
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>

          {currentSearchProvider && (
            <div className="space-y-1.5">
              <Label>{currentSearchProvider.name} API Key</Label>
              <div className="relative">
                <Input
                  type={showSearchKey ? 'text' : 'password'}
                  value={draft.search?.[currentSearchProvider.keyField] || ''}
                  onChange={(e) =>
                    onUpdateDraft({
                      ...draft,
                      search: { ...draft.search, [currentSearchProvider.keyField]: e.target.value },
                    })
                  }
                  placeholder="填写搜索服务 API Key"
                  className="pr-10 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => setShowSearchKey((v) => !v)}
                  aria-label={showSearchKey ? '隐藏搜索 Key' : '显示搜索 Key'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-faint hover:bg-soft hover:text-ink"
                >
                  {showSearchKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button size="sm" variant="outline" onClick={onTestSearch} disabled={testingSearch}>
            {testingSearch ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Globe className="h-3.5 w-3.5" />}
            测试搜索连通
          </Button>
          {searchTestResult && (
            <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${searchTestResult.status === 'success' ? 'text-success-ink' : 'text-danger'}`}>
              {searchTestResult.status === 'success' ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
              {searchTestResult.status === 'success'
                ? `成功返回 ${searchTestResult.results?.length || 0} 条结果 (${searchTestResult.durationMs}ms)`
                : searchTestResult.error || '测试失败'}
            </span>
          )}
        </div>

        {searchTestResult?.results?.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-line bg-canvas p-3 text-xs">
            <p className="font-semibold text-ink">搜索返回预览</p>
            {searchTestResult.results.slice(0, 3).map((r, i) => (
              <div key={i} className="border-t border-line/70 pt-1.5">
                <p className="font-medium text-ink">{r.title}</p>
                <p className="line-clamp-2 text-faint">{r.snippet}</p>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (section === 'engine') {
    return (
      <section className="max-w-4xl space-y-5 rounded-xl border border-line bg-surface p-6 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
              <Sliders className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-ink">双题库协同与高级引擎策略</h3>
              <p className="text-xs text-faint">控制超星刷课时的查题顺序、超时重试与本地题库沉淀策略</p>
            </div>
          </div>
          <ToggleSwitch
            id="engine-enabled-toggle"
            checked={Boolean(draft.engine?.enabled)}
            onChange={(v) => onUpdateDraft({ ...draft, engine: { ...draft.engine, enabled: v } })}
            label="刷课时启用 AI 协同"
          />
        </div>

        <div className="space-y-2">
          <Label>双题库查题优先级</Label>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {PRIORITY_CARDS.map((card) => {
              const active = (draft.engine?.priority || 'local_ocs_ai') === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => onUpdateDraft({ ...draft, engine: { ...draft.engine, priority: card.id } })}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    active
                      ? 'border-brand bg-brand-soft/60 ring-2 ring-brand/15'
                      : 'border-line bg-canvas/40 hover:border-faint/50 hover:bg-canvas'
                  }`}
                >
                  <p className={`text-xs font-semibold ${active ? 'text-brand' : 'text-ink'}`}>{card.title}</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-faint">{card.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1">
            <Label>新答案默认入库文件夹</Label>
            <Select
              value={String(draft.engine?.defaultFolderId ?? 0)}
              onChange={(e) => onUpdateDraft({ ...draft, engine: { ...draft.engine, defaultFolderId: Number(e.target.value) } })}
            >
              {folders.length ? folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>) : <option value="0">默认文件夹</option>}
            </Select>
          </div>
          <div className="space-y-1">
            <Label>AI 助教 / 图谱专用模型</Label>
            <Select
              value={draft.selectedAgentModel || ''}
              onChange={(e) => onUpdateDraft({ ...draft, selectedAgentModel: e.target.value || null })}
            >
              <option value="">默认使用首个基础答题模型</option>
              {allModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.hasKey ? '' : '[缺Key] '}{m.platformName} / {m.displayName}
                </option>
              ))}
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label>超时 (秒)</Label>
              <Input
                type="number"
                min={5}
                max={300}
                value={draft.engine?.modelTimeout ?? 45}
                onChange={(e) => onUpdateDraft({ ...draft, engine: { ...draft.engine, modelTimeout: Number(e.target.value) || 45 } })}
              />
            </div>
            <div className="space-y-1">
              <Label>重试次数</Label>
              <Input
                type="number"
                min={0}
                max={5}
                value={draft.engine?.modelRetryCount ?? 2}
                onChange={(e) => onUpdateDraft({ ...draft, engine: { ...draft.engine, modelRetryCount: Number(e.target.value) || 0 } })}
              />
            </div>
          </div>
        </div>

        <div className="grid gap-3 rounded-xl border border-line bg-canvas/60 p-4 sm:grid-cols-3">
          <ToggleSwitch
            id="engine-autosave"
            checked={draft.engine?.autoSaveToBank !== false}
            onChange={(v) => onUpdateDraft({ ...draft, engine: { ...draft.engine, autoSaveToBank: v } })}
            label="新答案自动入库"
            description="查到的新题自动沉淀到本地"
          />
          <ToggleSwitch
            id="engine-samecheck"
            checked={draft.engine?.enableSameQuestionCheck !== false}
            onChange={(v) => onUpdateDraft({ ...draft, engine: { ...draft.engine, enableSameQuestionCheck: v } })}
            label="AI 智能同题判重"
            description="识别题干微调变体复用答案"
          />
          <ToggleSwitch
            id="engine-vision"
            checked={draft.engine?.enableVisionForImages !== false}
            onChange={(v) => onUpdateDraft({ ...draft, engine: { ...draft.engine, enableVisionForImages: v } })}
            label="图片题视觉直答"
            description="含图题目自动路由视觉模型"
          />
        </div>
      </section>
    );
  }

  return null;
}
