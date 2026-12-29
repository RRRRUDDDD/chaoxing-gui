import { useCallback, useEffect, useMemo, useState } from 'react';
import { useBlocker } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import api from '../../api/axios';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { useKeyboardShortcut } from '../../hooks';
import { restoreSettings, updateTikuSettings } from '../../lib/courseSelection';
import { useUiStore } from '../../stores';
import { canonicalJson, countChangedFields } from './settingsHelpers';

function pickModelsSlice(ai) {
  return {
    platforms: ai?.platforms ?? [],
    selectedTextModels: ai?.selectedTextModels ?? [],
    selectedSummaryModels: ai?.selectedSummaryModels ?? [],
    selectedVisionModel: ai?.selectedVisionModel ?? null,
    selectedAgentModel: ai?.selectedAgentModel ?? null,
  };
}

function pickAiEngineSlice(ai) {
  return {
    engine: ai?.engine ?? null,
    search: ai?.search ?? null,
  };
}

function pickChaoxingEngineSlice(cx) {
  return {
    tiku_config: cx?.tiku_config ?? null,
    parallel_media: Boolean(cx?.parallel_media),
  };
}

function normalizeParallelMedia(value) {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase();
    return low === 'true' || low === '1' || low === 'yes';
  }
  return false;
}

function pickPreferencesSlice(cx) {
  return {
    notification_config: cx?.notification_config ?? null,
    shutdown_on_complete: Boolean(cx?.shutdown_on_complete),
  };
}

export function shouldBlockSettingsLeave({ isDirty, currentPathname, nextPathname }) {
  if (!isDirty) return false;
  if (!nextPathname || nextPathname === currentPathname) return false;
  return !String(nextPathname).startsWith('/settings');
}

export function useDataRouterSettingsBlocker(isDirty) {
  return useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }) => shouldBlockSettingsLeave({
        isDirty,
        currentPathname: currentLocation?.pathname,
        nextPathname: nextLocation?.pathname,
      }),
      [isDirty],
    ),
  );
}

function extractErrorMessage(reason, fallback) {
  if (!reason) return fallback;
  const respMsg = reason?.response?.data?.msg;
  if (typeof respMsg === 'string' && respMsg.trim()) return respMsg.trim();
  if (typeof reason?.message === 'string' && reason.message.trim()) return reason.message.trim();
  if (typeof reason === 'string' && reason.trim()) return reason.trim();
  return fallback;
}

/**
 * Unified Settings Draft Manager:
 * Tracks Chaoxing (`/api/config`) and AI (`/api/ai/rpc`) local overrides against
 * TanStack Query baselines, syncs dirty counts to `useUiStore`, and submits via
 * `Promise.allSettled` with partial-failure isolation and targeted retry.
 */
