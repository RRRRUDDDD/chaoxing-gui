import { ChevronRight, Plus, Search } from 'lucide-react';
import { Badge, Button, Card, Input } from '../../components/ui';
import type { AiPlatform } from './settingsHelpers';

export interface ProviderListSidebarProps {
  totalCount: number;
  platforms: AiPlatform[];
  activePlatformId: string;
  isCompact: boolean;
  query: string;
  isProviderConfigured: (platform: AiPlatform) => boolean;
  onQueryChange: (query: string) => void;
  onSelectPlatform: (platformId: string) => void;
  onAddPlatform: () => void;
}

/**
 * AI provider list panel (left 260px column on desktop, full drill-down list on mobile).
 */
export function ProviderListSidebar({
  totalCount,
  platforms,
  activePlatformId,
  isCompact,
  query,
  isProviderConfigured,
  onQueryChange,
  onSelectPlatform,
  onAddPlatform,
}: ProviderListSidebarProps) {
  return (
    <Card
      variant="tonal"
      padding="sm"
      className={
        isCompact
          ? 'space-y-3 rounded-[16px]'
          : 'h-fit space-y-3 rounded-[16px] lg:sticky lg:top-[68px] lg:max-h-[calc(100dvh-140px)] lg:overflow-y-auto overscroll-contain'
      }
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-xs font-semibold text-on-surface tnum">
          AI 供应商 ({totalCount})
        </span>
        <Button type="button" variant="text" size="sm" onClick={onAddPlatform} className="px-2">
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>自定义</span>
        </Button>
      </div>

      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant"
          aria-hidden="true"
        />
        <Input
          variant="pill"
          aria-label="筛选 AI 供应商"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="筛选供应商..."
          className="h-9 border-outline-variant/60 bg-app-canvas pl-8 text-xs"
        />
      </div>

      <div className="space-y-1">
        {platforms.length === 0 ? (
          <p className="rounded-[12px] bg-surface-container px-3 py-4 text-center text-xs text-on-surface-variant">
            未找到匹配的供应商
          </p>
        ) : (
          platforms.map((p) => {
            const configured = isProviderConfigured(p);
            const selected = !isCompact && activePlatformId === p.id;
            const enabledModels = (p.models || []).filter((m) => m.enabled !== false).length;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => onSelectPlatform(p.id)}
                className={`md-state-layer flex w-full items-center justify-between gap-2 rounded-[12px] px-3 py-2.5 text-left transition-colors ${
                  selected
                    ? 'bg-secondary-container text-on-secondary-container'
                    : 'bg-transparent text-on-surface hover:bg-surface-container'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium">{p.displayName}</p>
                  <p
                    className={`mt-0.5 text-[11px] tnum ${
                      selected ? 'text-on-secondary-container/80' : 'text-on-surface-variant'
                    }`}
                  >
                    {enabledModels} 模型{p.enabled === false ? ' · 已停用' : ''}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Badge
                    size="sm"
                    variant={p.enabled === false ? 'neutral' : configured ? 'success' : 'neutral'}
                  >
                    {p.enabled === false ? '停用' : configured ? '已配置' : '未配置'}
                  </Badge>
                  {isCompact && (
                    <ChevronRight className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
                  )}
                </div>
              </button>
            );
          })
        )}
      </div>
    </Card>
  );
}

export default ProviderListSidebar;
