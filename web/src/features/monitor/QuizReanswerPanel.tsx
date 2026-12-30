import { memo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  Settings,
  X,
} from 'lucide-react';
import { Button } from '../../components/ui';
import type { QuizQuestion, ReanswerState } from './useQuizReanswer';

export interface QuizReanswerPanelProps {
  question: QuizQuestion;
  reanswerState?: ReanswerState;
  onRetry?: (q: QuizQuestion) => void;
  onCancel?: (qid: string) => void;
  onAdopt?: (qid: string, answer: string) => void;
  onDismiss?: (qid: string) => void;
  onGoConfigureKey?: () => void;
}

export const QuizReanswerPanel = memo(function QuizReanswerPanel({
  question,
  reanswerState,
  onRetry,
  onCancel,
  onAdopt,
  onDismiss,
  onGoConfigureKey,
}: QuizReanswerPanelProps) {
  const [reasoningOpen, setReasoningOpen] = useState(false);

  if (!reanswerState) return null;

  if (reanswerState.status === 'loading') {
    return (
      <div
        role="status"
        className="flex items-center justify-between gap-2 rounded-[12px] bg-surface-container px-3.5 py-2.5 text-xs text-on-surface-variant"
      >
        <span className="flex items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" aria-hidden="true" />
          正在请求 AI 重新作答…
        </span>
        <Button type="button" variant="text" size="sm" onClick={() => onCancel?.(question.id)}>
          取消
        </Button>
      </div>
    );
  }

  if (reanswerState.status === 'no_key') {
    return (
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-warning-container px-3.5 py-2.5 text-xs text-on-warning-container"
      >
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          尚未配置 AI 模型 API Key（前往配置时将保留当前已改草稿）。
        </span>
        <Button type="button" variant="tonal" size="sm" onClick={onGoConfigureKey}>
          <Settings className="h-3.5 w-3.5" aria-hidden="true" />
          前往快速配置
        </Button>
      </div>
    );
  }

  if (reanswerState.status === 'error') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs text-on-error-container"
      >
        <span className="min-w-0 flex-1 break-words">{reanswerState.error}</span>
        <Button type="button" variant="text" size="sm" onClick={() => onRetry?.(question)}>
          重试
        </Button>
      </div>
    );
  }

  if (reanswerState.status !== 'ready') return null;

  return (
    <div
      data-testid={`ai-candidate-${question.id}`}
      className="space-y-2.5 rounded-[14px] bg-surface-container-low p-3.5 ring-1 ring-outline-variant/60"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-primary">
          <Bot className="h-3.5 w-3.5" aria-hidden="true" />
          AI 候选建议
        </span>
        <span className="text-[11px] text-on-surface-variant tnum">
          {reanswerState.model || 'AI 模型'}
          {Number.isFinite(reanswerState.elapsedMs) && ` · ${(reanswerState.elapsedMs / 1000).toFixed(1)}s`}
        </span>
      </div>

      <p className="selectable-content rounded-[10px] bg-app-canvas px-3 py-2 text-sm font-medium text-on-surface">
        {reanswerState.answer || '（未返回有效答案）'}
      </p>

      {reanswerState.reasoning && (
        <div>
          <button
            type="button"
            onClick={() => setReasoningOpen((prev) => !prev)}
            className="inline-flex items-center gap-1 text-xs font-medium text-on-surface-variant hover:text-on-surface"
          >
            {reasoningOpen ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
            {reasoningOpen ? '收起推理过程' : '查看推理过程'}
          </button>
          {reasoningOpen && (
            <p className="selectable-content mt-1.5 whitespace-pre-wrap rounded-[10px] bg-surface-container p-2.5 text-xs leading-relaxed text-on-surface-variant">
              {reanswerState.reasoning}
            </p>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="text" size="sm" onClick={() => onDismiss?.(question.id)}>
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          忽略
        </Button>
        <Button
          type="button"
          variant="tonal"
          size="sm"
          disabled={!reanswerState.answer}
          onClick={() => onAdopt?.(question.id, reanswerState.answer)}
        >
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          采纳为答案
        </Button>
      </div>
    </div>
  );
});

export default QuizReanswerPanel;
