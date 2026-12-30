import { useState, type FormEvent } from 'react';
import {
  CheckCircle2, Plus, Radar, Server,
} from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import {
  Badge, Button, Input, Label, Switch,
} from '../../components/ui';
import type {
  AiPlatform,
  CreateModelEntryInput,
  LocalModelScanItem,
  LocalModelScanService,
} from './settingsHelpers';

export interface AutofillLocalServicePayload {
  baseUrl: string;
  requiresApiKey: boolean;
  apiKey: string;
  model: LocalModelScanItem;
  service: LocalModelScanService;
}

export interface AddModelFormProps {
  platform: AiPlatform;
  onAddModel: (payload: CreateModelEntryInput) => void;
  onAutofillLocalService?: (payload: AutofillLocalServicePayload) => void;
}

interface AutofilledServiceHint {
  name: string;
  baseUrl: string;
  requiresApiKey: boolean;
  placeholderKey: string;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * Inline form to append a custom model under a provider,
 * with local / LAN LLM discovery and one-click autofill.
 */
export function AddModelForm({
  platform,
  onAddModel,
  onAutofillLocalService,
}: AddModelFormProps) {
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelVision, setNewModelVision] = useState(false);
  const [newModelThinking, setNewModelThinking] = useState(false);
  const [addError, setAddError] = useState('');

  const [scanHost, setScanHost] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [scanError, setScanError] = useState('');
  const [discoveredServices, setDiscoveredServices] = useState<LocalModelScanService[]>([]);
  const [autofilledService, setAutofilledService] = useState<AutofilledServiceHint | null>(null);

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

  const handleAutofillModel = (service: LocalModelScanService, model: LocalModelScanItem) => {
    const placeholderKey = service.requires_api_key === false
      ? (service.default_api_key || 'local')
      : '';
    setNewModelId(model.id || '');
    setNewModelName(model.display_name || model.id || '');
    setNewModelVision(Boolean(model.has_vision));
    setNewModelThinking(Boolean(model.enable_thinking));
    setAddError('');
    setAutofilledService({
      name: service.name,
      baseUrl: service.base_url,
      requiresApiKey: service.requires_api_key !== false,
      placeholderKey,
    });
    onAutofillLocalService?.({
      baseUrl: service.base_url,
      requiresApiKey: service.requires_api_key !== false,
      apiKey: placeholderKey,
      model,
      service,
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const rawId = newModelId.trim();
    if (!rawId) return;
    const uniqueId = `${platform.id}/${rawId}`;
    if ((platform.models || []).some((m) => m.id === uniqueId)) {
      setAddError('该模型 ID 已存在于当前供应商');
      return;
    }
    onAddModel({
      rawModelId: rawId,
      displayName: newModelName.trim(),
      hasVision: newModelVision,
      enableThinking: newModelThinking,
    });
    setNewModelId('');
    setNewModelName('');
    setNewModelVision(false);
    setNewModelThinking(false);
    setAddError('');
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-2.5 rounded-[14px] border border-dashed border-outline-variant bg-surface-container/60 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-on-surface">向 {platform.displayName} 添加新模型</p>
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            aria-label="扫描主机地址"
            value={scanHost}
            onChange={(e) => {
              setScanHost(e.target.value);
              if (scanError) setScanError('');
            }}
            placeholder="默认 127.0.0.1（可选局域网 IP）"
            className="h-8 w-full font-mono text-xs sm:w-56"
          />
          <Button
            type="button"
            size="sm"
            variant="tonal"
            loading={scanning}
            onClick={() => void handleScanLocalModels()}
          >
            <Radar className="h-3.5 w-3.5" aria-hidden="true" />
            <span>扫描本地模型</span>
          </Button>
        </div>
      </div>

      {scanError && (
        <p role="alert" data-testid="add-model-scan-error" className="text-xs text-error">
          {scanError}
        </p>
      )}

      {scanDone && discoveredServices.length === 0 && (
        <p
          data-testid="add-model-local-empty"
          className="rounded-[10px] border border-outline-variant/60 bg-app-canvas/80 px-3 py-2 text-xs text-on-surface-variant"
        >
          未检测到本地运行中的 LLM 服务，请确认 Ollama、LM Studio 或 llama.cpp 已启动，或输入局域网主机地址重试。
        </p>
      )}

      {discoveredServices.length > 0 && (
        <div
          data-testid="add-model-local-results"
          className="space-y-2 rounded-[12px] border border-outline-variant/60 bg-app-canvas/80 p-3"
        >
          <p className="text-[11px] font-semibold text-on-surface">
            已发现 {discoveredServices.length} 个本地服务（点击模型自动填入下方表单）
          </p>
          {discoveredServices.map((svc) => (
            <div key={`${svc.host}:${svc.port}`} className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <Server className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span className="font-medium text-on-surface">{svc.name}</span>
                <span className="font-mono text-[11px] text-on-surface-variant">{svc.base_url}</span>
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
                      className="h-7 px-2 font-mono text-[11px]"
                      onClick={() => handleAutofillModel(svc, model)}
                    >
                      <span>{model.display_name || model.id}</span>
                    </Button>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-on-surface-variant">
                  该服务暂未返回可用对话模型
                </p>
              )}
            </div>
          ))}
        </div>
      )}

      {autofilledService && (
        <p
          data-testid="add-model-autofill-hint"
          className="flex items-center gap-1.5 rounded-[10px] bg-secondary-container/70 px-2.5 py-1.5 text-[11px] text-on-secondary-container"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            推荐 Base URL：<span className="font-mono">{autofilledService.baseUrl}</span>
            {!autofilledService.requiresApiKey
              ? ` · 无需 API Key（占位值：${autofilledService.placeholderKey}）`
              : ''}
          </span>
        </p>
      )}

      <div className="grid gap-2 sm:grid-cols-12">
        <Input
          aria-label="新模型 ID"
          placeholder="模型 ID（如 deepseek-flash）"
          value={newModelId}
          onChange={(e) => {
            setNewModelId(e.target.value);
            if (addError) setAddError('');
          }}
          className="h-9 text-xs sm:col-span-5"
        />
        <Input
          aria-label="新模型显示名称"
          placeholder="显示名称（选填）"
          value={newModelName}
          onChange={(e) => setNewModelName(e.target.value)}
          className="h-9 text-xs sm:col-span-4"
        />
        <Button
          type="submit"
          size="sm"
          variant="tonal"
          disabled={!newModelId.trim()}
          className="h-9 sm:col-span-3"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>添加模型</span>
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-5 pt-0.5">
        <div className="flex items-center gap-2">
          <Switch
            id={`add-model-vision-${platform.id}`}
            size="sm"
            checked={newModelVision}
            onCheckedChange={(checked) => setNewModelVision(Boolean(checked))}
          />
          <Label htmlFor={`add-model-vision-${platform.id}`} className="cursor-pointer text-xs">
            支持视觉图片题
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={`add-model-thinking-${platform.id}`}
            size="sm"
            checked={newModelThinking}
            onCheckedChange={(checked) => setNewModelThinking(Boolean(checked))}
          />
          <Label htmlFor={`add-model-thinking-${platform.id}`} className="cursor-pointer text-xs">
            支持深度思考
          </Label>
        </div>
      </div>
      {addError && <p role="alert" className="text-xs text-error">{addError}</p>}
    </form>
  );
}

export default AddModelForm;
