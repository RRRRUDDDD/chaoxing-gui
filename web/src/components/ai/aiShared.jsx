import { useEffect, useRef, useState } from 'react';
import BaseConfirmDialog from '../ui/ConfirmDialog';
import { MarkdownContent } from '../ui/MarkdownContent';
import {
  X, Check, Copy, AlertTriangle, CheckCircle2, Info, Wrench, XCircle, ExternalLink, Loader2, Square, ShieldAlert,
} from 'lucide-react';

export const QUESTION_TYPE_OPTIONS = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

export const QUESTION_TYPE_META = {
  single: { label: '单选题', cls: 'bg-brand-soft text-brand border-brand/20' },
  multiple: { label: '多选题', cls: 'bg-accent-soft text-accent-ink border-accent/25' },
  judgement: { label: '判断题', cls: 'bg-success-soft text-success-ink border-success/25' },
  completion: { label: '填空题', cls: 'bg-warning-soft text-warning-ink border-warning/25' },
  short: { label: '简答题', cls: 'bg-soft text-body border-line' },
};

export function getQuestionTypeMeta(type) {
  if (!type) return { label: '通用题', cls: 'bg-soft text-body border-line' };
  const key = String(type).trim().toLowerCase();
  return QUESTION_TYPE_META[key] || { label: type, cls: 'bg-soft text-body border-line' };
}

export const MASTERY_LABELS = ['未学习', '生疏', '熟悉', '已掌握'];

export function MasteryDots({ level = 0, showLabel = true }) {
  const safe = Math.max(0, Math.min(3, Number(level) || 0));
  const barColor =
    safe >= 3 ? 'bg-success' : safe === 2 ? 'bg-brand' : safe === 1 ? 'bg-warning' : 'bg-line';
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-faint" title={`掌握度 ${safe}/3 (${MASTERY_LABELS[safe]})`}>
      <span className="inline-flex items-center gap-0.5" aria-hidden="true">
        {[1, 2, 3].map((idx) => (
          <span
            key={idx}
            className={`h-1.5 w-3 rounded-full transition-colors ${idx <= safe ? barColor : 'bg-line'}`}
          />
        ))}
      </span>
      {showLabel && <span className="tnum">{MASTERY_LABELS[safe]}</span>}
    </span>
  );
}

export function ToggleSwitch({ checked, onChange, disabled = false, id, label, description }) {
  return (
    <label
      htmlFor={id}
      className={`inline-flex items-center gap-2.5 select-none ${disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer'}`}
    >
      <span className="relative inline-flex shrink-0 items-center">
        <input
          id={id}
          type="checkbox"
          className="peer sr-only"
          checked={Boolean(checked)}
          disabled={disabled}
          onChange={(e) => onChange?.(e.target.checked)}
        />
        <span className="h-5 w-9 rounded-full bg-line transition-colors peer-checked:bg-brand peer-focus-visible:ring-4 peer-focus-visible:ring-brand/20" />
        <span className="pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-4" />
      </span>
      {(label || description) && (
        <span className="flex flex-col">
          {label && <span className="text-xs font-medium text-ink">{label}</span>}
          {description && <span className="text-[11px] text-faint">{description}</span>}
        </span>
      )}
    </label>
  );
}

