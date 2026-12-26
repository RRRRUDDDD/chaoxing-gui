import { useMemo, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, PlugZap, XCircle } from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { Button, Card, FilterChip, Input, Label } from '../../components/ui';
import { QUICK_SETUP_IDS, pickDefaultRolesForPlatform } from './settingsHelpers';

/**
 * 30-second Quick Setup Card shown at the top of `/settings/models`
 * when no enabled AI provider has a configured API key yet.
 */
export function QuickSetupCard({ platforms, onApplyQuickSetup }) {
  const presets = useMemo(
    () => QUICK_SETUP_IDS
      .map((id) => platforms.find((p) => p.id === id))
      .filter(Boolean),
    [platforms],
  );

  const [selectedId, setSelectedId] = useState(() => presets[0]?.id || platforms[0]?.id || 'deepseek');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const activePreset = useMemo(
    () => presets.find((p) => p.id === selectedId) || presets[0] || null,
    [presets, selectedId],
  );

  if (!activePreset) return null;

  const isOllama = activePreset.id === 'ollama';
  const primaryModel = (activePreset.models || []).find((m) => m.enabled !== false) || activePreset.models?.[0];

  const handleQuickTestAndEnable = async () => {
    const trimmedKey = isOllama ? (activePreset.apiKey || 'ollama') : apiKey.trim();
    if (!isOllama && !trimmedKey) {
      setFeedback({ ok: false, text: '请先输入 API Key' });
      return;
    }
    if (!primaryModel) {
      setFeedback({ ok: false, text: '该供应商暂无可用预设模型，请先在下方添加模型' });
      return;
    }

    setTesting(true);
    setFeedback(null);
    const candidatePlatform = {
      ...activePreset,
      enabled: true,
      apiKey: trimmedKey,
    };

    try {
      const res = await aiApi.testModel({ platform: candidatePlatform, model: primaryModel });
      if (!res?.ok) {
        setFeedback({ ok: false, text: res?.error || '连通性测试失败，请检查 Key 或网络' });
        return;
      }
      const roles = pickDefaultRolesForPlatform(candidatePlatform);
      onApplyQuickSetup({
        platformId: candidatePlatform.id,
        apiKey: trimmedKey,
        roles,
        latencyMs: res.latencyMs,
      });
      setFeedback({
        ok: true,
        text: `连通成功 (${res.latencyMs ?? 0}ms)，已自动启用并分配默认 4 角色，请点击底部保存生效`,
      });
    } catch (err) {
      setFeedback({ ok: false, text: err?.message || '测试连接失败' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card variant="tonal" padding="md" className="space-y-4" data-testid="quick-setup-card">
      <div>
        <h3 className="text-sm font-semibold text-on-surface">30 秒快速配置 AI 模型</h3>
        <p className="mt-1 text-xs text-on-surface-variant">
          选择常用平台并填入 API Key，一键测试连通并自动分配答题、复核、视觉直答与助教 4 角色。
        </p>
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="热门 AI 供应商">
        {presets.map((p) => (
          <FilterChip
            key={p.id}
            selected={activePreset.id === p.id}
            onClick={() => {
              setSelectedId(p.id);
              setFeedback(null);
            }}
          >
            {p.displayName}
          </FilterChip>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-12 sm:items-end">
        {isOllama ? (
          <div className="space-y-1 sm:col-span-7">
            <Label htmlFor="quick-setup-ollama-url">本地 Ollama 服务地址</Label>
            <Input
              id="quick-setup-ollama-url"
              readOnly
              value={activePreset.baseUrl || 'http://127.0.0.1:11434/v1'}
              className="font-mono text-xs"
            />
          </div>
        ) : (
          <div className="space-y-1 sm:col-span-7">
            <Label htmlFor="quick-setup-key">{activePreset.displayName} API Key</Label>
            <div className="relative">
              <Input
                id="quick-setup-key"
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="输入 API Key（如 sk-...）"
                className="pr-10 font-mono text-xs"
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

      {feedback && (
        <p
          role={feedback.ok ? 'status' : 'alert'}
          className={`flex items-center gap-1.5 rounded-[12px] px-3 py-2 text-xs font-medium ${
            feedback.ok
              ? 'bg-tertiary-container text-on-tertiary-container'
              : 'bg-error-container text-on-error-container'
          }`}
        >
          {feedback.ok
            ? <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            : <XCircle className="h-4 w-4 shrink-0" aria-hidden="true" />}
          <span>{feedback.text}</span>
        </p>
      )}
    </Card>
  );
}

export default QuickSetupCard;
