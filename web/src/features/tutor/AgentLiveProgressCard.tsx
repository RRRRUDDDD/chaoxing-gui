import { CheckCircle2, Loader2, Square, XCircle } from 'lucide-react';
import { Badge, Button, LinearProgress, MarkdownContent } from '../../components/ui';
import { cn } from '../../lib/utils';
import { HighRiskApprovalCard } from './HighRiskApprovalCard';
import type { AgentLiveProgress } from './types';

export interface AgentLiveProgressCardProps {
  progress?: AgentLiveProgress | null;
  enableTools?: boolean;
  autoApproveLowRisk?: boolean;
  onToggleAutoApprove?: () => void;
  onCancel?: () => void;
  onApprove?: (runId: string, approvalId: string, approved: boolean) => Promise<void> | void;
}

/**
 * Live streaming & Agent tool execution progress panel with indeterminate MD3 progress bar
 * and embedded HighRiskApprovalCard when `phase === 'waiting_approval'`.
 */
export function AgentLiveProgressCard({
  progress,
  enableTools = true,
  autoApproveLowRisk = false,
  onToggleAutoApprove,
  onCancel,
  onApprove,
}: AgentLiveProgressCardProps) {
  const step = progress?.step || 1;
  const maxSteps = progress?.maxSteps || 8;
  const phase = progress?.phase || 'thinking';
  const activeTools = Array.isArray(progress?.activeTools) ? progress.activeTools : [];
  const completedTools = Array.isArray(progress?.toolCalls) ? progress.toolCalls : [];
  const streamContent = String(progress?.streamContent || '');
  const streamReasoning = String(progress?.streamReasoning || '');
  const pendingApproval = phase === 'waiting_approval' ? progress?.pendingApproval || null : null;
  const elapsedSec = typeof progress?.elapsedMs === 'number'
    ? `${(progress.elapsedMs / 1000).toFixed(1)}s`
    : '';

  const phaseText = pendingApproval
    ? `等待人工确认：${pendingApproval.title || pendingApproval.label || '高风险操作'}`
    : phase === 'running_tools' && activeTools.length > 0
      ? `正在执行：${activeTools.map((t) => t.label || t.name).join('、')}`
      : phase === 'streaming'
        ? '正在生成回复...'
        : phase === 'summarizing'
          ? '工具执行完成，正在汇总结果...'
          : enableTools
            ? '正在分析意图与规划工具...'
            : '正在结合学习上下文思考...';

  return (
    <div className="w-full space-y-3 rounded-[16px] bg-app-card-tonal p-4 text-xs text-on-surface">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Loader2
            className={cn('h-4 w-4 shrink-0 text-primary', !pendingApproval && 'animate-spin')}
            aria-hidden="true"
          />
          <span className="truncate text-[13px] font-medium text-on-surface">{phaseText}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {enableTools && progress && (
            <Badge variant="primary" size="sm" className="tnum">
              第 {step}/{maxSteps} 步
            </Badge>
          )}
          {elapsedSec && (
            <span className="text-[11px] text-on-surface-variant tnum">{elapsedSec}</span>
          )}
          {onCancel && (
            <Button
              type="button"
              variant="outlined"
              size="sm"
              onClick={onCancel}
              className="h-7 border-error/40 px-2.5 text-[11px] text-error"
            >
              <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
              <span>停止</span>
            </Button>
          )}
        </div>
      </div>

      {!pendingApproval && <LinearProgress indeterminate size="sm" ariaLabel={phaseText} />}

      {pendingApproval && (
        <HighRiskApprovalCard
          runId={progress?.runId}
          approval={pendingApproval}
          autoApproveLowRisk={autoApproveLowRisk}
          onToggleAutoApprove={onToggleAutoApprove}
          onApprove={onApprove}
        />
      )}

      {(completedTools.length > 0 || activeTools.length > 0) && (
        <div className="space-y-1.5 border-t border-outline-variant/50 pt-2.5">
          {completedTools.map((tc, idx) => (
            <div key={tc.id || idx} className="flex items-center justify-between gap-2 text-xs">
              <span className="flex min-w-0 items-center gap-1.5">
                {tc.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-tertiary" aria-hidden="true" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-error" aria-hidden="true" />
                )}
                <span className="shrink-0 font-medium text-on-surface">{tc.label || tc.name}</span>
                {tc.rejected && <Badge variant="warning" size="sm">已拒绝</Badge>}
                {tc.summary && <span className="truncate text-on-surface-variant">· {tc.summary}</span>}
              </span>
              {typeof tc.durationMs === 'number' && (
                <span className="shrink-0 text-[11px] text-on-surface-variant tnum">{tc.durationMs}ms</span>
              )}
            </div>
          ))}
          {activeTools.map((at, idx) => (
            <div key={at.id || `active-${idx}`} className="flex items-center gap-1.5 text-xs text-primary">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
              <span className="font-medium">{at.label || at.name}</span>
              <span className="text-[11px] text-on-surface-variant">
                {pendingApproval ? '等待确认' : '执行中'}
              </span>
            </div>
          ))}
        </div>
      )}

      {streamReasoning && (
        <details open className="rounded-[12px] bg-surface-container-high/70 px-3.5 py-2.5 text-xs text-on-surface-variant">
          <summary className="cursor-pointer font-medium text-on-surface">实时思考过程</summary>
          <p className="select-text mt-2 whitespace-pre-wrap leading-relaxed">{streamReasoning}</p>
        </details>
      )}

      {streamContent && (
        <div className="border-t border-outline-variant/50 pt-3">
          <MarkdownContent content={streamContent} />
        </div>
      )}
    </div>
  );
}

export default AgentLiveProgressCard;
