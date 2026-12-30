import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import type { AutofillLocalServicePayload } from './AddModelForm';
import { ProviderDetailPanel } from './ProviderDetailPanel';
import { ProviderListSidebar } from './ProviderListSidebar';
import { QuickSetupCard, type QuickSetupApplyPayload } from './QuickSetupCard';
import { RoleOverviewCard, type EnabledModelWithMeta } from './RoleOverviewCard';
import {
  createCustomPlatform,
  createModelEntry,
  hasConfiguredAiKey,
  type AiConfig,
  type AiModel,
  type AiModelTestResult,
  type AiPlatform,
  type CooperationPatch,
  type CreateModelEntryInput,
} from './settingsHelpers';
import type { AiUpdater } from './useSettingsDraft';

export interface ModelsSectionProps {
  aiDraft: AiConfig | null;
  isCompact: boolean;
  onUpdateAi: (updater: AiUpdater) => void;
  onSyncCooperation?: (patch: CooperationPatch) => void;
}

interface DiscoveredOllamaModel {
  modelId?: string;
  displayName?: string;
  hasVision?: boolean;
  enableThinking?: boolean;
}

function isProviderConfigured(p: AiPlatform): boolean {
  if (p.enabled === false) return false;
  if (p.id === 'ollama') {
    const baseUrl = String(p.baseUrl || '').trim();
    const hasEnabledModel = Array.isArray(p.models) && p.models.some((m) => m.enabled !== false);
    const hasCustomUrl = Boolean(baseUrl) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl);
    return hasEnabledModel && (hasCustomUrl || Boolean(String(p.apiKey || '').trim()));
  }
  return Boolean(String(p.apiKey || '').trim());
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * `/settings/models`:
 * - 30s QuickSetupCard when no API key is configured
 * - 4-role routing overview card (basic <=5 / summary / vision / agent)
 * - 9 preset + custom providers list (configured pinned to top)
 * - Desktop: split list + detail; Mobile: drill-down list -> detail subpage with back bar
 */
