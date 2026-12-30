import type { FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Edit3,
  MessageSquare,
  Trash2,
  Wrench,
} from 'lucide-react';
import { Badge, Button, CopyButton, Input } from '../../components/ui';
import { cn } from '../../lib/utils';
import {
  MasteryBars,
  getDifficultyLabel,
  getImportanceLabel,
  getQuestionTypeLabel,
  type QuestionBankItem,
} from './questionBankConstants';

export interface QuestionCardProps {
  question: QuestionBankItem;
  checked?: boolean;
  isInlineFixing?: boolean;
  inlineFixAnswer?: string;
  inlineFixSaving?: boolean;
  onToggleSelect?: (id: number) => void;
  onStartInlineFix?: (item: QuestionBankItem) => void;
  onCancelInlineFix?: () => void;
  onInlineFixAnswerChange?: (value: string) => void;
  onSubmitInlineFix?: (e: FormEvent<HTMLFormElement>, item: QuestionBankItem) => void | Promise<void>;
  onAskTutor?: (item: QuestionBankItem) => void;
  onTogglePending?: (item: QuestionBankItem) => void | Promise<unknown>;
  onEdit?: (item: QuestionBankItem) => void;
  onDelete?: (id: number) => void;
}

export function QuestionCard({
  question: q,
  checked = false,
  isInlineFixing = false,
  inlineFixAnswer = '',
  inlineFixSaving = false,
  onToggleSelect,
  onStartInlineFix,
  onCancelInlineFix,
  onInlineFixAnswerChange,
  onSubmitInlineFix,
  onAskTutor,
  onTogglePending,
  onEdit,
  onDelete,
}: QuestionCardProps) {
  const optionLines = String(q.options || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const diffLabel = (q.difficulty ?? 0) > 0 ? getDifficultyLabel(q.difficulty) : '';
  const impLabel = (q.importance ?? 0) > 0 ? getImportanceLabel(q.importance) : '';

  return (
    <article
      className={cn(
        'rounded-[16px] p-4 transition-colors',
        checked
          ? 'bg-primary-container/35 ring-1 ring-primary/40'
          : q.isPendingCorrection
            ? 'bg-warning-container/25 ring-1 ring-warning/35'
            : 'bg-app-card-tonal hover:bg-surface-container-high/70',
      )}
    >
      <div className="flex items-start gap-3">
        <input
          type="checkbox"
          aria-label={`选择题目：${q.question.slice(0, 20)}`}
          className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-primary"
          checked={checked}
          onChange={() => onToggleSelect?.(q.id)}
        />

        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="neutral" size="sm">{getQuestionTypeLabel(q.questionType)}</Badge>
              <Badge variant="outlined" size="sm">{q.folderName || '默认文件夹'}</Badge>
              {q.isAi && <Badge variant="primary" size="sm">AI</Badge>}
              {q.isPendingCorrection && <Badge variant="warning" size="sm">待修正</Badge>}
              {diffLabel && <Badge variant="neutral" size="sm">难度 · {diffLabel}</Badge>}
              {impLabel && <Badge variant="neutral" size="sm">重要 · {impLabel}</Badge>}
              <MasteryBars level={q.mastery} />
            </div>

            <div className="flex flex-wrap items-center gap-0.5">
              <CopyButton text={q.answer} label="复制答案" size="xs" />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="问 AI 助手"
                title="问 AI 助手"
                onClick={() => onAskTutor?.(q)}
              >
                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={q.isPendingCorrection ? '取消待修正标记' : '标记为待修正'}
                title={q.isPendingCorrection ? '取消待修正标记' : '标记为待修正'}
                className={q.isPendingCorrection ? 'text-warning' : ''}
                onClick={() => void onTogglePending?.(q)}
              >
                {q.isPendingCorrection ? (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="编辑题目"
                title="编辑题目"
                onClick={() => onEdit?.(q)}
              >
                <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="删除题目"
                title="删除题目"
                className="hover:text-error"
                onClick={() => onDelete?.(q.id)}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>

          <p className="selectable-content text-[14px] font-medium leading-[1.6] text-on-surface">
            {q.question}
          </p>

          {optionLines.length > 0 && (
            <div className="selectable-content grid gap-1 rounded-[12px] bg-app-canvas px-3 py-2 text-xs text-on-surface-variant sm:grid-cols-2">
              {optionLines.map((line, idx) => (
                <p key={idx} className="leading-relaxed">{line}</p>
              ))}
            </div>
          )}

          {isInlineFixing ? (
            <form
              onSubmit={(e) => void onSubmitInlineFix?.(e, q)}
              className="flex flex-wrap items-center gap-2 rounded-[12px] bg-warning-container/60 p-2.5"
            >
              <Input
                aria-label="原地速改标准答案"
                value={inlineFixAnswer}
                onChange={(e) => onInlineFixAnswerChange?.(e.target.value)}
                placeholder="输入修正后的标准答案（多选用 ### 分隔）"
                className="h-9 min-w-[200px] flex-1 text-xs"
                required
              />
              <Button type="submit" size="sm" loading={inlineFixSaving} disabled={!inlineFixAnswer.trim()}>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                保存并解除待修正
              </Button>
              <Button type="button" size="sm" variant="text" onClick={onCancelInlineFix}>
                取消
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-tertiary-container/55 px-3 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                <span className="shrink-0 font-semibold text-on-tertiary-container">参考答案</span>
                <span className="selectable-content font-medium text-on-surface">{q.answer}</span>
              </div>
              {q.isPendingCorrection && (
                <Button
                  type="button"
                  size="sm"
                  variant="tonal"
                  className="h-7 bg-warning-container px-2.5 text-[11px] text-on-warning-container"
                  onClick={() => onStartInlineFix?.(q)}
                >
                  <Wrench className="h-3 w-3" aria-hidden="true" />
                  原地速改
                </Button>
              )}
            </div>
          )}

          {q.explanation && (
            <details className="text-xs text-on-surface-variant">
              <summary className="cursor-pointer font-medium text-on-surface hover:text-primary">
                查看题目解析
              </summary>
              <p className="selectable-content mt-1.5 whitespace-pre-wrap rounded-[12px] bg-app-canvas px-3 py-2 leading-relaxed text-on-surface-variant">
                {q.explanation}
              </p>
            </details>
          )}
        </div>
      </div>
    </article>
  );
}

export default QuestionCard;
