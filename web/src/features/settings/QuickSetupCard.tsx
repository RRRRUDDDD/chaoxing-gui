import { useMemo, useState } from 'react';
import {
  CheckCircle2, Eye, EyeOff, PlugZap, Radar, Server, XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import {
  Badge, Button, Card, FilterChip, Input, Label,
} from '../../components/ui';
import { isAndroidShell } from '../../lib/androidBridge';
import { useCapabilities } from '../../lib/capabilities';
import { SettingCardHeader } from './components';
import {
  QUICK_SETUP_IDS,
  createModelEntry,
  pickDefaultRolesForPlatform,
  type AiModel,
  type AiModelTestResult,
  type AiPlatform,
  type DefaultRoleSelection,
  type LocalModelScanItem,
  type LocalModelScanService,
} from './settingsHelpers';

export interface QuickSetupApplyPayload {
  platformId: string;
  apiKey: string;
  baseUrl?: string;
  model?: AiModel;
  roles: DefaultRoleSelection;
  latencyMs?: number;
}

export interface QuickSetupCardProps {
  platforms: AiPlatform[];
  onApplyQuickSetup: (payload: QuickSetupApplyPayload) => void;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * 30-second Quick Setup Card shown at the top of `/settings/models`
 * when no enabled AI provider has a configured API key yet.
 * Emits a toast on success because setting `apiKey` immediately unmounts this card.
 */
export function QuickSetupCard({ platforms, onApplyQuickSetup }: QuickSetupCardProps) {
  const presets = useMemo(
    () => QUICK_SETUP_IDS
      .map((id) => platforms.find((p) => p.id === id))
      .filter((p): p is AiPlatform => Boolean(p)),
    [platforms],
  );

  const [selectedId, setSelectedId] = useState(() => presets[0]?.id || platforms[0]?.id || 'deepseek');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const { is_android: isAndroid } = useCapabilities();
  const isMobileEnv = isAndroid || isAndroidShell() || (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches));

  // Local / LAN LLM discovery state
  const [scanHost, setScanHost] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [scanError, setScanError] = useState('');
  const [discoveredServices, setDiscoveredServices] = useState<LocalModelScanService[]>([]);
  const [localBaseUrl, setLocalBaseUrl] = useState('');
  const [localModelId, setLocalModelId] = useState('');
  const [localApiKey, setLocalApiKey] = useState('');
  const [selectedLocalModel, setSelectedLocalModel] = useState<AiModel | null>(null);
  const [autofillNotice, setAutofillNotice] = useState('');

  const activePreset = useMemo(
    () => presets.find((p) => p.id === selectedId) || presets[0] || null,
    [presets, selectedId],
  );

  if (!activePreset) return null;

  const isOllama = activePreset.id === 'ollama';
  const primaryModel = (activePreset.models || []).find((m) => m.enabled !== false) || activePreset.models?.[0];
  const effectiveLocalBaseUrl = localBaseUrl || activePreset.baseUrl || 'http://127.0.0.1:11434/v1';
  const effectiveLocalModelId = localModelId || primaryModel?.modelId || '';

  const handleScanLocalModels = async () => {
    if (scanning) return;
    setScanning(true);
    setScanError('');
    try {
      const host = scanHost.trim();
      const res = (await aiApi.scanLocalModels(host ? { host } : {})) as {
        services?: LocalModelScanService[];
      } | null;
      const services = Array.isArray(res?.services) ? res.services : [];
      setDiscoveredServices(services);
      setScanDone(true);
    } catch (err) {
      setDiscoveredServices([]);
      setScanDone(false);
      setScanError(getErrorMessage(err, '扫描本地模型服务失败'));
    } finally {
      setScanning(false);
    }
  };

  const handleAutofillLocalModel = (service: LocalModelScanService, model: LocalModelScanItem) => {
    const localPreset = presets.find((p) => p.id === 'ollama') || activePreset;
    if (localPreset) {
      setSelectedId(localPreset.id);
    }
    const targetPlatformId = localPreset?.id || 'ollama';
    const placeholderKey = service.requires_api_key === false
      ? (service.default_api_key || 'local')
      : '';
    const modelEntry = createModelEntry(targetPlatformId, {
      rawModelId: model.id,
      displayName: model.display_name || model.id,
      hasVision: Boolean(model.has_vision),
      enableThinking: Boolean(model.enable_thinking),
    });

    setLocalBaseUrl(service.base_url || 'http://127.0.0.1:11434/v1');
    setLocalModelId(model.id);
    setLocalApiKey(placeholderKey);
    setSelectedLocalModel(modelEntry);
    setErrorMessage('');
    setAutofillNotice(
      `已填入 ${service.name} (${service.base_url}) · ${model.id}${service.requires_api_key === false ? '（无需 API Key）' : ''}`,
    );
  };

  const handleQuickTestAndEnable = async () => {
    const trimmedKey = isOllama
      ? (localApiKey || activePreset.apiKey || 'ollama')
      : apiKey.trim();
    if (!isOllama && !trimmedKey) {
      setErrorMessage('请先输入 API Key');
      return;
    }

    const customLocalEntry = isOllama && effectiveLocalModelId.trim()
      ? (
        selectedLocalModel && selectedLocalModel.modelId === effectiveLocalModelId.trim()
          ? selectedLocalModel
          : createModelEntry(activePreset.id, {
            rawModelId: effectiveLocalModelId.trim(),
            displayName: effectiveLocalModelId.trim(),
          })
      )
      : null;

    const targetModel = isOllama ? (customLocalEntry || primaryModel) : primaryModel;
    if (!targetModel) {
      setErrorMessage('该供应商暂无可用预设模型，请先扫描本地模型或在下方添加模型');
      return;
    }

    setTesting(true);
    setErrorMessage('');
    const existingModels = activePreset.models || [];
    const mergedModels = existingModels.some((m) => m.id === targetModel.id)
      ? existingModels
      : [targetModel, ...existingModels];
    const effectiveBaseUrl = isOllama ? effectiveLocalBaseUrl.trim() : activePreset.baseUrl;
    const candidatePlatform: AiPlatform = {
      ...activePreset,
      enabled: true,
      baseUrl: effectiveBaseUrl,
      apiKey: trimmedKey,
      ...(isOllama ? { allowLocal: true } : {}),
      models: mergedModels,
    };

    try {
      const res = (await aiApi.testModel({
        platform: candidatePlatform,
        model: targetModel,
      })) as AiModelTestResult | null;
      if (!res?.ok) {
        setErrorMessage(res?.error || '连通性测试失败，请检查 Key 或网络');
        return;
      }
      const roles = pickDefaultRolesForPlatform(candidatePlatform);
      onApplyQuickSetup({
        platformId: candidatePlatform.id,
        apiKey: trimmedKey,
        baseUrl: effectiveBaseUrl,
        model: targetModel,
        roles,
        latencyMs: res.latencyMs,
      });
      toast.success(
        `连通成功 (${res.latencyMs ?? 0}ms)，已自动启用默认 4 角色，请点击底部「保存全部设置」生效`,
      );
    } catch (err) {
      setErrorMessage(getErrorMessage(err, '测试连接失败'));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card
      variant="tonal"
      className="space-y-4 rounded-[16px] p-4 sm:p-5"
      data-testid="quick-setup-card"
    >
      <SettingCardHeader
        icon={PlugZap}
        tone="primary"
        title="30 秒快速配置 AI 模型"
        description="选择常用平台并填入 API Key，或一键扫描本机/局域网本地模型并自动分配 4 角色"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label="热门 AI 供应商">
          {presets.map((p) => (
            <FilterChip
              key={p.id}
              selected={activePreset.id === p.id}
              onClick={() => {
                setSelectedId(p.id);
                setErrorMessage('');
              }}
            >
              {p.id === 'ollama' && isMobileEnv ? 'Ollama 局域网' : p.displayName}
            </FilterChip>
          ))}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <Input
            aria-label="扫描主机地址"
            value={scanHost}
            onChange={(e) => {
              setScanHost(e.target.value);
              if (scanError) setScanError('');
            }}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={isMobileEnv ? '填写电脑局域网 IP（如 192.168.1.8）' : '默认 127.0.0.1（可选局域网 IP）'}
            className="h-9 w-full font-mono text-base sm:w-52 [@media(pointer:fine)]:h-8 [@media(pointer:fine)]:text-xs"
          />
          <Button
            type="button"
            size="sm"
            variant="tonal"
            loading={scanning}
            onClick={() => void handleScanLocalModels()}
          >
            <Radar className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isMobileEnv ? '扫描局域网模型' : '扫描本地模型'}</span>
          </Button>
        </div>
      </div>

      {scanError && (
        <p
          role="alert"
          data-testid="quick-setup-scan-error"
          className="flex items-center gap-1.5 rounded-[12px] bg-error-container px-3 py-2 text-xs font-medium text-on-error-container"
        >
          <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{scanError}</span>
        </p>
      )}

      {scanDone && discoveredServices.length === 0 && (
        <div
          data-testid="quick-setup-local-empty"
          className="rounded-[12px] border border-outline-variant/60 bg-app-canvas/80 px-3.5 py-2.5 text-xs text-on-surface-variant"
        >
          未发现正在运行的本地模型服务（已检测 11434 / 1234 / 8000 / 8080 / 5001 端口）。请确认 Ollama、LM Studio 或 llama.cpp 已启动，或输入局域网主机地址重试。
        </div>
      )}

      {discoveredServices.length > 0 && (
        <div
          data-testid="quick-setup-local-results"
          className="space-y-2.5 rounded-[14px] border border-outline-variant/60 bg-app-canvas/80 p-3.5"
        >
          <p className="text-xs font-semibold text-on-surface">
            已发现 {discoveredServices.length} 个本地模型服务（点击模型一键填入）
          </p>
          <div className="space-y-2.5">
            {discoveredServices.map((svc) => (
              <div
                key={`${svc.host}:${svc.port}`}
                className="space-y-2 rounded-[10px] border border-outline-variant/50 bg-surface-container/60 p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Server className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                    <span className="font-semibold text-on-surface">{svc.name}</span>
                    <span className="font-mono text-[11px] text-on-surface-variant">{svc.base_url}</span>
                  </div>
                  {svc.requires_api_key === false && (
                    <Badge variant="neutral" size="sm">无需 API Key</Badge>
                  )}
                </div>

                {Array.isArray(svc.models) && svc.models.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {svc.models.map((model) => (
                      <Button
                        key={`${svc.port}-${model.id}`}
                        type="button"
                        size="sm"
                        variant="outlined"
                        className="h-7 px-2.5 font-mono text-[11px]"
                        onClick={() => handleAutofillLocalModel(svc, model)}
                      >
                        <span>{model.display_name || model.id}</span>
                      </Button>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-on-surface-variant">
                    该服务已在线，但未检测到可用的对话模型
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {autofillNotice && (
        <p
          data-testid="quick-setup-autofill-notice"
          className="flex items-center gap-1.5 rounded-[12px] bg-secondary-container/70 px-3 py-2 text-xs font-medium text-on-secondary-container"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{autofillNotice}</span>
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
        {isOllama ? (
          <>
            <div className="space-y-1.5 sm:col-span-4">
              <Label htmlFor="quick-setup-ollama-url">{isMobileEnv ? 'Ollama 局域网 Base URL' : '本地服务 Base URL'}</Label>
              <Input
                id="quick-setup-ollama-url"
                value={effectiveLocalBaseUrl}
                onChange={(e) => {
                  setLocalBaseUrl(e.target.value);
                  if (errorMessage) setErrorMessage('');
                }}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={isMobileEnv ? 'http://192.168.x.x:11434/v1' : 'http://127.0.0.1:11434/v1'}
                className="font-mono text-base [@media(pointer:fine)]:text-xs"
              />
            </div>
            <div className="space-y-1.5 sm:col-span-3">
              <Label htmlFor="quick-setup-local-model">对话模型 ID</Label>
              <Input
                id="quick-setup-local-model"
                value={effectiveLocalModelId}
                onChange={(e) => {
                  setLocalModelId(e.target.value);
                  setSelectedLocalModel(null);
                  if (errorMessage) setErrorMessage('');
                }}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="例如 qwen3:8b"
                className="font-mono text-base [@media(pointer:fine)]:text-xs"
              />
            </div>
          </>
        ) : (
          <div className="space-y-1.5 sm:col-span-7">
            <Label htmlFor="quick-setup-key">{activePreset.displayName} API Key</Label>
            <div className="relative">
              <Input
                id="quick-setup-key"
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  if (errorMessage) setErrorMessage('');
                }}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="输入 API Key（如 sk-...）"
                className="pr-10 font-mono text-base [@media(pointer:fine)]:text-xs"
              />
              <button
                type="button"
                aria-label={showKey ? '隐藏快速配置 Key' : '显示快速配置 Key'}
                onClick={() => setShowKey((v) => !v)}
                className="md-state-layer absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant"
              >
                {showKey ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
              </button>
            </div>
          </div>
        )}

        <div className="sm:col-span-5">
          <Button
            type="button"
            variant="filled"
            className="w-full"
            loading={testing}
            onClick={() => void handleQuickTestAndEnable()}
          >
            <PlugZap className="h-4 w-4" aria-hidden="true" />
            <span>一键测试并启用默认 4 角色</span>
          </Button>
        </div>
      </div>

      {errorMessage && (
        <p
          role="alert"
          className="flex items-center gap-1.5 rounded-[12px] bg-error-container px-3 py-2 text-xs font-medium text-on-error-container"
        >
          <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </p>
      )}
    </Card>
  );
}

export default QuickSetupCard;
