import { useId, useState } from 'react';
import { CheckCircle2, ShieldAlert, XCircle } from 'lucide-react';
import { Badge, Button, Switch } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { HighRiskApproval } from './types';

export interface HighRiskApprovalCardProps {
  runId?: string;
  approval: HighRiskApproval | null | undefined;
  autoApproveLowRisk?: boolean;
  onToggleAutoApprove?: () => void;
  onApprove?: (runId: string, approvalId: string, approved: boolean) => Promise<void> | void;
}

/**
 * MD3 High-Risk Operation Confirmation Card (`error-container` / `warning-container`):
 * - Clearly lists affected parameters & impact bullets
 * - Provides explicit Reject & Approve actions with anti-double-click guard
 * - Includes optional session-scoped low-risk auto-approval toggle
 */
export function HighRiskApprovalCard({
  runId,
  approval,
  autoApproveLowRisk = false,
  onToggleAutoApprove,
  onApprove,
}: HighRiskApprovalCardProps) {
  const [submitting, setSubmitting] = useState(false);
  const toggleId = useId();

  if (!approval) return null;

  const isHighRisk = approval.risk === 'high';
  const details = Array.isArray(approval.details) ? approval.details : [];

  const handleDecision = async (approved: boolean) => {
    if (!onApprove || !runId || submitting) return;
    setSubmitting(true);
    try {
      await onApprove(runId, approval.approvalId, approved);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="alertdialog"
      aria-label="高风险操作二次确认"
      data-testid="high-risk-approval-card"
      className={cn(
        'space-y-3 rounded-[16px] p-4',
        isHighRisk
          ? 'bg-error-container text-on-error-container'
          : 'bg-warning-container text-on-warning-container',
      )}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <p className="text-[13.5px] font-semibold leading-snug">
            {approval.title || approval.label || '确认执行操作'}
          </p>
        </div>
        <Badge variant={isHighRisk ? 'error' : 'warning'} size="sm">
          {isHighRisk ? '高风险操作' : '操作确认'}
        </Badge>
      </div>

      {details.length > 0 && (
        <ul className="space-y-1.5 rounded-[12px] bg-app-canvas/80 px-3.5 py-2.5 text-xs leading-relaxed text-on-surface">
          {details.map((line, idx) => {
            const isCriticalLine = /高危|关机|停止|不可逆/.test(String(line));
            return (
              <li
                key={idx}
                className={cn('flex items-start gap-2', isCriticalLine && 'font-semibold text-error')}
              >
                <span aria-hidden="true" className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-current" />
                <span>{line}</span>
              </li>
            );
          })}
        </ul>
      )}

      {typeof onToggleAutoApprove === 'function' && (
        <div className="flex items-center justify-between gap-3 rounded-[12px] bg-app-canvas/65 px-3 py-2 text-xs text-on-surface">
          <label htmlFor={toggleId} className="cursor-pointer select-none leading-snug">
            <span className="font-medium">本次会话低危操作免确认</span>
            <span className="block text-[11px] text-on-surface-variant">
              自动关机、停止任务与提交独立作业仍须人工确认
            </span>
          </label>
          <Switch
            id={toggleId}
            size="sm"
            checked={Boolean(autoApproveLowRisk)}
            onCheckedChange={() => onToggleAutoApprove()}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
        <Button
          type="button"
          variant="outlined"
          size="sm"
          disabled={submitting}
          onClick={() => void handleDecision(false)}
          className="border-current/35 bg-app-canvas/85 text-on-surface hover:text-error"
        >
          <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
          <span>拒绝</span>
        </Button>
        <Button
          type="button"
          variant={isHighRisk ? 'error' : 'filled'}
          size="sm"
          disabled={submitting}
          loading={submitting}
          onClick={() => void handleDecision(true)}
        >
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>允许执行</span>
        </Button>
      </div>
    </div>
  );
}

export default HighRiskApprovalCard;
