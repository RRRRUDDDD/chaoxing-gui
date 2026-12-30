import { useId, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Keyboard,
  MessageSquare,
  SkipForward,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { Badge, Button, Input, Label, Progress, Switch, Textarea } from '../../components/ui';
import { cn } from '../../lib/utils';
import { PracticeResultPanel } from './PracticeResultPanel';
import {
  getQuestionTypeLabel,
  isOptionInAnswer,
  stripOptionPrefix,
  type PracticeGraphNodeInfo,
  type PracticeQuestionItem,
  type PracticeRecord,
  type PracticeSessionScore,
} from './practiceHelpers';

export interface PracticeQuestionCardProps {
  question: PracticeQuestionItem;
  record: PracticeRecord;
  questionIndex?: number;
  queueLength?: number;
  sessionScore?: PracticeSessionScore;
  progressPct?: number;
  autoAdvance?: boolean;
  onAutoAdvanceChange?: (checked: boolean) => void;
  optionLines: string[];
  isJudgement: boolean;
  isMultiple: boolean;
  hasChoices: boolean;
  canPrev: boolean;
  canNext: boolean;
  hasMoreInQueue: boolean;
  submitting: boolean;
  explaining: boolean;
  currentUserAnswer: string;
  showCorrection: boolean;
  fixAnswer: string;
  fixExplanation: string;
  savingFix: boolean;
  linkedNodes?: PracticeGraphNodeInfo[];
  allGraphNodes?: PracticeGraphNodeInfo[];
  linkingNodeId?: number | null;
  onSelectSingle: (val: string) => void;
  onToggleMulti: (val: string) => void;
  onTextChange: (val: string) => void;
  onSubmit: () => void | Promise<void>;
  onNext: () => void;
  onPrev: () => void;
  onExplain: () => void | Promise<void>;
  onAskTutor: () => void;
  onToggleCorrection: () => void;
  onFixAnswerChange: (val: string) => void;
  onFixExplanationChange: (val: string) => void;
  onSaveFix: (e: FormEvent<HTMLFormElement>) => void | Promise<void>;
  onMarkPendingOnly: () => void | Promise<void>;
  onOpenGraphNode?: (node: PracticeGraphNodeInfo) => void;
  onLinkGraphNode?: (node: PracticeGraphNodeInfo) => void | Promise<void>;
}

export function PracticeQuestionCard({
  question: current,
  record,
  questionIndex = 0,
  queueLength = 1,
  sessionScore = { correct: 0, wrong: 0, answered: 0 },
  progressPct = 0,
  autoAdvance = false,
  onAutoAdvanceChange,
  optionLines,
  isJudgement,
  isMultiple,
  hasChoices,
  canPrev,
  canNext,
  hasMoreInQueue,
  submitting,
  explaining,
  currentUserAnswer,
  showCorrection,
  fixAnswer,
  fixExplanation,
  savingFix,
  linkedNodes = [],
  allGraphNodes = [],
  linkingNodeId = null,
  onSelectSingle,
  onToggleMulti,
  onTextChange,
  onSubmit,
  onNext,
  onPrev,
  onExplain,
  onAskTutor,
  onToggleCorrection,
  onFixAnswerChange,
  onFixExplanationChange,
  onSaveFix,
  onMarkPendingOnly,
  onOpenGraphNode,
  onLinkGraphNode,
}: PracticeQuestionCardProps) {
  const fixAnsId = useId();
  const fixExpId = useId();
  const textAnsId = useId();
  const autoAdvanceId = useId();
  const { singleAnswer, multiAnswers, textAnswer, submitted, aiExplain } = record;

  return (
    <div className="space-y-5 rounded-[20px] bg-app-card-tonal p-5 sm:p-6">
      <div className="space-y-2.5 border-b border-outline-variant/45 pb-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2.5 tnum">
            <span className="font-semibold text-on-surface">第 {questionIndex + 1} / {queueLength} 题</span>
            <span className="font-medium text-tertiary">对 {sessionScore.correct}</span>
            <span className="font-medium text-error">错 {sessionScore.wrong}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {onAutoAdvanceChange && (
              <div className="flex items-center gap-1.5">
                <Switch id={autoAdvanceId} size="sm" checked={autoAdvance} onCheckedChange={onAutoAdvanceChange} />
                <Label htmlFor={autoAdvanceId} className="cursor-pointer text-xs font-normal text-on-surface-variant">
                  答对自动下一题
                </Label>
              </div>
            )}
            <div className="flex items-center gap-1">
              {canPrev && (
                <Button type="button" size="sm" variant="text" className="h-8 px-2 text-xs sm:h-7" onClick={onPrev}>
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  上一题
                </Button>
              )}
              {!submitted && canNext && (
                <Button type="button" size="sm" variant="text" className="hidden h-7 px-2 text-xs sm:inline-flex" onClick={onNext}>
                  <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
                  跳过
                </Button>
              )}
            </div>
          </div>
        </div>
        <Progress value={progressPct} ariaLabel="本轮练习进度" size="sm" />
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Badge variant="primary">{getQuestionTypeLabel(current.questionType)}</Badge>
        <Badge variant="neutral">{current.folderName || '默认文件夹'}</Badge>
        {(current.wrongCount ?? 0) > 0 && <Badge variant="warning">曾错 {current.wrongCount} 次</Badge>}
        {current.isPendingCorrection && <Badge variant="warning">待修正</Badge>}
      </div>

      <h2 className="selectable-content text-[16px] font-semibold leading-[1.65] text-on-surface sm:text-[17px]">
        {current.question}
      </h2>

      {isJudgement ? (
        <div className="grid max-w-md grid-cols-2 gap-3">
          {['正确', '错误'].map((opt, idx) => {
            const selected = singleAnswer === opt;
            const isRight = Boolean(submitted && isOptionInAnswer(opt, opt, idx, submitted.correctAnswer));
            const isWrongPick = Boolean(submitted && selected && !submitted.isCorrect && !isRight);
            return (
              <button
                key={opt}
                type="button"
                disabled={Boolean(submitted)}
                onClick={() => onSelectSingle(opt)}
                className={cn(
                  'md-state-layer flex min-h-[54px] items-center justify-between rounded-[12px] px-4 py-3 text-sm font-medium transition-colors',
                  submitted
                    ? isRight
                      ? 'bg-tertiary-container text-on-tertiary-container ring-1 ring-tertiary'
                      : isWrongPick
                        ? 'bg-error-container text-on-error-container ring-1 ring-error'
                        : 'bg-app-canvas/70 text-on-surface-variant opacity-70'
                    : selected
                      ? 'bg-primary-container text-on-primary-container ring-1 ring-primary'
                      : 'bg-app-canvas text-on-surface hover:bg-surface-container-high',
                )}
              >
                <span className="flex items-center gap-2.5">
                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-app-card-tonal font-mono text-xs">
                    {idx + 1}
                  </span>
                  <span>{opt}</span>
                </span>
                {submitted && isRight && <CheckCircle2 className="h-4 w-4 text-tertiary" aria-hidden="true" />}
                {submitted && isWrongPick && <XCircle className="h-4 w-4 text-error" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      ) : hasChoices ? (
        <div className="space-y-2.5">
          {isMultiple && !submitted && <p className="text-xs text-on-surface-variant">多选题：可点选多个选项</p>}
          {optionLines.map((opt, idx) => {
            const stripped = stripOptionPrefix(opt);
            const letter = String.fromCharCode(65 + idx);
            const active = isMultiple ? multiAnswers.includes(stripped) : singleAnswer === stripped;
            const isRight = Boolean(submitted && isOptionInAnswer(opt, stripped, idx, submitted.correctAnswer));
            const isWrongPick = Boolean(submitted && active && !isRight);

            return (
              <button
                key={idx}
                type="button"
                disabled={Boolean(submitted)}
                onClick={() => (isMultiple ? onToggleMulti(stripped) : onSelectSingle(stripped))}
                className={cn(
                  'md-state-layer flex min-h-[54px] w-full items-center gap-3 rounded-[12px] px-4 py-3 text-left text-sm transition-colors',
                  submitted
                    ? isRight
                      ? 'bg-tertiary-container font-medium text-on-tertiary-container ring-1 ring-tertiary'
                      : isWrongPick
                        ? 'bg-error-container font-medium text-on-error-container ring-1 ring-error'
                        : 'bg-app-canvas/70 text-on-surface-variant opacity-70'
                    : active
                      ? 'bg-primary-container font-medium text-on-primary-container ring-1 ring-primary'
                      : 'bg-app-canvas text-on-surface hover:bg-surface-container-high',
                )}
              >
                <span
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold',
                    submitted && isRight
                      ? 'bg-tertiary text-on-tertiary'
                      : submitted && isWrongPick
                        ? 'bg-error text-on-error'
                        : active
                          ? 'bg-primary text-on-primary'
                          : 'bg-app-card-tonal text-on-surface-variant',
                  )}
                >
                  {letter}
                </span>
                <span className="selectable-content flex-1 leading-relaxed">{stripped}</span>
                {submitted && isRight && <CheckCircle2 className="h-4 w-4 shrink-0 text-tertiary" aria-hidden="true" />}
                {submitted && isWrongPick && <XCircle className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor={textAnsId}>你的答案（多空可用 ### 分隔）</Label>
          <Input
            id={textAnsId}
            disabled={Boolean(submitted)}
            placeholder="请输入你的答案..."
            value={textAnswer}
            onChange={(e) => onTextChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !submitted) {
                e.preventDefault();
                void onSubmit();
              }
            }}
          />
        </div>
      )}

      <div className="hidden flex-wrap items-center justify-between gap-2 border-t border-outline-variant/60 pt-4 md:flex">
        <div className="flex flex-wrap items-center gap-2">
          {!submitted ? (
            <Button type="button" size="sm" variant="filled" loading={submitting} disabled={!currentUserAnswer} onClick={onSubmit}>
              提交答案
            </Button>
          ) : (
            <Button type="button" size="sm" variant="filled" onClick={onNext}>
              {hasMoreInQueue ? '下一题' : '再来一批'}
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
          <Button type="button" size="sm" variant="tonal" loading={explaining} onClick={onExplain}>
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            AI 深度解析
          </Button>
          <Button type="button" size="sm" variant="text" onClick={onAskTutor}>
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            问助手
          </Button>
        </div>

        <Button type="button" size="sm" variant={showCorrection ? 'outlined' : 'text'} onClick={onToggleCorrection}>
          <Wrench className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
          {showCorrection ? '收起纠错' : '原地修正答案'}
        </Button>
      </div>

      {showCorrection && (
        <form onSubmit={onSaveFix} className="space-y-3 rounded-[12px] bg-warning-container/45 p-4 text-xs">
          <p className="font-semibold text-on-warning-container">原地修正参考答案（保存后即时生效）</p>
          <div className="space-y-1.5">
            <Label htmlFor={fixAnsId}>正确参考答案（多选用 ### 分隔）</Label>
            <Input id={fixAnsId} value={fixAnswer} onChange={(e) => onFixAnswerChange(e.target.value)} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={fixExpId}>题目解析（选填）</Label>
            <Textarea id={fixExpId} rows={2} value={fixExplanation} onChange={(e) => onFixExplanationChange(e.target.value)} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button type="button" size="sm" variant="text" disabled={savingFix || current.isPendingCorrection} onClick={onMarkPendingOnly}>
              <AlertTriangle className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
              {current.isPendingCorrection ? '已标为待修正' : '仅标为待修正'}
            </Button>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="text" onClick={onToggleCorrection}>取消</Button>
              <Button type="submit" size="sm" variant="filled" loading={savingFix} disabled={!fixAnswer.trim()}>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                保存修正
              </Button>
            </div>
          </div>
        </form>
      )}

      <PracticeResultPanel
        submitted={submitted}
        aiExplain={aiExplain}
        currentExplanation={current.explanation}
        linkedNodes={linkedNodes}
        allGraphNodes={allGraphNodes}
        linkingNodeId={linkingNodeId}
        onOpenGraphNode={onOpenGraphNode}
        onLinkGraphNode={onLinkGraphNode}
      />

      <div className="hidden items-center gap-1.5 pt-1 text-[11px] text-on-surface-variant md:flex">
        <Keyboard className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          快捷键：{isJudgement ? '1/T 正确 · 2/F 错误' : hasChoices ? 'A–F / 1–6 选答案' : '输入答案'} · Enter 提交/下一题 · ←/→ 切题 · E 呼出 AI 解析
        </span>
      </div>
    </div>
  );
}

export default PracticeQuestionCard;
