import { useId, useMemo, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Eye, EyeOff, KeyRound } from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { Button, FilterChip, Input, Label } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { AiConfig, AiModel, AiPlatform } from '../settings/settingsHelpers';

interface QuickPlatformPreset {
  id: string;
  label: string;
  baseUrl: string;
  apiProtocol: string;
  isLocal?: boolean;
  placeholder: string;
  defaultModel: {
    id: string;
    modelId: string;
    displayName: string;
    hasVision: boolean;
  };
}

const QUICK_PLATFORMS: ReadonlyArray<QuickPlatformPreset> = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiProtocol: 'openai_chat',
    placeholder: 'sk-xxxxxxxxxxxxxxxx',
    defaultModel: {
      id: 'deepseek/deepseek-flash',
      modelId: 'deepseek-flash',
      displayName: 'DeepSeek V4.1 Flash',
      hasVision: true,
    },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiProtocol: 'openai_chat',
    placeholder: 'sk-proj-xxxxxxxxxxxxxxxx',
    defaultModel: {
      id: 'openai/gpt-6.2-sol',
      modelId: 'gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol',
      hasVision: true,
    },
  },
  {
    id: 'gemini',
    label: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiProtocol: 'openai_chat',
    placeholder: 'AIzaSyxxxxxxxxxxxxxxxx',
    defaultModel: {
      id: 'gemini/gemini-3.5-flash',
      modelId: 'gemini-3.5-flash',
      displayName: 'Gemini 3.5 Flash',
      hasVision: true,
    },
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiProtocol: 'openai_chat',
    placeholder: 'sk-xxxxxxxxxxxxxxxx',
    defaultModel: {
      id: 'siliconflow/Qwen/Qwen3-72B-Instruct',
      modelId: 'Qwen/Qwen3-72B-Instruct',
      displayName: 'Qwen3-72B',
      hasVision: false,
    },
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiProtocol: 'openai_chat',
    isLocal: true,
    placeholder: 'http://127.0.0.1:11434/v1',
    defaultModel: {
      id: 'ollama/qwen3:8b',
      modelId: 'qwen3:8b',
      displayName: 'Qwen3 8B (本地)',
      hasVision: false,
    },
  },
];