export function CopyButton({ text, label = '复制', copiedLabel = '已复制', className = '' }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e) => {
    e?.stopPropagation?.();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(String(text));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Fallback for non-secure clipboard context
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      } finally {
        document.body.removeChild(ta);
      }
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
        copied
          ? 'bg-success/10 text-success-ink'
          : 'text-faint hover:bg-soft hover:text-ink'
      } ${className}`}
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

export function ModalDialog({ open, onClose, title, subtitle, maxWidth = 'max-w-xl', children }) {
  const panelRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/55 p-4 backdrop-blur-[2px] animate-fade-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
      role="dialog"
      aria-modal="true"
    >
      <div
        ref={panelRef}
        className={`max-h-[90vh] w-full ${maxWidth} flex flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-lift animate-pop-in`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-ink">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-faint">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded-lg p-1.5 text-faint transition-colors hover:bg-soft hover:text-ink focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

export function ConfirmDialog({
  open,
  title = '确认操作',
  description = '',
  confirmText = '确认',
  cancelText = '取消',
  destructive = false,
  loading = false,
  extraOption = null,
  onConfirm,
  onCancel,
}) {
  return (
    <BaseConfirmDialog
      open={open}
      title={title}
      message={description}
      confirmLabel={confirmText}
      cancelLabel={cancelText}
      variant={destructive ? 'danger' : 'warning'}
      loading={loading}
      extraOption={extraOption}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}

export function EmptyState({ icon: Icon, title, description, action }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line bg-surface/70 px-6 py-14 text-center">
      {Icon && (
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-soft text-faint">
          <Icon className="h-6 w-6" aria-hidden="true" />
        </div>
      )}
      <p className="text-sm font-semibold text-ink">{title}</p>
      {description && <p className="mt-1 max-w-md text-xs leading-relaxed text-faint">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ToastViewport({ toasts, onDismiss }) {
  if (!toasts?.length) return null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2">
      {toasts.map((t) => {
        const isErr = t.type === 'error';
        const isOk = t.type === 'success';
        const cls = isErr
          ? 'border-danger/30 bg-surface text-danger shadow-lift'
          : isOk
            ? 'border-success/30 bg-surface text-success-ink shadow-lift'
            : 'border-line bg-surface text-ink shadow-lift';
        const Icon = isErr ? AlertTriangle : isOk ? CheckCircle2 : Info;
        return (
          <div
            key={t.id}
            role={isErr ? 'alert' : 'status'}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs animate-pop-in ${cls}`}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="flex-1 leading-relaxed text-ink">{t.message}</span>
            <button
              type="button"
              onClick={() => onDismiss?.(t.id)}
              aria-label="关闭通知"
              className="rounded p-0.5 text-faint hover:bg-soft hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export { MarkdownContent };

export function buildChaoxingAgentPayload(chaoxingContext) {
  const cxUser = chaoxingContext?.userInfo;
  if (!cxUser?.username) return null;
  return {
    username: cxUser.username,
    password: cxUser.password || '',
    use_cookies: cxUser.use_cookies === true,
    activeTaskId: chaoxingContext?.activeTaskId || null,
    taskStatus: chaoxingContext?.taskStatus || null,
  };
}

