import { useCallback, useMemo, useState } from 'react';
import { CheckCircle2, ClipboardCheck, Loader2, Save, SkipForward } from 'lucide-react';
import { Badge, Button, EmptyState, FilterChip, ResponsiveSheet } from '../../components/ui';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { QuizQuestionCard } from './QuizQuestionCard';
import { formatOptionsForQuery, useQuizReanswer, type QuizQuestion } from './useQuizReanswer';

export interface QuizReview {
  review_id?: string;
  kind?: string;
  course_id?: string;
  course_name?: string;
  chapter_name?: string;
  quiz_title?: string;
  title?: string;
  cover_rate?: number;
  found_answers?: number;
  total_questions?: number;
  questions?: QuizQuestion[];
}

export type QuizReviewAction = 'skip' | 'save_only' | 'submit';

export interface QuizReviewDecision {
  action: QuizReviewAction;
  editedAnswers: Record<string, string>;
  saveCorrections: boolean;
}

export interface QuizReviewSheetProps {
  open?: boolean;
  review?: QuizReview | null;
  submitting?: boolean;
  error?: string;
  onSubmitDecision?: (decision: QuizReviewDecision) => void;
  onMinimize?: () => void;
  onNavigateSettings?: (path: string) => void;
}

export function QuizReviewSheet({
  open = true,
  review,
  submitting = false,
  error = '',
  onSubmitDecision,
  onMinimize,
  onNavigateSettings,
}: QuizReviewSheetProps) {
  const questions = useMemo(
    () => (Array.isArray(review?.questions) ? review.questions : []),
    [review],
  );
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [saveCorrections, setSaveCorrections] = useState(true);
  const [onlyRandom, setOnlyRandom] = useState(false);

  const {
    reanswers,
    abortAll,
    clearLoadingStates,
    cancelOne,
    dismissOne,
    triggerOne,
  } = useQuizReanswer(open);

  const editedCount = useMemo(
    () => questions.filter((q) => Object.hasOwn(edits, q.id) && edits[q.id] !== (q.answer || '')).length,
    [questions, edits],
  );

  const randomCount = useMemo(
    () => questions.filter((q) => Boolean(q.is_random)).length,
    [questions],
  );

  const visibleQuestions = useMemo(
    () => (onlyRandom ? questions.filter((q) => Boolean(q.is_random)) : questions),
    [onlyRandom, questions],
  );

  const setQuestionAnswer = useCallback((qid: string, nextValue: string) => {
    setEdits((prev) => ({ ...prev, [qid]: nextValue }));
  }, []);

  const buildEditedPayload = useCallback((): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const q of questions) {
      if (Object.hasOwn(edits, q.id) && edits[q.id] !== (q.answer || '')) {
        out[q.id] = edits[q.id];
      }
    }
    return out;
  }, [questions, edits]);

  const handleMinimize = useCallback(() => {
    abortAll();
    clearLoadingStates();
    onMinimize?.();
  }, [abortAll, clearLoadingStates, onMinimize]);

  const triggerAction = useCallback((action: QuizReviewAction) => {
    if (submitting || !onSubmitDecision) return;
    abortAll();
    onSubmitDecision({
      action,
      editedAnswers: buildEditedPayload(),
      saveCorrections: action !== 'skip' && saveCorrections && editedCount > 0,
    });
  }, [submitting, onSubmitDecision, abortAll, buildEditedPayload, saveCorrections, editedCount]);

  const handleAdoptCandidate = useCallback((qid: string, answer: string) => {
    setEdits((prev) => ({ ...prev, [qid]: answer }));
    dismissOne(qid);
  }, [dismissOne]);

  const handleGoConfigureKey = useCallback(() => {
    handleMinimize();
    if (typeof onNavigateSettings === 'function') {
      onNavigateSettings('/settings/models');
    } else if (typeof window !== 'undefined') {
      window.location.hash = '#/settings/models';
    }
  }, [handleMinimize, onNavigateSettings]);

  const handleAskCopilot = useCallback((q: QuizQuestion, displayIndex: number, currentAnswer: string) => {
    const formattedOpts = formatOptionsForQuery(q.options);
    const promptLines = [
      '请帮我核验这道测验题并给出解析：',
      `题干：${q.title || ''}`,
      formattedOpts ? `选项：\n${formattedOpts}` : '',
      currentAnswer ? `当前答案：${currentAnswer}` : '',
    ].filter(Boolean);

    useUiStore.getState().openCopilot({
      sourceChips: [
        {
          id: `quiz-review:${q.id}`,
          type: 'question',
          label: `核验题目 · 第 ${displayIndex} 题`,
          payload: { id: q.id, title: q.title, options: q.options, type: q.type, currentAnswer },
        },
      ],
      prefillPrompt: promptLines.join('\n'),
    });
  }, []);

  const scrollToQuestion = useCallback((q: QuizQuestion) => {
    if (onlyRandom && !q.is_random) setOnlyRandom(false);
    requestAnimationFrame(() => {
      document.getElementById(`quiz-review-q-${q.id}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
  }, [onlyRandom]);

  if (!review) return null;

  const drawerTitle = review.kind === 'homework' ? '独立作业人工核验' : '章节测验人工核验';
  const subtitle = [review.course_name || '未知课程', review.chapter_name, review.quiz_title]
    .filter(Boolean)
    .join(' · ');

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) handleMinimize();
      }}
      title={drawerTitle}
      description={subtitle}
      desktopVariant="side"
      desktopSize="xl"
      snapPoints={[0.65, 0.95]}
      zIndexClass="z-[50]"
      dismissible={!submitting}
      closeLabel="暂时收起核验抽屉"
      footer={(
        <div className="space-y-3">
          {error && (
            <p role="alert" className="rounded-[12px] bg-error-container px-3.5 py-2 text-xs font-medium text-on-error-container">
              {error}
            </p>
          )}

          <label
            htmlFor="quiz-review-sheet-save-corrections"
            className="flex cursor-pointer items-center gap-2 text-xs font-medium text-on-surface-variant"
          >
            <input
              id="quiz-review-sheet-save-corrections"
              type="checkbox"
              className="h-4 w-4 accent-[var(--md-sys-color-primary)]"
              checked={saveCorrections}
              disabled={submitting}
              onChange={(e) => setSaveCorrections(e.target.checked)}
            />
            <span>将手动修改后的答案回写本地 SQLite 纠错表</span>
            {editedCount > 0 && <span className="text-primary tnum">（将同步修正 {editedCount} 题）</span>}
          </label>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {onMinimize ? (
              <Button type="button" variant="text" size="sm" disabled={submitting} onClick={handleMinimize}>
                暂时收起
              </Button>
            ) : <span />}

            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="text" size="sm" disabled={submitting} onClick={() => triggerAction('skip')}>
                <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
                跳过
              </Button>
              <Button type="button" variant="outlined" size="sm" disabled={submitting} onClick={() => triggerAction('save_only')}>
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                仅保存
              </Button>
              <Button type="button" variant="filled" size="sm" disabled={submitting} onClick={() => triggerAction('submit')}>
                {submitting
                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  : <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                确认提交
              </Button>
            </div>
          </div>
        </div>
      )}
    >
      <div data-testid="global-quiz-review-host" className="space-y-4">
        <div className="space-y-3 rounded-[16px] bg-surface-container p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-variant tnum">
              <Badge variant="primary" size="sm">
                <ClipboardCheck className="h-3 w-3" aria-hidden="true" />
                覆盖率 {review.cover_rate ?? 0}%
              </Badge>
              <span>题库命中 {review.found_answers ?? 0} / {review.total_questions ?? questions.length} 题</span>
              {editedCount > 0 && <span className="font-semibold text-primary">· 已修改 {editedCount} 题</span>}
            </div>

            <FilterChip selected={onlyRandom} onClick={() => setOnlyRandom((prev) => !prev)} className="tnum">
              仅看随机填充/需复核题 ({randomCount})
            </FilterChip>
          </div>

          {questions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" role="navigation" aria-label="题号快速定位">
              {questions.map((q, idx) => {
                const modified = Object.hasOwn(edits, q.id) && edits[q.id] !== (q.answer || '');
                const chipCls = modified
                  ? 'bg-tertiary-container text-on-tertiary-container'
                  : q.is_random
                    ? 'bg-warning-container text-on-warning-container'
                    : 'bg-secondary-container text-on-secondary-container';
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => scrollToQuestion(q)}
                    aria-label={`定位到第 ${idx + 1} 题`}
                    className={cn('md-state-layer inline-flex h-7 min-w-[28px] items-center justify-center rounded-full px-2 text-xs font-semibold tnum', chipCls)}
                  >
                    {idx + 1}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {visibleQuestions.length === 0 ? (
          <EmptyState
            compact
            icon={<ClipboardCheck className="h-5 w-5" />}
            title="当前没有随机填充或需复核题目"
            description="可取消筛选以查看全部测验题目。"
            action={
              <Button type="button" variant="tonal" size="sm" onClick={() => setOnlyRandom(false)}>
                查看全部题目
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {visibleQuestions.map((q) => {
              const originalIndex = questions.findIndex((item) => item.id === q.id);
              const displayIndex = originalIndex >= 0 ? originalIndex + 1 : 1;
              const currentAnswer = Object.hasOwn(edits, q.id) ? edits[q.id] : (q.answer || '');
              const isModified = Object.hasOwn(edits, q.id) && edits[q.id] !== (q.answer || '');

              return (
                <QuizQuestionCard
                  key={q.id}
                  question={q}
                  displayIndex={displayIndex}
                  currentAnswer={currentAnswer}
                  isModified={isModified}
                  submitting={submitting}
                  reanswerState={reanswers[q.id]}
                  onChangeAnswer={setQuestionAnswer}
                  onReanswer={(question) => void triggerOne(question)}
                  onCancelReanswer={cancelOne}
                  onAdoptCandidate={handleAdoptCandidate}
                  onDismissCandidate={dismissOne}
                  onGoConfigureKey={handleGoConfigureKey}
                  onAskCopilot={handleAskCopilot}
                />
              );
            })}
          </div>
        )}
      </div>
    </ResponsiveSheet>
  );
}

export default QuizReviewSheet;
