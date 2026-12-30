import { useId } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import {
  Button,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Switch,
} from '../../components/ui';
import type { AvailableModelOption, TutorSubject } from './types';

export interface TutorContextPopoverProps {
  enableTools: boolean;
  onEnableToolsChange: (checked: boolean) => void;
  includeBank: boolean;
  onIncludeBankChange: (checked: boolean) => void;
  includeMistakes: boolean;
  onIncludeMistakesChange: (checked: boolean) => void;
  autoApproveLowRisk: boolean;
  onToggleAutoApprove?: () => void;
  availableModels?: AvailableModelOption[];
  modelOverride?: string;
  onModelOverrideChange?: (value: string) => void;
  subjects?: TutorSubject[];
  subjectId?: string;
  onSubjectIdChange?: (value: string) => void;
  chaoxingConnected?: boolean;
  align?: 'start' | 'center' | 'end';
  triggerLabel?: string;
  iconOnly?: boolean;
}

/**
 * Consolidates the 6 AI chat context controls into a single clean MD3 Popover:
 * - Agent tool control
 * - Local question bank retrieval
 * - Weak mistakes context
 * - Low-risk auto-approval
 * - Model override selector
 * - Knowledge graph subject mounting
 */
export function TutorContextPopover({
  enableTools,
  onEnableToolsChange,
  includeBank,
  onIncludeBankChange,
  includeMistakes,
  onIncludeMistakesChange,
  autoApproveLowRisk,
  onToggleAutoApprove,
  availableModels = [],
  modelOverride = '',
  onModelOverrideChange,
  subjects = [],
  subjectId = '',
  onSubjectIdChange,
  chaoxingConnected = false,
  align = 'end',
  triggerLabel = '上下文设置',
  iconOnly = false,
}: TutorContextPopoverProps) {
  const toolsId = useId();
  const bankId = useId();
  const mistakesId = useId();
  const approveId = useId();
  const modelId = useId();
  const subjectSelectId = useId();

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="text"
          size={iconOnly ? 'icon-sm' : 'sm'}
          aria-label={triggerLabel}
          title={triggerLabel}
          className="text-on-surface-variant hover:text-on-surface"
        >
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          {!iconOnly && <span>{triggerLabel}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-80 max-h-[min(75dvh,calc(100dvh-6rem))] space-y-3.5 overflow-y-auto overscroll-contain">
        <div className="space-y-0.5">
          <p className="text-[13.5px] font-semibold text-on-surface">上下文与能力设置</p>
          <p className="text-xs text-on-surface-variant">
            {chaoxingConnected
              ? '学习通账号已连接，Agent 可直接查询与操控任务'
              : '未登录学习通时仅使用题库、错题与图谱工具'}
          </p>
        </div>

        <div className="space-y-2.5 border-y border-outline-variant/60 py-3">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={toolsId} className="cursor-pointer text-xs">
              <span className="font-medium text-on-surface">Agent 工具操控</span>
              <span className="block text-[11px] text-on-surface-variant">查课程、控任务、管题库与图谱</span>
            </label>
            <Switch id={toolsId} size="sm" checked={enableTools} onCheckedChange={onEnableToolsChange} />
          </div>

          <div className="flex items-center justify-between gap-3">
            <label htmlFor={bankId} className="cursor-pointer text-xs">
              <span className="font-medium text-on-surface">检索本地题库</span>
              <span className="block text-[11px] text-on-surface-variant">回复时自动参考本地已有题目</span>
            </label>
            <Switch id={bankId} size="sm" checked={includeBank} onCheckedChange={onIncludeBankChange} />
          </div>

          <div className="flex items-center justify-between gap-3">
            <label htmlFor={mistakesId} className="cursor-pointer text-xs">
              <span className="font-medium text-on-surface">附带薄弱错题</span>
              <span className="block text-[11px] text-on-surface-variant">结合近期错题针对性讲解</span>
            </label>
            <Switch id={mistakesId} size="sm" checked={includeMistakes} onCheckedChange={onIncludeMistakesChange} />
          </div>

          {enableTools && (
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={approveId} className="cursor-pointer text-xs">
                <span className="font-medium text-on-surface">低危操作免确认</span>
                <span className="block text-[11px] text-on-surface-variant">关机、停任务与交作业仍需确认</span>
              </label>
              <Switch
                id={approveId}
                size="sm"
                checked={autoApproveLowRisk}
                onCheckedChange={() => onToggleAutoApprove?.()}
              />
            </div>
          )}
        </div>

        <div className="space-y-3">
          {availableModels.length > 0 && (
            <div className="space-y-1">
              <Label htmlFor={modelId} className="text-xs">助教模型</Label>
              <Select
                id={modelId}
                value={modelOverride}
                onChange={(e) => onModelOverrideChange?.(e.target.value)}
                className="h-9 text-base [@media(pointer:fine)]:text-xs"
              >
                <option value="">默认助教模型</option>
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </Select>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={subjectSelectId} className="text-xs">挂载知识图谱</Label>
            <Select
              id={subjectSelectId}
              value={subjectId}
              onChange={(e) => onSubjectIdChange?.(e.target.value)}
              className="h-9 text-base [@media(pointer:fine)]:text-xs"
            >
              <option value="">不挂载知识图谱</option>
              {subjects.map((s) => (
                <option key={s.id} value={String(s.id)}>{s.name}</option>
              ))}
            </Select>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export default TutorContextPopover;