export function useSettingsDraft() {
  const queryClient = useQueryClient();
  const setSettingsDirty = useUiStore((s) => s.setSettingsDirty);
  const resetSettingsDirty = useUiStore((s) => s.resetSettingsDirty);

  const chaoxingQuery = useQuery({
    queryKey: queryKeys.chaoxingConfig,
    queryFn: async () => {
      const response = await api.get('/config');
      if (!response?.data?.status) {
        throw new Error(response?.data?.msg || '读取学习通配置失败');
      }
      const payload = response.data.data || {};
      const restored = restoreSettings(payload.settings, payload.aiEngine);
      const rawParallelMedia = payload.settings?.parallel_media ?? payload.settings?.common?.parallel_media;
      return {
        settings: {
          ...restored,
          parallel_media: normalizeParallelMedia(rawParallelMedia),
        },
        aiEngine: payload.aiEngine || null,
      };
    },
  });

  const aiQuery = useQuery({
    queryKey: queryKeys.aiConfig,
    queryFn: () => aiApi.getConfig(),
  });

  const foldersQuery = useQuery({
    queryKey: queryKeys.aiFolders,
    queryFn: async () => {
      const res = await aiApi.listFolders();
      return Array.isArray(res?.items) ? res.items : [];
    },
  });

  const [chaoxingOverride, setChaoxingOverride] = useState(null);
  const [aiOverride, setAiOverride] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveErrors, setSaveErrors] = useState({ chaoxing: null, ai: null });
  const [invalidFields, setInvalidFields] = useState({});

  const chaoxingBase = chaoxingQuery.data?.settings ?? null;
  const aiBase = aiQuery.data?.config ?? null;
  const chaoxingDraft = chaoxingOverride ?? chaoxingBase;
  const aiDraft = aiOverride ?? aiBase;

  const chaoxingChangedCount = useMemo(
    () => (chaoxingOverride ? countChangedFields(chaoxingBase, chaoxingOverride) : 0),
    [chaoxingBase, chaoxingOverride],
  );
  const aiChangedCount = useMemo(
    () => (aiOverride ? countChangedFields(aiBase, aiOverride) : 0),
    [aiBase, aiOverride],
  );

  const chaoxingDirty = chaoxingChangedCount > 0;
  const aiDirty = aiChangedCount > 0;
  const totalDirtyCount = chaoxingChangedCount + aiChangedCount;
  const isDirty = chaoxingDirty || aiDirty;
  const hasInvalidFields = Object.keys(invalidFields).length > 0;
  const hasSaveErrors = Boolean(saveErrors.chaoxing || saveErrors.ai);

  const tabDirty = useMemo(() => {
    const models = Boolean(
      aiOverride && aiBase
      && canonicalJson(pickModelsSlice(aiBase)) !== canonicalJson(pickModelsSlice(aiOverride)),
    );
    const engineChaoxing = Boolean(
      chaoxingOverride && chaoxingBase
      && canonicalJson(pickChaoxingEngineSlice(chaoxingBase)) !== canonicalJson(pickChaoxingEngineSlice(chaoxingOverride)),
    );
    const engineAi = Boolean(
      aiOverride && aiBase
      && canonicalJson(pickAiEngineSlice(aiBase)) !== canonicalJson(pickAiEngineSlice(aiOverride)),
    );
    const preferences = Boolean(
      chaoxingOverride && chaoxingBase
      && canonicalJson(pickPreferencesSlice(chaoxingBase)) !== canonicalJson(pickPreferencesSlice(chaoxingOverride)),
    );
    return {
      models,
      engine: engineChaoxing || engineAi,
      preferences,
      desktop: false,
    };
  }, [chaoxingBase, chaoxingOverride, aiBase, aiOverride]);

  useEffect(() => {
    setSettingsDirty('chaoxing', chaoxingChangedCount);
    setSettingsDirty('ai', aiChangedCount);
  }, [chaoxingChangedCount, aiChangedCount, setSettingsDirty]);

  useEffect(() => () => {
    resetSettingsDirty();
  }, [resetSettingsDirty]);

  useEffect(() => {
    if (!isDirty) return undefined;
    const onBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const setFieldValidity = useCallback((field, valid) => {
    setInvalidFields((prev) => {
      if (Boolean(prev[field]) === !valid) return prev;
      const next = { ...prev };
      if (valid) delete next[field];
      else next[field] = true;
      return next;
    });
  }, []);

  const updateChaoxing = useCallback((updater) => {
    setChaoxingOverride((prev) => {
      const current = prev ?? chaoxingBase;
      if (!current) return prev;
      return typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    });
    setSaveErrors((prev) => (prev.chaoxing ? { ...prev, chaoxing: null } : prev));
  }, [chaoxingBase]);

  const updateTiku = useCallback((field, value) => {
    setChaoxingOverride((prev) => {
      const current = prev ?? chaoxingBase;
      return current ? updateTikuSettings(current, field, value) : prev;
    });
    setSaveErrors((prev) => (prev.chaoxing ? { ...prev, chaoxing: null } : prev));
  }, [chaoxingBase]);

  const updateAi = useCallback((updater) => {
    setAiOverride((prev) => {
      const current = prev ?? aiBase;
      if (!current) return prev;
      return typeof updater === 'function' ? updater(current) : { ...current, ...updater };
    });
    setSaveErrors((prev) => (prev.ai ? { ...prev, ai: null } : prev));
  }, [aiBase]);

  /**
   * Sync already-persisted AI engine fields (e.g. Local OCS server toggle/token)
   * directly into the Query baseline without marking the draft dirty.
   */
  const syncPersistedAiEngine = useCallback((enginePatch) => {
    if (!enginePatch || typeof enginePatch !== 'object') return;
    queryClient.setQueryData(queryKeys.aiConfig, (old) => {
      if (!old?.config) return old;
      return {
        ...old,
        config: {
          ...old.config,
          engine: {
            ...(old.config.engine || {}),
            ...enginePatch,
          },
        },
      };
    });
    setAiOverride((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        engine: {
          ...(prev.engine || {}),
          ...enginePatch,
        },
      };
    });
  }, [queryClient]);

  const syncCooperation = useCallback((patch) => {
    if (patch.parallelMedia !== undefined) {
      updateChaoxing({ parallel_media: Boolean(patch.parallelMedia) });
    }
    if (patch.enabled !== undefined) updateTiku('ai_enabled', Boolean(patch.enabled));
    if (patch.priority !== undefined) updateTiku('ai_priority', patch.priority);
    if (patch.batchSize !== undefined) updateTiku('batch_size', patch.batchSize);
    if (
      patch.enabled !== undefined
      || patch.priority !== undefined
      || patch.batchSize !== undefined
    ) {
      updateAi((prev) => ({
        ...prev,
        engine: {
          ...(prev.engine || {}),
          ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
          ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
          ...(patch.batchSize !== undefined ? { batchSize: patch.batchSize } : {}),
        },
      }));
    }
  }, [updateChaoxing, updateTiku, updateAi]);

  const resetAll = useCallback(() => {
    setChaoxingOverride(null);
    setAiOverride(null);
    setSaveErrors({ chaoxing: null, ai: null });
    setInvalidFields({});
  }, []);

  const saveDomains = useCallback(async (targets = null) => {
    if (saving || hasInvalidFields) return { ok: false };
    const shouldSaveChaoxing = targets
      ? Boolean(targets.chaoxing && chaoxingDraft)
      : Boolean(chaoxingDirty && chaoxingDraft);
    const shouldSaveAi = targets
      ? Boolean(targets.ai && aiDraft)
      : Boolean(aiDirty && aiDraft);

    if (!shouldSaveChaoxing && !shouldSaveAi) return { ok: true };

    setSaving(true);
    const chaoxingToSave = chaoxingDraft;
    const aiToSave = aiDraft;

    const tasks = [];
    if (shouldSaveChaoxing) {
      tasks.push({
        domain: 'chaoxing',
        promise: api.post('/config', { settings: chaoxingToSave }).then((res) => {
          if (!res?.data?.status) {
            throw new Error(res?.data?.msg || '保存学习通设置失败');
          }
          return chaoxingToSave;
        }),
      });
    }
    if (shouldSaveAi) {
      tasks.push({
        domain: 'ai',
        promise: aiApi.saveConfig({ config: aiToSave }),
      });
    }

    const settled = await Promise.allSettled(tasks.map((t) => t.promise));
    const nextErrors = {
      chaoxing: shouldSaveChaoxing ? null : saveErrors.chaoxing,
      ai: shouldSaveAi ? null : saveErrors.ai,
    };
    const succeeded = [];
    const failed = [];

    settled.forEach((result, idx) => {
      const { domain } = tasks[idx];
      if (result.status === 'fulfilled') {
        succeeded.push(domain);
        if (domain === 'chaoxing') {
          queryClient.setQueryData(queryKeys.chaoxingConfig, (old) => ({
            ...(old || {}),
            settings: chaoxingToSave,
          }));
          setChaoxingOverride(null);
        } else if (domain === 'ai') {
          const savedAiConfig = result.value?.config || aiToSave;
          queryClient.setQueryData(queryKeys.aiConfig, (old) => ({
            ...(old || {}),
            config: savedAiConfig,
          }));
          setAiOverride(null);
        }
      } else {
        failed.push(domain);
        const fallback = domain === 'chaoxing' ? '学习通设置保存失败' : 'AI 配置保存失败';
        nextErrors[domain] = extractErrorMessage(result.reason, fallback);
      }
    });

    setSaveErrors(nextErrors);
    setSaving(false);

    if (succeeded.includes('chaoxing')) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.chaoxingConfig });
    }
    if (succeeded.includes('ai')) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiConfig });
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiServerStatus });
    }

    if (failed.length === 0) {
      toast.success('全部设置已保存');
      return { ok: true, succeeded, failed };
    }
    if (succeeded.length > 0) {
      const okLabel = succeeded.includes('chaoxing') ? '学习通设置' : 'AI 配置';
      const failLabel = failed.includes('chaoxing') ? '学习通设置' : 'AI 配置';
      toast.error(`${okLabel}已保存，但${failLabel}保存失败，请点击重试`);
    } else {
      toast.error('保存设置失败，请检查错误信息后重试');
    }
    return { ok: false, succeeded, failed };
  }, [
    saving, hasInvalidFields, chaoxingDraft, aiDraft,
    chaoxingDirty, aiDirty, saveErrors.chaoxing, saveErrors.ai, queryClient,
  ]);

  const retryFailed = useCallback(() => saveDomains({
    chaoxing: Boolean(saveErrors.chaoxing || chaoxingDirty),
    ai: Boolean(saveErrors.ai || aiDirty),
  }), [saveErrors.chaoxing, saveErrors.ai, chaoxingDirty, aiDirty, saveDomains]);

  useKeyboardShortcut(
    'mod+s',
    () => {
      if (isDirty && !saving && !hasInvalidFields) void saveDomains();
    },
    { enabled: isDirty && !saving && !hasInvalidFields, allowInInput: true },
  );

  return {
    chaoxingDraft,
    aiDraft,
    searchProviders: aiQuery.data?.searchProviders || [],
    folders: foldersQuery.data || [],
    loading: (chaoxingQuery.isLoading && !chaoxingDraft) || (aiQuery.isLoading && !aiDraft),
    loadError: chaoxingQuery.error || aiQuery.error || null,
    refetchAll: () => {
      void chaoxingQuery.refetch();
      void aiQuery.refetch();
    },
    chaoxingDirty,
    aiDirty,
    tabDirty,
    chaoxingChangedCount,
    aiChangedCount,
    totalDirtyCount,
    isDirty,
    saving,
    saveErrors,
    hasSaveErrors,
    hasInvalidFields,
    updateChaoxing,
    updateTiku,
    updateAi,
    syncPersistedAiEngine,
    syncCooperation,
    setFieldValidity,
    saveAll: () => saveDomains(),
    retryFailed,
    resetAll,
  };
}

export default useSettingsDraft;
