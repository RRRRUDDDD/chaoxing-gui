import { useMemo } from 'react';
import { Layers } from 'lucide-react';
import { Card, Label, Select, SourceChip } from '../../components/ui';
import { SettingCardHeader } from './components';
import type { AiModel } from './settingsHelpers';
import type { AiUpdater } from './useSettingsDraft';

export interface EnabledModelWithMeta extends AiModel {
  platformName: string;
  configured: boolean;
}

export interface RoleOverviewCardProps {
  selectedTextModels: string[];
  selectedSummaryModel: string;
  selectedVisionModel: string;
  selectedAgentModel: string;
  allEnabledModels: EnabledModelWithMeta[];
  modelLookup: Map<string, string>;
  onUpdateAi: (updater: AiUpdater) => void;
  onToggleRoleText?: (modelId: string) => void;
}

/**
 * Interactive 4-role model routing overview card for `/settings/models`:
 * - Top row: Basic concurrent answering pool (<=5) with removable SourceChips + inline add Select
 * - Bottom row: Summary verifier, Vision direct, Tutor/Graph agent selects
 */
export function RoleOverviewCard({
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  allEnabledModels,
  modelLookup,
  onUpdateAi,
  onToggleRoleText,
}: RoleOverviewCardProps) {
  const enabledModelMap = useMemo(
    () => new Map(allEnabledModels.map((m) => [m.id, m])),
    [allEnabledModels],
  );

  const availableTextModels = useMemo(
    () => allEnabledModels.filter((m) => !selectedTextModels.includes(m.id)),
    [allEnabledModels, selectedTextModels],
  );

  const atLimit = selectedTextModels.length >= 5;
  const addSelectDisabled = atLimit || availableTextModels.length === 0;

  return (
    <Card
      variant="tonal"
      className="space-y-3.5 rounded-[16px] p-4 sm:p-5"
      data-testid="role-overview-card"
    >
      <SettingCardHeader
        icon={Layers}
        tone="primary"
        title="4 角色模型路由总览"
        description="基础答题支持最多 5 个模型并发投票；其余角色按需单独指定"
      />

      {/* Top Row: Interactive Basic Answering Pool (L3a recessed well) */}
      <div className="space-y-2.5 rounded-[14px] border border-outline-variant/40 bg-surface-container p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-on-surface tnum">
            基础并发答题 ({selectedTextModels.length}/5)
          </span>
          <Select
            aria-label="添加基础答题模型"
            value=""
            disabled={addSelectDisabled}
            onChange={(e) => {
              const nextId = e.target.value;
              if (nextId) onToggleRoleText?.(nextId);
            }}
            className="h-8 w-full text-xs sm:w-56"
          >
            <option value="">
              {atLimit
                ? '已达上限 (5/5)'
                : availableTextModels.length === 0
                  ? '暂无可添加模型'
                  : '+ 添加答题模型…'}
            </option>
            {availableTextModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.configured ? '' : '[未配Key] '}{m.platformName} / {m.displayName}
              </option>
            ))}
          </Select>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {selectedTextModels.length > 0 ? (
            selectedTextModels.map((id) => {
              const rawLabel = modelLookup.get(id) || id;
              const enabledMeta = enabledModelMap.get(id);
              const unconfigured = enabledMeta ? !enabledMeta.configured : false;
              const chipText = unconfigured ? `[未配Key] ${rawLabel}` : rawLabel;

              return (
                <SourceChip
                  key={id}
                  onRemove={() => onToggleRoleText?.(id)}
                  removeLabel={`移除 ${rawLabel}`}
                >
                  {chipText}
                </SourceChip>
              );
            })
          ) : (
            <p className="text-xs text-on-surface-variant">
              尚未分配答题模型，可从右侧下拉选择或在下方模型行勾选
            </p>
          )}
        </div>
      </div>

      {/* Bottom Row: 3 Single-Role Selectors (L3b crisp sub-panels) */}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5 rounded-[12px] border border-outline-variant/60 bg-app-canvas p-3">
          <Label htmlFor="role-summary-select" className="text-[11px] text-on-surface-variant">
            汇总复核模型
          </Label>
          <Select
            id="role-summary-select"
            value={selectedSummaryModel}
            onChange={(e) => onUpdateAi((prev) => ({
              ...prev,
              selectedSummaryModels: e.target.value ? [e.target.value] : [],
            }))}
            className="h-8 text-xs"
          >
            <option value="">自动多数投票</option>
            {allEnabledModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.configured ? '' : '[未配Key] '}{m.platformName} / {m.displayName}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5 rounded-[12px] border border-outline-variant/60 bg-app-canvas p-3">
          <Label htmlFor="role-vision-select" className="text-[11px] text-on-surface-variant">
            视觉直答模型
          </Label>
          <Select
            id="role-vision-select"
            value={selectedVisionModel}
            onChange={(e) => onUpdateAi((prev) => ({
              ...prev,
              selectedVisionModel: e.target.value || null,
            }))}
            className="h-8 text-xs"
          >
            <option value="">自动选用已配视觉模型</option>
            {allEnabledModels.filter((m) => m.hasVision).map((m) => (
              <option key={m.id} value={m.id}>
                {m.configured ? '' : '[未配Key] '}{m.platformName} / {m.displayName}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5 rounded-[12px] border border-outline-variant/60 bg-app-canvas p-3">
          <Label htmlFor="role-agent-select" className="text-[11px] text-on-surface-variant">
            助教与图谱模型
          </Label>
          <Select
            id="role-agent-select"
            value={selectedAgentModel}
            onChange={(e) => onUpdateAi((prev) => ({
              ...prev,
              selectedAgentModel: e.target.value || null,
            }))}
            className="h-8 text-xs"
          >
            <option value="">默认跟随首个答题模型</option>
            {allEnabledModels.map((m) => (
              <option key={m.id} value={m.id}>
                {m.configured ? '' : '[未配Key] '}{m.platformName} / {m.displayName}
              </option>
            ))}
          </Select>
        </div>
      </div>
    </Card>
  );
}

export default RoleOverviewCard;