export function AgentLiveProgressCard({ progress, enableTools = true, onCancel, onApprove }) {
  const [submittingApprovalId, setSubmittingApprovalId] = useState(null);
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
      ? `正在执行工具：${activeTools.map((t) => t.label || t.name).join('、')}`
      : phase === 'streaming'
        ? '正在实时生成回复...'
        : phase === 'summarizing'
          ? '工具执行完成，正在汇总分析结果...'
          : enableTools
            ? 'AI Agent 正在分析意图与规划工具...'
            : 'AI 助教正在结合你的学习上下文思考...';

  const handleDecision = async (approved) => {
    if (!pendingApproval || !onApprove || !progress?.runId) return;
    setSubmittingApprovalId(pendingApproval.approvalId);
    try {
      await onApprove(progress.runId, pendingApproval.approvalId, approved);
    } finally {
      setSubmittingApprovalId(null);
    }
  };

  const hasLiveOutput = Boolean(streamContent || streamReasoning);

  return (
    <div
      className={`w-full space-y-2.5 rounded-2xl border px-3.5 py-3 text-xs shadow-card animate-fade-in ${
        pendingApproval
          ? 'max-w-lg border-warning/45 bg-warning-soft/30'
          : hasLiveOutput
            ? 'max-w-[85%] border-brand/25 bg-surface'
            : 'max-w-md border-brand/25 bg-surface'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-ink">
          {pendingApproval ? (
            <ShieldAlert className="h-4 w-4 shrink-0 text-warning-ink" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand" />
          )}
          <span className="truncate font-medium">{phaseText}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {enableTools && progress && (
            <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[10px] font-medium text-brand tnum">
              第 {step}/{maxSteps} 步
            </span>
          )}
          {elapsedSec && (
            <span className="text-[10px] text-faint tnum">{elapsedSec}</span>
          )}
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1 rounded-md border border-danger/30 bg-danger/5 px-2 py-0.5 text-[10px] font-medium text-danger transition hover:bg-danger hover:text-white"
              title="停止本次 Agent 生成"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
              停止
            </button>
          )}
        </div>
      </div>

      {pendingApproval && (
        <div
          role="alertdialog"
          aria-label="高风险操作二次确认"
          className="space-y-2 rounded-xl border border-warning/40 bg-surface p-3 shadow-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-ink">{pendingApproval.title || pendingApproval.label}</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
              pendingApproval.risk === 'high'
                ? 'bg-danger/10 text-danger'
                : 'bg-warning-soft text-warning-ink'
            }`}>
              {pendingApproval.risk === 'high' ? '高风险操作' : '操作确认'}
            </span>
          </div>
          {Array.isArray(pendingApproval.details) && pendingApproval.details.length > 0 && (
            <ul className="space-y-1 text-[11px] text-body">
              {pendingApproval.details.map((line, i) => (
                <li key={i} className={line.includes('高危') || line.includes('关机') ? 'font-semibold text-danger' : ''}>
                  • {line}
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={submittingApprovalId === pendingApproval.approvalId}
              onClick={() => void handleDecision(false)}
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs font-medium text-body transition hover:border-danger/40 hover:text-danger disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              拒绝
            </button>
            <button
              type="button"
              disabled={submittingApprovalId === pendingApproval.approvalId}
              onClick={() => void handleDecision(true)}
              className="inline-flex items-center gap-1 rounded-lg bg-brand px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              允许执行
            </button>
          </div>
        </div>
      )}

      {(completedTools.length > 0 || activeTools.length > 0) && (
        <div className="space-y-1 border-t border-line/70 pt-2">
          {completedTools.map((tc, idx) => (
            <div key={tc.id || idx} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="flex min-w-0 items-center gap-1.5">
                {tc.ok ? (
                  <CheckCircle2 className="h-3 w-3 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <XCircle className="h-3 w-3 shrink-0 text-danger" aria-hidden="true" />
                )}
                <span className="shrink-0 font-medium text-ink">{tc.label || tc.name}</span>
                {tc.rejected && (
                  <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.2 text-[10px] text-warning-ink">已拒绝</span>
                )}
                {tc.summary && <span className="truncate text-faint">· {tc.summary}</span>}
              </span>
              {typeof tc.durationMs === 'number' && (
                <span className="shrink-0 text-[10px] text-faint tnum">{tc.durationMs}ms</span>
              )}
            </div>
          ))}
          {activeTools.map((at, idx) => (
            <div key={at.id || `active-${idx}`} className="flex items-center gap-1.5 text-[11px] text-brand">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" aria-hidden="true" />
              <span className="font-medium">{at.label || at.name}</span>
              <span className="text-[10px] text-faint">
                {pendingApproval ? '等待确认...' : '执行中...'}
              </span>
            </div>
          ))}
        </div>
      )}

      {streamReasoning && (
        <details className="rounded-xl bg-canvas/80 px-3 py-2 text-xs text-faint ring-1 ring-inset ring-line/70">
          <summary className="cursor-pointer font-medium text-body">实时深度思考流</summary>
          <p className="mt-1.5 whitespace-pre-wrap leading-relaxed">{streamReasoning}</p>
        </details>
      )}

      {streamContent && (
        <div className="border-t border-line/70 pt-2 text-ink">
          <MarkdownContent content={streamContent} />
        </div>
      )}
    </div>
  );
}

export function SlashCommandMenu({ items, onSelect, activeIndex = -1, onHoverIndex }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div
      role="listbox"
      aria-label="斜杠快捷指令"
      className="mb-2 overflow-hidden rounded-2xl border border-line bg-surface shadow-lift animate-fade-in"
    >
      <div className="flex items-center justify-between border-b border-line/70 bg-canvas/70 px-3.5 py-1.5 text-[10px] font-medium text-faint">
        <span>快捷斜杠指令 · 点击或回车立即执行</span>
        <span className="hidden sm:inline">↑↓ 选择 · Esc 取消</span>
      </div>
      <div className="divide-y divide-line/60">
        {items.map((item, idx) => {
          const isActive = idx === activeIndex;
          return (
            <button
              key={item.cmd}
              type="button"
              role="option"
              aria-selected={isActive}
              onMouseEnter={() => onHoverIndex?.(idx)}
              onClick={() => onSelect?.(item)}
              className={`flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-xs transition ${
                isActive ? 'bg-brand-soft/65' : 'hover:bg-brand-soft/35'
              }`}
            >
              <div className="min-w-0">
                <span className="font-mono font-semibold text-brand">{item.cmd}</span>
                <span className="ml-2 font-medium text-ink">{item.label}</span>
                <p className="mt-0.5 truncate text-[11px] text-faint">{item.description}</p>
              </div>
              <span
                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition ${
                  isActive ? 'bg-brand text-white' : 'bg-soft text-faint'
                }`}
              >
                执行
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function tryParseToolPreview(preview) {
  if (!preview || typeof preview !== 'string') return null;
  try {
    const parsed = JSON.parse(preview);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function AgentToolCallsBlock({ toolCalls, onViewProgress, onNavigate, onReviewNode }) {
  const [reviewedMap, setReviewedMap] = useState({});
  const [reviewingId, setReviewingId] = useState(null);

  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;

  const failedCount = toolCalls.filter((tc) => !tc.ok).length;
  const startedTask = toolCalls.find(
    (tc) => tc.ok && (
      tc.name === 'chaoxing_start_study'
      || tc.name === 'chaoxing_start_course_tool'
      || tc.name === 'chaoxing_resume_task'
    )
  );
  const bankMutated = toolCalls.some(
    (tc) => tc.ok && (
      tc.name === 'ai_save_question'
      || tc.name === 'ai_correct_question'
      || tc.name === 'ai_manage_folder'
      || tc.name === 'ai_move_questions'
      || tc.name === 'ai_record_practice'
    )
  );
  const graphTouched = toolCalls.some(
    (tc) => tc.ok && (
      tc.name === 'ai_review_knowledge_node'
      || tc.name === 'ai_get_knowledge_graph'
      || tc.name === 'ai_create_subject'
      || tc.name === 'ai_generate_knowledge_graph'
      || tc.name === 'ai_upsert_graph_node'
      || tc.name === 'ai_link_question_node'
    )
  );

  // Extract rich card data from high-frequency read-only tools
  let dueNodesRich = [];
  let coursesRich = [];
  for (const tc of toolCalls) {
    if (!tc.ok) continue;
    const parsed = tryParseToolPreview(tc.resultPreview);
    if (!parsed) continue;
    if (tc.name === 'ai_get_study_overview' && Array.isArray(parsed.dueNodes) && parsed.dueNodes.length > 0) {
      dueNodesRich = parsed.dueNodes.slice(0, 6);
    }
    if (tc.name === 'chaoxing_list_courses' && Array.isArray(parsed.courses) && parsed.courses.length > 0) {
      coursesRich = parsed.courses.slice(0, 20);
    }
  }

  const handleQuickReview = async (node, quality) => {
    if (!onReviewNode || reviewingId) return;
    setReviewingId(node.nodeId);
    try {
      await onReviewNode(node.nodeId, quality, node.name);
      setReviewedMap((prev) => ({ ...prev, [node.nodeId]: quality }));
    } catch {
      // Handled by caller
    } finally {
      setReviewingId(null);
    }
  };

  return (
    <div className="mb-2.5 space-y-1.5 rounded-xl bg-surface p-2.5 text-xs ring-1 ring-inset ring-line/80">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-semibold text-body">
        <span className="inline-flex items-center gap-1.5 text-brand">
          <Wrench className="h-3 w-3" aria-hidden="true" />
          Agent 已执行 {toolCalls.length} 项操作
          {failedCount > 0 && (
            <span className="rounded-full bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium text-danger">
              {failedCount} 项失败
            </span>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {startedTask && onViewProgress && (
            <button
              type="button"
              onClick={() => onViewProgress()}
              className="inline-flex items-center gap-1 rounded-md bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand transition hover:bg-brand hover:text-white"
            >
              <span>查看任务进度</span>
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
          {bankMutated && onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('questions')}
              className="inline-flex items-center gap-1 rounded-md bg-soft px-2 py-0.5 text-[11px] font-medium text-body transition hover:bg-brand-soft hover:text-brand"
            >
              <span>前往题库</span>
            </button>
          )}
          {graphTouched && onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('study')}
              className="inline-flex items-center gap-1 rounded-md bg-soft px-2 py-0.5 text-[11px] font-medium text-body transition hover:bg-brand-soft hover:text-brand"
            >
              <span>查看图谱</span>
            </button>
          )}
        </div>
      </div>

      <div className="space-y-1">
        {toolCalls.map((tc, idx) => (
          <details
            key={tc.id || idx}
            className="rounded-lg bg-soft/60 px-2.5 py-1.5"
          >
            <summary className="flex cursor-pointer items-center justify-between gap-2 text-[11px]">
              <span className="flex min-w-0 items-center gap-1.5">
                {tc.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                )}
                <span className="shrink-0 font-medium text-ink">{tc.label || tc.name}</span>
                {tc.rejected && (
                  <span className="shrink-0 rounded bg-warning-soft px-1.5 py-0.2 text-[10px] text-warning-ink">已拒绝</span>
                )}
                {tc.summary && (
                  <span className="truncate text-faint">· {tc.summary}</span>
                )}
              </span>
              {typeof tc.durationMs === 'number' && (
                <span className="shrink-0 text-[10px] text-faint tnum">{tc.durationMs}ms</span>
              )}
            </summary>
            <div className="mt-2 space-y-1.5 border-t border-line/70 pt-2 text-[11px]">
              {tc.arguments && Object.keys(tc.arguments).length > 0 && (
                <div>
                  <p className="mb-0.5 text-[10px] font-medium text-faint">参数</p>
                  <pre className="max-h-28 overflow-auto rounded-md bg-surface p-2 font-mono text-[11px] text-body ring-1 ring-inset ring-line/70">
                    {JSON.stringify(tc.arguments, null, 2)}
                  </pre>
                </div>
              )}
              {tc.resultPreview && (
                <div>
                  <p className="mb-0.5 text-[11px] font-medium text-faint">返回摘要</p>
                  <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface p-2 font-mono text-[11px] text-faint ring-1 ring-inset ring-line/70">
                    {tc.resultPreview}
                  </pre>
                </div>
              )}
            </div>
          </details>
        ))}
      </div>

      {dueNodesRich.length > 0 && onReviewNode && (
        <div className="space-y-1.5 rounded-lg border border-brand/20 bg-brand-soft/25 p-2">
          <p className="text-[11px] font-semibold text-ink">到期知识点一键复习打卡</p>
          <div className="space-y-1">
            {dueNodesRich.map((node) => {
              const doneQuality = reviewedMap[node.nodeId];
              return (
                <div
                  key={node.nodeId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-surface px-2 py-1.5 text-[11px] ring-1 ring-inset ring-line/70"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-ink">{node.name}</span>
                    <span className="ml-1.5 text-[10px] text-faint tnum">
                      {node.subjectName ? `${node.subjectName} · ` : ''}留存 {node.retentionPct ?? 0}%
                    </span>
                  </span>
                  {doneQuality ? (
                    <span className="shrink-0 rounded-full bg-success-soft px-2 py-0.5 text-[10px] font-medium text-success-ink">
                      已打卡（{doneQuality === 'good' ? '熟练' : doneQuality === 'fair' ? '模糊' : '遗忘'}）
                    </span>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'good')}
                        className="rounded bg-success-soft px-1.5 py-0.5 text-[10px] font-medium text-success-ink transition hover:bg-success hover:text-white disabled:opacity-50"
                      >
                        熟练
                      </button>
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'fair')}
                        className="rounded bg-warning-soft px-1.5 py-0.5 text-[10px] font-medium text-warning-ink transition hover:bg-warning hover:text-white disabled:opacity-50"
                      >
                        模糊
                      </button>
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'poor')}
                        className="rounded bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium text-danger transition hover:bg-danger hover:text-white disabled:opacity-50"
                      >
                        遗忘
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {coursesRich.length > 0 && (
        <details className="rounded-lg border border-line/80 bg-canvas/50 px-2.5 py-1.5">
          <summary className="cursor-pointer text-[11px] font-medium text-body">
            快捷查看课程表（{coursesRich.length} 门）
          </summary>
          <div className="mt-1.5 max-h-40 overflow-auto">
            <table className="w-full text-left text-[11px]">
              <thead>
                <tr className="border-b border-line text-[10px] text-faint">
                  <th className="py-1 pr-2 font-medium">课程名称</th>
                  <th className="py-1 pr-2 font-medium">教师</th>
                  <th className="py-1 font-medium">课程 ID</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/50">
                {coursesRich.map((c) => (
                  <tr key={c.courseId}>
                    <td className="py-1 pr-2 font-medium text-ink">{c.title}</td>
                    <td className="py-1 pr-2 text-faint">{c.teacher || '-'}</td>
                    <td className="py-1 font-mono text-[10px] text-faint">{c.courseId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
