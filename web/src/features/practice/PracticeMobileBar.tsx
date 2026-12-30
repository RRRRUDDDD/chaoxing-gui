import { ArrowRight, MessageSquare, SkipForward, Sparkles, Wrench } from 'lucide-react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { PracticeQuestionItem, PracticeRecord, PracticeSubmitResult } from './practiceHelpers';

export interface AnswerCardMatrixProps {
  queue: PracticeQuestionItem[];
  records: Record<number, PracticeRecord>;
  currentIndex: number;
  onSelect: (index: number) => void;
}

export function AnswerCardMatrix({ queue, records, currentIndex, onSelect }: AnswerCardMatrixProps) {
  return (
    <div className="grid grid-cols-6 gap-1.5">
      {queue.map((q, idx) => {
        const rec = records[q.id ?? idx];
        const isCurr = idx === currentIndex;
        return (
          <button
            key={q.id ?? idx}
            type="button"
            aria-label={`跳到第 ${idx + 1} 题`}
            onClick={() => onSelect(idx)}
            className={cn(
              'md-state-layer h-9 rounded-[10px] text-xs font-medium tnum transition-colors',
              rec?.submitted
                ? rec.submitted.isCorrect
                  ? 'bg-tertiary-container text-on-tertiary-container'
                  : 'bg-error-container text-on-error-container'
                : 'bg-surface-container-low text-on-surface-variant hover:bg-surface-container-high',
              isCurr && 'ring-2 ring-primary font-semibold text-primary',
            )}
          >
            {idx + 1}
          </button>
        );
      })}
    </div>
  );
}

export interface PracticeMobileBarProps {
  submitted: PracticeSubmitResult | null;
  submitting: boolean;
  explaining: boolean;
  canSubmit: boolean;
  hasMultiple: boolean;
  hasMoreInQueue: boolean;
  onSkip: () => void;
  onSubmit: () => void | Promise<void>;
  onNext: () => void;
  onExplain: () => void | Promise<void>;
  onAskTutor: () => void;
  onOpenCorrection: () => void;
}

export function PracticeMobileBar({
  submitted,
  submitting,
  explaining,
  canSubmit,
  hasMultiple,
  hasMoreInQueue,
  onSkip,
  onSubmit,
  onNext,
  onExplain,
  onAskTutor,
  onOpenCorrection,
}: PracticeMobileBarProps) {
  return (
    <div
      data-testid="practice-mobile-bar"
      className="fixed inset-x-0 bottom-[var(--app-bottom-dock-offset,calc(var(--app-mobile-nav-height,76px)+env(safe-area-inset-bottom,0px)))] z-30 flex items-center gap-2 border-t border-outline-variant/50 bg-[var(--app-canvas-main)] px-3 py-2 min-[600px]:bottom-0 min-[600px]:left-20 min-[600px]:pb-safe md:hidden"
    >
      {!submitted ? (
        <>
          <Button type="button" size="sm" variant="text" disabled={!hasMultiple} onClick={onSkip} className="shrink-0 px-2">
            <SkipForward className="h-4 w-4" aria-hidden="true" />
            跳过
          </Button>
          <Button type="button" size="icon" variant="text" aria-label="AI 深度解析" loading={explaining} onClick={onExplain} className="shrink-0">
            <Sparkles className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button type="button" size="icon" variant="text" aria-label="问 AI 助手" onClick={onAskTutor} className="shrink-0">
            <MessageSquare className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button type="button" variant="filled" className="min-w-0 flex-1" loading={submitting} disabled={!canSubmit} onClick={onSubmit}>
            提交答案
          </Button>
          <Button type="button" size="icon" variant="tonal" aria-label="原地修正答案" onClick={onOpenCorrection} className="shrink-0">
            <Wrench className="h-4 w-4" aria-hidden="true" />
          </Button>
        </>
      ) : (
        <>
          <Button type="button" size="sm" variant="tonal" loading={explaining} onClick={onExplain} className="shrink-0 px-2.5">
            <Sparkles className="h-4 w-4" aria-hidden="true" />
            解析
          </Button>
          <Button type="button" size="icon" variant="outlined" aria-label="问 AI 助手" onClick={onAskTutor} className="shrink-0">
            <MessageSquare className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button type="button" size="icon" variant="outlined" aria-label="修正本题答案" onClick={onOpenCorrection} className="shrink-0">
            <Wrench className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button type="button" variant="filled" className="min-w-0 flex-1" onClick={onNext}>
            {hasMoreInQueue ? '下一题' : '再来一批'}
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        </>
      )}
    </div>
  );
}
