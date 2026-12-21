import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import Button from '../ui/Button';
import { aiApi } from '../../api/aiApi';
import { ConfirmDialog } from './aiShared';
import { Cpu, Globe, Loader2, RotateCcw, Save, Sliders } from 'lucide-react';
import ProvidersPanel from './model-settings/ProvidersPanel';
import IntegrationsPanel from './model-settings/IntegrationsPanel';

const SETTINGS_SECTIONS = [
  { id: 'platforms', label: 'AI 供应商与模型', icon: Cpu },
  { id: 'search', label: '联网搜题增强', icon: Globe },
  { id: 'engine', label: '双题库与协同引擎', icon: Sliders },
];

export default function ModelSettingsTab({
  isActive = true,
  config,
  searchProviders = [],
  intent,
  onConfigSaved,
  onDirtyChange,
  onToast,
}) {
  const [section, setSection] = useState(() => intent?.section || 'platforms');
  const [draft, setDraft] = useState(config);
  const [activePlatformId, setActivePlatformId] = useState(
    intent?.platformId || config?.platforms?.[0]?.id || 'deepseek'
  );
  const [showKey, setShowKey] = useState(false);
  const [platformToDelete, setPlatformToDelete] = useState(null);

  const [saving, setSaving] = useState(false);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [testingModelId, setTestingModelId] = useState(null);
  const [testResults, setTestResults] = useState({});
  const [testingSearch, setTestingSearch] = useState(false);
  const [searchTestResult, setSearchTestResult] = useState(null);
  const [folders, setFolders] = useState([]);
  const [errorMsg, setErrorMsg] = useState('');

  const apiKeyInputRef = useRef(null);
  const handledIntentRef = useRef(null);

  // Sync draft ONLY when upstream config changes (never wipe draft on activePlatformId change!)
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setDraft(config);
      setActivePlatformId((prev) => {
        if (config?.platforms?.length && !config.platforms.some((p) => p.id === prev)) {
          return config.platforms[0].id;
        }
        return prev;
      });
    });
    return () => { cancelled = true; };
  }, [config]);

  // React to navigation intent (e.g., clicking a missing-key model or "刷课协同已启用")
  useEffect(() => {
    if (!intent?._ts || handledIntentRef.current === intent._ts) return undefined;
    let cancelled = false;
    let focusTimer = null;
    queueMicrotask(() => {
      if (cancelled || handledIntentRef.current === intent._ts) return;
      handledIntentRef.current = intent._ts;
      if (intent.section) {
        setSection(intent.section);
      }
      if (intent.platformId) {
        setSection('platforms');
        setActivePlatformId(intent.platformId);
        setShowKey(false);
      }
      if (intent.focusKey) {
        focusTimer = setTimeout(() => apiKeyInputRef.current?.focus(), 80);
      }
    });
    return () => {
      cancelled = true;
      if (focusTimer) clearTimeout(focusTimer);
    };
  }, [intent]);

  useEffect(() => {
    aiApi.listFolders().then((res) => setFolders(res.items || [])).catch(() => {});
  }, []);

  const isDirty = useMemo(() => {
    if (!config || !draft) return false;
    return JSON.stringify(config) !== JSON.stringify(draft);
  }, [config, draft]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  const handleSave = useCallback(async () => {
    if (!draft || saving) return;
    setSaving(true);
    setErrorMsg('');
    try {
      const res = await aiApi.saveConfig({ config: draft });
      onConfigSaved?.(res);
      onToast?.('AI 配置已保存（API Key 已自动接入日志脱敏保护）', 'success');
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setSaving(false);
    }
  }, [draft, saving, onConfigSaved, onToast]);

  // Ctrl+S / Cmd+S shortcut when this tab is active
  useEffect(() => {
    if (!isActive) return undefined;
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty) void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, isDirty, handleSave]);

  const activePlatform = useMemo(
    () => (draft?.platforms || []).find((p) => p.id === activePlatformId) || null,
    [draft, activePlatformId]
  );

  const allModels = useMemo(() => {
    const out = [];
    for (const p of draft?.platforms || []) {
      if (p.enabled === false) continue;
      for (const m of p.models || []) {
        if (m.enabled !== false) {
          out.push({ ...m, platformName: p.displayName, hasKey: Boolean(p.apiKey) });
        }
      }
    }
    return out;
  }, [draft?.platforms]);

  const modelLookup = useMemo(() => {
    const map = new Map();
    for (const p of draft?.platforms || []) {
      for (const m of p.models || []) {
        map.set(m.id, `${p.displayName} / ${m.displayName}`);
      }
    }
    return map;
  }, [draft?.platforms]);

  if (!draft) return null;

  const selectedTextModels = draft.selectedTextModels || [];
  const selectedSummaryModel = draft.selectedSummaryModels?.[0] || '';
  const selectedVisionModel = draft.selectedVisionModel || '';
  const selectedAgentModel = draft.selectedAgentModel || '';

  const toggleRoleText = (modelId) => {
    const exists = selectedTextModels.includes(modelId);
    if (!exists && selectedTextModels.length >= 5) {
      onToast?.('最多同时选择 5 个基础答题模型并发投票', 'info');
      return;
    }
    const next = exists
      ? selectedTextModels.filter((id) => id !== modelId)
      : [...selectedTextModels, modelId];
    setDraft((prev) => ({ ...prev, selectedTextModels: next }));
  };

  const toggleRoleSummary = (modelId) => {
    setDraft((prev) => ({
      ...prev,
      selectedSummaryModels: prev.selectedSummaryModels?.[0] === modelId ? [] : [modelId],
    }));
  };

  const toggleRoleVision = (modelId) => {
    setDraft((prev) => ({
      ...prev,
      selectedVisionModel: prev.selectedVisionModel === modelId ? null : modelId,
    }));
  };

  const toggleRoleAgent = (modelId) => {
    setDraft((prev) => ({
      ...prev,
      selectedAgentModel: prev.selectedAgentModel === modelId ? null : modelId,
    }));
  };

  const updatePlatform = (pid, patch) => {
    setDraft((prev) => ({
      ...prev,
      platforms: prev.platforms.map((p) => (p.id === pid ? { ...p, ...patch } : p)),
    }));
  };

  const handleAddPlatform = () => {
    const id = `custom_${Date.now()}`;
    const created = {
      id,
      name: '自定义平台',
      displayName: '自定义 OpenAI 兼容平台',
      baseUrl: 'https://api.example.com/v1',
      apiProtocol: 'openai_chat',
      apiKey: '',
      enabled: true,
      customHeaders: {},
      isPreset: false,
      models: [],
    };
    setDraft((prev) => ({ ...prev, platforms: [...prev.platforms, created] }));
    setActivePlatformId(id);
  };

  const handleConfirmDeletePlatform = () => {
    if (!platformToDelete) return;
    const pid = platformToDelete.id;
    setDraft((prev) => {
      const next = prev.platforms.filter((p) => p.id !== pid);
      if (activePlatformId === pid) setActivePlatformId(next[0]?.id || '');
      return { ...prev, platforms: next };
    });
    setPlatformToDelete(null);
  };

  const handleAddModel = ({ rawModelId, displayName, hasVision, enableThinking }) => {
    if (!activePlatform || !rawModelId) return false;
    const uniqueId = `${activePlatform.id}/${rawModelId}`;
    if (activePlatform.models.some((m) => m.id === uniqueId)) {
      setErrorMsg('该模型 ID 已存在于当前平台');
      return false;
    }
    const model = {
      id: uniqueId,
      modelId: rawModelId,
      displayName: displayName || rawModelId,
      platformId: activePlatform.id,
      enabled: true,
      hasVision,
      enableThinking,
      thinkingEffort: 'medium',
      temperature: 0.2,
      maxTokens: 4096,
    };
    updatePlatform(activePlatform.id, { models: [...activePlatform.models, model] });
    setErrorMsg('');
    return true;
  };

  const handleUpdateModel = (pid, mid, patch) => {
    setDraft((prev) => ({
      ...prev,
      platforms: prev.platforms.map((p) =>
        p.id === pid
          ? { ...p, models: p.models.map((m) => (m.id === mid ? { ...m, ...patch } : m)) }
          : p
      ),
    }));
  };

  const handleDeleteModel = (pid, mid) => {
    setDraft((prev) => ({
      ...prev,
      platforms: prev.platforms.map((p) =>
        p.id === pid ? { ...p, models: p.models.filter((m) => m.id !== mid) } : p
      ),
      selectedTextModels: (prev.selectedTextModels || []).filter((id) => id !== mid),
      selectedSummaryModels: (prev.selectedSummaryModels || []).filter((id) => id !== mid),
      selectedVisionModel: prev.selectedVisionModel === mid ? null : prev.selectedVisionModel,
      selectedAgentModel: prev.selectedAgentModel === mid ? null : prev.selectedAgentModel,
    }));
  };

  const handleDiscoverOllamaModels = async (platform) => {
    if (!platform || discoveringModels) return;
    setDiscoveringModels(true);
    setErrorMsg('');
    try {
      const res = await aiApi.discoverPlatformModels({
        platformId: platform.id,
        baseUrl: platform.baseUrl,
      });
      const discovered = Array.isArray(res?.models) ? res.models : [];
      if (discovered.length === 0) {
        onToast?.('未在当前 Ollama 服务中检测到已安装模型', 'info');
        return;
      }
      const existingIds = new Set((platform.models || []).map((m) => m.id));
      const existingModelIds = new Set((platform.models || []).map((m) => m.modelId));
      const added = [];
      for (const item of discovered) {
        const rawId = String(item?.modelId || '').trim();
        if (!rawId) continue;
        const uniqueId = `${platform.id}/${rawId}`;
        if (existingIds.has(uniqueId) || existingModelIds.has(rawId)) continue;
        existingIds.add(uniqueId);
        existingModelIds.add(rawId);
        added.push({
          id: uniqueId,
          modelId: rawId,
          displayName: item.displayName || rawId,
          platformId: platform.id,
          enabled: true,
          hasVision: Boolean(item.hasVision),
          enableThinking: Boolean(item.enableThinking),
          thinkingEffort: 'medium',
          temperature: 0.2,
          maxTokens: 4096,
        });
      }
      if (added.length > 0) {
        updatePlatform(platform.id, { models: [...(platform.models || []), ...added] });
        onToast?.(`已读取 ${discovered.length} 个本地模型，新增 ${added.length} 个（记得保存）`, 'success');
      } else {
        onToast?.(`已读取 ${discovered.length} 个本地模型，全部已在列表中`, 'info');
      }
    } catch (err) {
      setErrorMsg(err.message || '读取本地 Ollama 模型失败');
    } finally {
      setDiscoveringModels(false);
    }
  };

  const handleTestModel = async (platform, model) => {
    setTestingModelId(model.id);
    try {
      const res = await aiApi.testModel({ platform, model });
      setTestResults((prev) => ({ ...prev, [model.id]: res }));
    } catch (err) {
      setTestResults((prev) => ({ ...prev, [model.id]: { ok: false, error: err.message } }));
    } finally {
      setTestingModelId(null);
    }
  };

  const handleTestSearch = async () => {
    setTestingSearch(true);
    setSearchTestResult(null);
    try {
      const res = await aiApi.testSearch({ search: draft.search, query: '光合作用的产物是什么' });
      setSearchTestResult(res);
    } catch (err) {
      setSearchTestResult({ status: 'error', error: err.message });
    } finally {
      setTestingSearch(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* 顶部保存条（吸顶） */}
      <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface/95 px-5 py-3.5 shadow-card backdrop-blur-md">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-ink">AI 供应商、联网搜题与协同引擎设置</h2>
            {isDirty && (
              <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning-ink">
                有未保存修改
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-faint">配 Key、测连通、分配「答题 / 复核 / 视觉 / 助教」一站式完成（Ctrl+S 快捷保存）</p>
        </div>

        <div className="flex items-center gap-2">
          {isDirty && (
            <Button size="sm" variant="outline" onClick={() => { setDraft(config); setErrorMsg(''); }}>
              <RotateCcw className="h-3.5 w-3.5" />
              还原修改
            </Button>
          )}
          <Button size="sm" onClick={handleSave} disabled={saving}>
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            {saving ? '保存中...' : '保存全部设置'}
          </Button>
        </div>
      </div>

      {errorMsg && (
        <div role="alert" className="flex items-center justify-between rounded-xl border border-danger/25 bg-danger/5 px-4 py-2.5 text-xs text-danger">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg('')} className="underline">关闭</button>
        </div>
      )}

      {/* 分组子导航 */}
      <div className="inline-flex flex-wrap gap-1 rounded-xl border border-line/80 bg-soft/80 p-1">
        {SETTINGS_SECTIONS.map((s) => {
          const active = section === s.id;
          const Icon = s.icon;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => setSection(s.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                active ? 'bg-brand text-white shadow-xs' : 'text-body hover:bg-surface/70 hover:text-ink'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{s.label}</span>
            </button>
          );
        })}
      </div>

      {section === 'platforms' ? (
        <ProvidersPanel
          platforms={draft.platforms}
          activePlatformId={activePlatformId}
          activePlatform={activePlatform}
          showKey={showKey}
          apiKeyInputRef={apiKeyInputRef}
          selectedTextModels={selectedTextModels}
          selectedSummaryModel={selectedSummaryModel}
          selectedVisionModel={selectedVisionModel}
          selectedAgentModel={selectedAgentModel}
          modelLookup={modelLookup}
          discoveringModels={discoveringModels}
          testingModelId={testingModelId}
          testResults={testResults}
          onSelectPlatform={(pid) => { setActivePlatformId(pid); setShowKey(false); }}
          onToggleShowKey={() => setShowKey((v) => !v)}
          onAddPlatform={handleAddPlatform}
          onUpdatePlatform={updatePlatform}
          onRequestDeletePlatform={setPlatformToDelete}
          onDiscoverOllamaModels={handleDiscoverOllamaModels}
          onTestModel={handleTestModel}
          onUpdateModel={handleUpdateModel}
          onDeleteModel={handleDeleteModel}
          onAddModel={handleAddModel}
          onToggleRoleText={toggleRoleText}
          onToggleRoleSummary={toggleRoleSummary}
          onToggleRoleVision={toggleRoleVision}
          onToggleRoleAgent={toggleRoleAgent}
        />
      ) : (
        <IntegrationsPanel
          section={section}
          draft={draft}
          searchProviders={searchProviders}
          folders={folders}
          allModels={allModels}
          testingSearch={testingSearch}
          searchTestResult={searchTestResult}
          onUpdateDraft={setDraft}
          onTestSearch={handleTestSearch}
        />
      )}

      <ConfirmDialog
        open={Boolean(platformToDelete)}
        title={`删除自定义平台「${platformToDelete?.displayName || ''}」`}
        description="确认移除该平台及其下的模型配置吗？需点击「保存全部设置」后生效。"
        confirmText="移除平台"
        destructive
        onCancel={() => setPlatformToDelete(null)}
        onConfirm={handleConfirmDeletePlatform}
      />
    </div>
  );
}