export interface QuickSetupCardProps {
  config: AiConfig | null;
  compact?: boolean;
  onNavigateSettings?: () => void;
  onCompleted?: (saved: unknown) => void;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * 30-second quick onboarding card displayed on `/ai/hub` when no platform API Key is configured.
 * Selects popular provider -> enters key (or local Ollama URL) -> tests connection -> saves default lineup & `local_ocs_ai`.
 */
export function QuickSetupCard({
  config,
  compact = false,
  onNavigateSettings,
  onCompleted,
}: QuickSetupCardProps) {
  const queryClient = useQueryClient();
  const isMobileEnv = typeof window !== 'undefined' && (
    Boolean((window as { ChaoxingAndroid?: unknown }).ChaoxingAndroid)
    || Boolean(window.matchMedia?.('(pointer: coarse)').matches)
  );
  const [selectedId, setSelectedId] = useState('deepseek');
  const [credential, setCredential] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const inputId = useId();
  const selectedPreset = useMemo(
    () => QUICK_PLATFORMS.find((p) => p.id === selectedId) || QUICK_PLATFORMS[0],
    [selectedId],
  );
  const isOllama = Boolean(selectedPreset.isLocal);

  const handleSelectPlatform = (pid: string) => {
    setSelectedId(pid);
    setErrorMsg('');
    const preset = QUICK_PLATFORMS.find((p) => p.id === pid);
    if (preset?.isLocal) {
      const existing = (config?.platforms || []).find((p) => p.id === 'ollama');
      setCredential(existing?.baseUrl || preset.baseUrl);
    } else {
      setCredential('');
    }
  };

  const handleQuickEnable = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const cleaned = credential.trim();
    if (!cleaned || submitting) return;

    setSubmitting(true);
    setErrorMsg('');

    try {
      const existingPlatforms = Array.isArray(config?.platforms) ? config.platforms : [];
      const existing = existingPlatforms.find((p) => p.id === selectedPreset.id);

      const fallbackModel: AiModel = {
        ...selectedPreset.defaultModel,
        platformId: selectedPreset.id,
        enabled: true,
        enableThinking: false,
        thinkingEffort: 'medium',
        temperature: 0.2,
        maxTokens: 4096,
      };

      const basePlatform: AiPlatform = existing || {
        id: selectedPreset.id,
        name: selectedPreset.label,
        displayName: selectedPreset.label,
        baseUrl: selectedPreset.baseUrl,
        apiProtocol: selectedPreset.apiProtocol,
        apiKey: '',
        enabled: true,
        customHeaders: {},
        isPreset: true,
        models: [fallbackModel],
      };

      const models = Array.isArray(basePlatform.models) && basePlatform.models.length > 0
        ? basePlatform.models
        : [fallbackModel];

      const updatedPlatform: AiPlatform = {
        ...basePlatform,
        enabled: true,
        ...(isOllama ? { baseUrl: cleaned } : { apiKey: cleaned }),
        models,
      };

      const primaryModel = models.find((m) => m.enabled !== false) || models[0];
      const visionModel = models.find((m) => m.enabled !== false && m.hasVision) || null;

      if (typeof aiApi.testModel === 'function') {
        const testRes = (await aiApi.testModel({
          platform: updatedPlatform,
          model: primaryModel,
        })) as { status?: string; error?: string } | null;
        if (testRes && testRes.status && testRes.status !== 'success') {
          throw new Error(testRes.error || '模型连通性测试失败，请核对 API Key 或网络环境');
        }
      }

      const nextPlatforms = existing
        ? existingPlatforms.map((p) => (p.id === updatedPlatform.id ? updatedPlatform : p))
        : [...existingPlatforms, updatedPlatform];

      const nextConfig: AiConfig = {
        ...(config || {}),
        platforms: nextPlatforms,
        selectedTextModels: [primaryModel.id],
        selectedVisionModel: visionModel ? visionModel.id : (config?.selectedVisionModel || null),
        selectedAgentModel: primaryModel.id,
        engine: {
          ...(config?.engine || {}),
          enabled: true,
          priority: 'local_ocs_ai',
        },
      };

      const saved = await aiApi.saveConfig({ config: nextConfig });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.aiConfig }),
        queryClient.invalidateQueries({ queryKey: queryKeys.aiStats }),
      ]);
      toast.success(`已启用 ${selectedPreset.label}，默认阵容与本地优先协同已就绪`);
      onCompleted?.(saved);
    } catch (err) {
      setErrorMsg(getErrorMessage(err, '连通测试或保存配置失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      data-testid="quick-setup-card"
      data-compact={compact ? 'true' : 'false'}
      className={cn(
        'rounded-[16px] bg-app-card-tonal',
        compact ? 'space-y-3 p-4' : 'space-y-4 p-5',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex items-start gap-3">
          <div
            className={cn(
              'flex shrink-0 items-center justify-center bg-primary-container text-on-primary-container',
              compact ? 'h-9 w-9 rounded-[12px]' : 'h-10 w-10 rounded-[14px]',
            )}
          >
            <KeyRound className={cn(compact ? 'h-4 w-4' : 'h-5 w-5')} aria-hidden="true" />
          </div>
          <div className="space-y-0.5">
            <h2 className="text-[15px] font-semibold text-on-surface">
              30 秒极速配置 AI 模型
            </h2>
            <p className="text-xs leading-relaxed text-on-surface-variant">
              选择一个常用平台并填入密钥，自动测试连通并启用默认答题阵容与本地题库优先协同（local_ocs_ai）。
            </p>
          </div>
        </div>
        {onNavigateSettings && (
          <Button type="button" variant="text" size="sm" onClick={onNavigateSettings} className="shrink-0">
            <span>完整设置</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="选择常用 AI 平台">
        {QUICK_PLATFORMS.map((p) => (
          <FilterChip
            key={p.id}
            selected={selectedId === p.id}
            onClick={() => handleSelectPlatform(p.id)}
          >
            {p.isLocal && isMobileEnv ? 'Ollama 局域网' : p.label}
          </FilterChip>
        ))}
      </div>

      <form onSubmit={(e) => void handleQuickEnable(e)} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor={inputId}>
            {isOllama
              ? (isMobileEnv ? 'Ollama 局域网服务地址 (填写电脑局域网 IP)' : 'Ollama 服务地址 (Base URL)')
              : `${selectedPreset.label} API Key`}
          </Label>
          <div className="relative">
            <Input
              id={inputId}
              type={!isOllama && !showKey ? 'password' : 'text'}
              value={credential}
              onChange={(e) => setCredential(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={isOllama && isMobileEnv ? 'http://192.168.x.x:11434/v1' : selectedPreset.placeholder}
              required
              className={!isOllama ? 'pr-10 font-mono' : 'font-mono'}
            />
            {!isOllama && (
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                className="md-state-layer absolute right-2 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
              >
                {showKey
                  ? <EyeOff className="h-4 w-4" aria-hidden="true" />
                  : <Eye className="h-4 w-4" aria-hidden="true" />}
              </button>
            )}
          </div>
        </div>

        <Button
          type="submit"
          variant="filled"
          loading={submitting}
          disabled={!credential.trim() || submitting}
          className="h-10 shrink-0"
        >
          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
          <span>测试连通并一键启用</span>
        </Button>
      </form>

      {errorMsg && (
        <p
          role="alert"
          className="rounded-[12px] bg-error-container px-3.5 py-2 text-xs font-medium text-on-error-container"
        >
          {errorMsg}
        </p>
      )}
    </section>
  );
}

export default QuickSetupCard;
