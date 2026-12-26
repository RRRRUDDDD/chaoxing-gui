import { useState } from 'react';
import {
  CheckCircle2, ExternalLink as ExternalIcon, Eye, EyeOff, Globe, XCircle,
} from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { Button, Card, Input, Label, Switch } from '../../components/ui';
import { DEFAULT_SEARCH_PROVIDERS } from './settingsHelpers';

/**
 * Web Search Enhancement Card inside `/settings/engine`:
 * - Enable switch
 * - 6 search providers radio cards
 * - Provider API key with show/hide + official website link
 * - Live connectivity test with top 3 results preview
 */
export function WebSearchCard({ aiDraft, searchProviders = [], onUpdateAi }) {
  const [showKey, setShowKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const providers = searchProviders.length > 0 ? searchProviders : DEFAULT_SEARCH_PROVIDERS;
  const search = aiDraft?.search || {};
  const activeProvider = providers.find((p) => p.id === search.provider) || providers[0];

  const updateSearch = (patch) => {
    onUpdateAi((prev) => ({
      ...prev,
      search: { ...(prev.search || {}), ...patch },
    }));
  };

  const handleTestSearch = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await aiApi.testSearch({ search, query: '光合作用的产物是什么' });
      setTestResult(res);
    } catch (err) {
      setTestResult({ status: 'error', error: err?.message || '联网测试失败' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card variant="tonal" padding="md" className="space-y-4" data-testid="web-search-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <Globe className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-on-surface">联网搜题增强</h3>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              AI 答题前先实时检索网络资料，提升冷门知识与时政题准确率。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            id="web-search-enabled"
            checked={Boolean(search.enabled)}
            onCheckedChange={(checked) => updateSearch({ enabled: Boolean(checked) })}
          />
          <Label htmlFor="web-search-enabled" className="cursor-pointer text-xs">
            启用联网检索
          </Label>
        </div>
      </div>

      <div className="space-y-2">
        <span className="block text-[13px] font-medium text-on-surface">搜索引擎供应商</span>
        <div
          role="radiogroup"
          aria-label="搜索引擎供应商"
          className="grid gap-2 sm:grid-cols-3"
        >
          {providers.map((provider) => {
            const selected = activeProvider.id === provider.id;
            return (
              <button
                key={provider.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => updateSearch({ provider: provider.id })}
                className={`md-state-layer rounded-[12px] border px-3 py-2.5 text-left text-xs font-medium transition-colors ${
                  selected
                    ? 'border-primary bg-secondary-container text-on-secondary-container'
                    : 'border-outline-variant bg-app-canvas text-on-surface hover:border-outline'
                }`}
              >
                {provider.name}
              </button>
            );
          })}
        </div>
      </div>

      {activeProvider && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="web-search-api-key">{activeProvider.name} API Key</Label>
            {activeProvider.website && (
              <a
                href={activeProvider.website}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <span>获取 API Key</span>
                <ExternalIcon className="h-3 w-3" aria-hidden="true" />
              </a>
            )}
          </div>
          <div className="relative">
            <Input
              id="web-search-api-key"
              type={showKey ? 'text' : 'password'}
              value={search[activeProvider.keyField] || ''}
              onChange={(e) => updateSearch({ [activeProvider.keyField]: e.target.value })}
              placeholder={`输入 ${activeProvider.name} API Key`}
              className="pr-10 font-mono text-xs"
            />
            <button
              type="button"
              aria-label={showKey ? '隐藏搜索 Key' : '显示搜索 Key'}
              onClick={() => setShowKey((v) => !v)}
              className="md-state-layer absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant"
            >
              {showKey ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          size="sm"
          variant="outlined"
          loading={testing}
          onClick={() => void handleTestSearch()}
        >
          <Globe className="h-3.5 w-3.5" aria-hidden="true" />
          <span>测试搜索连通</span>
        </Button>

        {testResult && (
          <span
            role={testResult.status === 'success' ? 'status' : 'alert'}
            className={`inline-flex items-center gap-1.5 text-xs font-medium tnum ${
              testResult.status === 'success' ? 'text-tertiary' : 'text-error'
            }`}
          >
            {testResult.status === 'success'
              ? <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              : <XCircle className="h-4 w-4" aria-hidden="true" />}
            <span>
              {testResult.status === 'success'
                ? `成功返回 ${testResult.results?.length || 0} 条结果 (${testResult.durationMs ?? 0}ms)`
                : testResult.error || '测试失败'}
            </span>
          </span>
        )}
      </div>

      {testResult?.results?.length > 0 && (
        <div className="space-y-1.5 rounded-[12px] bg-app-canvas p-3 text-xs">
          <p className="font-semibold text-on-surface">返回结果预览</p>
          {testResult.results.slice(0, 3).map((item, idx) => (
            <div key={idx} className="border-t border-outline-variant/60 pt-1.5">
              <p className="font-medium text-on-surface">{item.title}</p>
              <p className="line-clamp-2 text-on-surface-variant">{item.snippet}</p>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export default WebSearchCard;