export function ModelsSection({
  aiDraft,
  isCompact,
  onUpdateAi,
  onSyncCooperation,
}: ModelsSectionProps) {
  const platforms = useMemo<AiPlatform[]>(() => aiDraft?.platforms || [], [aiDraft?.platforms]);
  const [activePlatformId, setActivePlatformId] = useState<string>(() => platforms[0]?.id || 'deepseek');
  const [mobileDetailId, setMobileDetailId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [syncingPresets, setSyncingPresets] = useState(false);
  const [testingModelId, setTestingModelId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, AiModelTestResult>>({});

  const selectedTextModels = aiDraft?.selectedTextModels || [];
  const selectedSummaryModel = aiDraft?.selectedSummaryModels?.[0] || '';
  const selectedVisionModel = aiDraft?.selectedVisionModel || '';
  const selectedAgentModel = aiDraft?.selectedAgentModel || '';

  const showQuickSetup = useMemo(() => !hasConfiguredAiKey(aiDraft), [aiDraft]);

  const sortedPlatforms = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = q
      ? platforms.filter(
        (p) => (p.displayName || '').toLowerCase().includes(q) || (p.id || '').toLowerCase().includes(q),
      )
      : platforms;
    return [...filtered].sort((a, b) => Number(isProviderConfigured(b)) - Number(isProviderConfigured(a)));
  }, [platforms, query]);

  const resolvedDesktopId = platforms.some((p) => p.id === activePlatformId)
    ? activePlatformId
    : platforms[0]?.id || '';
  const currentId = isCompact ? mobileDetailId : resolvedDesktopId;
  const activePlatform = useMemo(
    () => platforms.find((p) => p.id === currentId) || null,
    [platforms, currentId],
  );

  const allEnabledModels = useMemo<EnabledModelWithMeta[]>(() => {
    const out: EnabledModelWithMeta[] = [];
    for (const p of platforms) {
      if (p.enabled === false) continue;
      for (const m of p.models || []) {
        if (m.enabled !== false) {
          out.push({ ...m, platformName: p.displayName || p.id, configured: isProviderConfigured(p) });
        }
      }
    }
    return out;
  }, [platforms]);

  const modelLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of platforms) {
      for (const m of p.models || []) {
        map.set(m.id, `${p.displayName || p.id} / ${m.displayName}`);
      }
    }
    return map;
  }, [platforms]);

  if (!aiDraft) return null;

  const updatePlatform = (pid: string, patch: Partial<AiPlatform>) => {
    onUpdateAi((prev) => ({
      ...prev,
      platforms: (prev.platforms || []).map((p) => (p.id === pid ? { ...p, ...patch } : p)),
    }));
  };

  const handleAddPlatform = () => {
    const created = createCustomPlatform();
    onUpdateAi((prev) => ({ ...prev, platforms: [...(prev.platforms || []), created] }));
    setQuery('');
    setActivePlatformId(created.id);
    if (isCompact) setMobileDetailId(created.id);
  };

  const handleDeletePlatform = (pid: string) => {
    onUpdateAi((prev) => {
      const removedIds = new Set(
        ((prev.platforms || []).find((p) => p.id === pid)?.models || []).map((m) => m.id),
      );
      return {
        ...prev,
        platforms: (prev.platforms || []).filter((p) => p.id !== pid),
        selectedTextModels: (prev.selectedTextModels || []).filter((id) => !removedIds.has(id)),
        selectedSummaryModels: (prev.selectedSummaryModels || []).filter((id) => !removedIds.has(id)),
        selectedVisionModel: prev.selectedVisionModel && removedIds.has(prev.selectedVisionModel)
          ? null
          : prev.selectedVisionModel,
        selectedAgentModel: prev.selectedAgentModel && removedIds.has(prev.selectedAgentModel)
          ? null
          : prev.selectedAgentModel,
      };
    });
    if (isCompact) setMobileDetailId(null);
  };

  const handleUpdateModel = (pid: string, mid: string, patch: Partial<AiModel>) => {
    onUpdateAi((prev) => ({
      ...prev,
      platforms: (prev.platforms || []).map((p) => (
        p.id === pid
          ? { ...p, models: (p.models || []).map((m) => (m.id === mid ? { ...m, ...patch } : m)) }
          : p
      )),
    }));
  };

  const handleDeleteModel = (pid: string, mid: string) => {
    onUpdateAi((prev) => ({
      ...prev,
      platforms: (prev.platforms || []).map((p) => (
        p.id === pid ? { ...p, models: (p.models || []).filter((m) => m.id !== mid) } : p
      )),
      selectedTextModels: (prev.selectedTextModels || []).filter((id) => id !== mid),
      selectedSummaryModels: (prev.selectedSummaryModels || []).filter((id) => id !== mid),
      selectedVisionModel: prev.selectedVisionModel === mid ? null : prev.selectedVisionModel,
      selectedAgentModel: prev.selectedAgentModel === mid ? null : prev.selectedAgentModel,
    }));
  };

  const handleAddModel = (payload: CreateModelEntryInput) => {
    if (!activePlatform) return;
    const model = createModelEntry(activePlatform.id, payload);
    updatePlatform(activePlatform.id, { models: [...(activePlatform.models || []), model] });
  };

  const toggleRoleText = (modelId: string) => {
    const exists = selectedTextModels.includes(modelId);
    if (!exists && selectedTextModels.length >= 5) {
      toast.info('基础并发答题模型最多选择 5 个');
      return;
    }
    const next = exists
      ? selectedTextModels.filter((id) => id !== modelId)
      : [...selectedTextModels, modelId];
    onUpdateAi((prev) => ({ ...prev, selectedTextModels: next }));
  };

  const toggleRoleSummary = (modelId: string) => {
    onUpdateAi((prev) => ({
      ...prev,
      selectedSummaryModels: prev.selectedSummaryModels?.[0] === modelId ? [] : [modelId],
    }));
  };

  const toggleRoleVision = (modelId: string) => {
    onUpdateAi((prev) => ({
      ...prev,
      selectedVisionModel: prev.selectedVisionModel === modelId ? null : modelId,
    }));
  };

  const toggleRoleAgent = (modelId: string) => {
    onUpdateAi((prev) => ({
      ...prev,
      selectedAgentModel: prev.selectedAgentModel === modelId ? null : modelId,
    }));
  };

  const handleApplyQuickSetup = ({
    platformId,
    apiKey,
    baseUrl,
    model,
    roles,
  }: QuickSetupApplyPayload) => {
    onUpdateAi((prev) => ({
      ...prev,
      platforms: (prev.platforms || []).map((p) => {
        if (p.id !== platformId) return p;
        const existingModels = p.models || [];
        const nextModels = model && !existingModels.some((m) => m.id === model.id)
          ? [model, ...existingModels]
          : existingModels;
        return {
          ...p,
          enabled: true,
          apiKey,
          ...(typeof baseUrl === 'string' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(platformId === 'ollama' ? { allowLocal: true } : {}),
          models: nextModels,
        };
      }),
      selectedTextModels: roles.selectedTextModels,
      selectedSummaryModels: roles.selectedSummaryModels,
      selectedVisionModel: roles.selectedVisionModel,
      selectedAgentModel: roles.selectedAgentModel,
    }));
    onSyncCooperation?.({ enabled: true });
    setQuery('');
    setActivePlatformId(platformId);
  };

  const handleAutofillLocalService = ({
    baseUrl,
    requiresApiKey,
    apiKey,
  }: AutofillLocalServicePayload) => {
    if (!activePlatform) return;
    const patch: Partial<AiPlatform> = { allowLocal: true };
    if (typeof baseUrl === 'string' && baseUrl.trim()) {
      patch.baseUrl = baseUrl.trim();
    }
    if (requiresApiKey === false && !String(activePlatform.apiKey || '').trim() && apiKey) {
      patch.apiKey = apiKey;
    }
    updatePlatform(activePlatform.id, patch);
  };

  const handleDiscoverOllamaModels = async (platform: AiPlatform) => {
    if (!platform || discoveringModels) return;
    setDiscoveringModels(true);
    try {
      const res = (await aiApi.discoverPlatformModels({
        platformId: platform.id,
        baseUrl: platform.baseUrl,
      })) as { models?: DiscoveredOllamaModel[] } | null;
      const discovered = Array.isArray(res?.models) ? res.models : [];
      if (!discovered.length) {
        toast.info('未检测到本地已安装的 Ollama 模型');
        return;
      }
      const existingIds = new Set((platform.models || []).map((m) => m.id));
      const added = discovered
        .filter((item): item is DiscoveredOllamaModel & { modelId: string } => (
          Boolean(item?.modelId && !existingIds.has(`${platform.id}/${item.modelId}`))
        ))
        .map((item) => createModelEntry(platform.id, {
          rawModelId: item.modelId,
          displayName: item.displayName || item.modelId,
          hasVision: item.hasVision,
          enableThinking: item.enableThinking,
        }));
      if (added.length > 0) {
        updatePlatform(platform.id, { models: [...(platform.models || []), ...added] });
        toast.success(`发现 ${discovered.length} 个本地模型，已新增 ${added.length} 个`);
      } else {
        toast.info(`已扫描 ${discovered.length} 个本地模型，均已在列表中`);
      }
    } catch (err) {
      toast.error(getErrorMessage(err, '读取本地 Ollama 模型失败'));
    } finally {
      setDiscoveringModels(false);
    }
  };

  const handleSyncPresetModels = async (platform: AiPlatform) => {
    if (!platform || syncingPresets) return;
    setSyncingPresets(true);
    try {
      const res = (await aiApi.getPresetPlatforms()) as { platforms?: AiPlatform[] } | null;
      const preset = (res?.platforms || []).find((p) => p.id === platform.id);
      const existingIds = new Set((platform.models || []).map((m) => m.id));
      const missing = (preset?.models || []).filter((m) => !existingIds.has(m.id));
      if (!missing.length) {
        toast.info('当前供应商已是最新预设模型列表');
        return;
      }
      updatePlatform(platform.id, { models: [...(platform.models || []), ...missing] });
      toast.success(`已补充 ${missing.length} 个最新预设模型`);
    } catch (err) {
      toast.error(getErrorMessage(err, '同步预设模型失败'));
    } finally {
      setSyncingPresets(false);
    }
  };

  const handleTestModel = async (platform: AiPlatform, model: AiModel) => {
    setTestingModelId(model.id);
    try {
      const res = (await aiApi.testModel({ platform, model })) as AiModelTestResult;
      setTestResults((prev) => ({ ...prev, [model.id]: res }));
    } catch (err) {
      setTestResults((prev) => ({
        ...prev,
        [model.id]: { ok: false, error: getErrorMessage(err, '测试失败') },
      }));
    } finally {
      setTestingModelId(null);
    }
  };

  const detailProps = {
    platform: activePlatform,
    selectedTextModels,
    selectedSummaryModel,
    selectedVisionModel,
    selectedAgentModel,
    discoveringModels,
    syncingPresets,
    testingModelId,
    testResults,
    onUpdatePlatform: updatePlatform,
    onDeletePlatform: handleDeletePlatform,
    onDiscoverOllamaModels: handleDiscoverOllamaModels,
    onSyncPresetModels: handleSyncPresetModels,
    onTestModel: handleTestModel,
    onUpdateModel: handleUpdateModel,
    onDeleteModel: handleDeleteModel,
    onAddModel: handleAddModel,
    onAutofillLocalService: handleAutofillLocalService,
    onToggleRoleText: toggleRoleText,
    onToggleRoleSummary: toggleRoleSummary,
    onToggleRoleVision: toggleRoleVision,
    onToggleRoleAgent: toggleRoleAgent,
  };

  if (isCompact && activePlatform) {
    return (
      <ProviderDetailPanel
        key={activePlatform.id}
        {...detailProps}
        onBack={() => setMobileDetailId(null)}
      />
    );
  }

  return (
    <div className="space-y-4">
      {showQuickSetup && (
        <QuickSetupCard platforms={platforms} onApplyQuickSetup={handleApplyQuickSetup} />
      )}

      <RoleOverviewCard
        selectedTextModels={selectedTextModels}
        selectedSummaryModel={selectedSummaryModel}
        selectedVisionModel={selectedVisionModel}
        selectedAgentModel={selectedAgentModel}
        allEnabledModels={allEnabledModels}
        modelLookup={modelLookup}
        onUpdateAi={onUpdateAi}
        onToggleRoleText={toggleRoleText}
      />

      <div className={isCompact ? 'space-y-3' : 'grid items-start gap-4 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]'}>
        <ProviderListSidebar
          totalCount={platforms.length}
          platforms={sortedPlatforms}
          activePlatformId={activePlatform?.id || ''}
          isCompact={isCompact}
          query={query}
          isProviderConfigured={isProviderConfigured}
          onQueryChange={setQuery}
          onSelectPlatform={(pid) => {
            setActivePlatformId(pid);
            if (isCompact) {
              setMobileDetailId(pid);
              const mainEl = document.getElementById('app-main-content');
              if (mainEl) mainEl.scrollTo({ top: 0 });
              else window.scrollTo({ top: 0 });
            }
          }}
          onAddPlatform={handleAddPlatform}
        />

        {!isCompact && activePlatform && (
          <div className="min-w-0">
            <ProviderDetailPanel key={activePlatform.id} {...detailProps} />
          </div>
        )}
      </div>
    </div>
  );
}

export default ModelsSection;
