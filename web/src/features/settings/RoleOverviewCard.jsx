import { Card, Label, Select } from '../../components/ui';

/**
 * 4-role model routing overview card for `/settings/models`:
 * Basic concurrent answering (<=5), Summary verifier, Vision direct, Tutor/Graph agent.
 */
export function RoleOverviewCard({
  selectedTextModels,
  selectedSummaryModel,
  selectedVisionModel,
  selectedAgentModel,
  allEnabledModels,
  modelLookup,
  onUpdateAi,
}) {
  return (
    <Card variant="tonal" padding="md" className="space-y-3" data-testid="role-overview-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-on-surface">4 角色模型路由总览</h3>
        <span className="text-xs text-on-surface-variant">基础并发答题最多 5 个模型参与投票</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-[12px] bg-app-canvas p-3">
          <p className="text-[11px] text-on-surface-variant tnum">
            基础并发答题 ({selectedTextModels.length}/5)
          </p>
          <p className="mt-1 truncate text-xs font-medium text-on-surface">
            {selectedTextModels.length > 0
              ? selectedTextModels.map((id) => modelLookup.get(id) || id).join('、')
              : '未分配（在下方模型行勾选）'}
          </p>
        </div>

        <div className="space-y-1 rounded-[12px] bg-app-canvas p-3">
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

        <div className="space-y-1 rounded-[12px] bg-app-canvas p-3">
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

        <div className="space-y-1 rounded-[12px] bg-app-canvas p-3">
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
