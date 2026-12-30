import { memo, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2, MessageSquare, RefreshCw, X, ZoomIn } from 'lucide-react';

function normalizeQuestionImageUrl(raw: string): string {
  const url = String(raw || '').trim();
  if (/^http:\/\/([^/]+\.)?(chaoxing\.com|ananas\.chaoxing\.com)(\/|$)/i.test(url)) {
    return url.replace(/^http:\/\//i, 'https://');
  }
  return url;
}
import { Badge, Button, Input, Textarea } from '../../components/ui';
import { cn } from '../../lib/utils';
import { QuizReanswerPanel } from './QuizReanswerPanel';
import type { QuizQuestion, ReanswerState } from './useQuizReanswer';

export interface SourceLabelMeta {
  text: string;
  variant: 'neutral' | 'primary' | 'success' | 'warning';
}

export interface QuizQuestionCardProps {
  question: QuizQuestion;
  displayIndex: number;
  currentAnswer: string;
  isModified: boolean;
  submitting?: boolean;
  reanswerState?: ReanswerState;
  onChangeAnswer: (qid: string, nextValue: string) => void;
  onReanswer?: (q: QuizQuestion) => void;
  onCancelReanswer?: (qid: string) => void;
  onAdoptCandidate?: (qid: string, answer: string) => void;
  onDismissCandidate?: (qid: string) => void;
  onGoConfigureKey?: () => void;
  onAskCopilot?: (q: QuizQuestion, displayIndex: number, currentAnswer: string) => void;
}

export const TYPE_LABELS: Record<string, string> = {
  single: '单选题',
  multiple: '多选题',
  judgement: '判断题',
  completion: '填空题',
  short: '简答题',
  shortanswer: '简答题',
  translation: '翻译题',
};

export const SOURCE_LABELS: Record<string, SourceLabelMeta> = {
  cache: { text: '本地缓存', variant: 'neutral' },
  local: { text: '本地 SQLite', variant: 'primary' },
  local_same: { text: '本地同题', variant: 'primary' },
  ocs: { text: '外部 OCS', variant: 'primary' },
  ai_batch: { text: 'AI 批量', variant: 'primary' },
  ai_vision: { text: 'AI 视觉', variant: 'primary' },
  ai: { text: 'AI 答题', variant: 'primary' },
  tiku: { text: '题库命中', variant: 'primary' },
  manual: { text: '已修改', variant: 'success' },
  random: { text: '随机填充', variant: 'warning' },
};

export function toggleMultipleLetter(current: string, letter: string): string {
  const set = new Set(String(current || '').toUpperCase().replace(/[^A-Z]/g, '').split(''));
  if (set.has(letter)) set.delete(letter);
  else set.add(letter);
  return [...set].sort().join('');
}

export const QuizQuestionCard = memo(function QuizQuestionCard({
  question,
  displayIndex,
  currentAnswer,
  isModified,
  submitting = false,
  reanswerState,
  onChangeAnswer,
  onReanswer,
  onCancelReanswer,
  onAdoptCandidate,
  onDismissCandidate,
  onGoConfigureKey,
  onAskCopilot,
}: QuizQuestionCardProps) {
  const q = question;
  const typeLabel = (q.type && TYPE_LABELS[q.type]) || q.type || '题目';
  const sourceInfo = isModified
    ? SOURCE_LABELS.manual
    : ((q.source && SOURCE_LABELS[q.source]) || (q.is_random ? SOURCE_LABELS.random : SOURCE_LABELS.tiku));
  const options = Array.isArray(q.options) ? q.options : [];
  const blankCount = Number(q.blank_count) || 1;
  const isReanswering = reanswerState?.status === 'loading';
  const [zoomedImg, setZoomedImg] = useState<string | null>(null);

  useEffect(() => {
    if (!zoomedImg) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomedImg(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [zoomedImg]);

  return (
    <article
      id={`quiz-review-q-${q.id}`}
      data-question-id={q.id}
      className={cn(
        'space-y-3 rounded-[16px] p-4',
        q.is_random && !isModified
          ? 'bg-warning-container/40 ring-1 ring-[var(--md-sys-color-warning)]/35'
          : 'bg-app-canvas',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-on-surface-variant tnum">第 {displayIndex} 题</span>
          <Badge variant="neutral" size="sm">{typeLabel}</Badge>
          <Badge variant={sourceInfo.variant} size="sm">
            {q.is_random && !isModified && <AlertTriangle className="h-3 w-3" aria-hidden="true" />}
            {sourceInfo.text}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="text"
            size="sm"
            disabled={submitting || isReanswering}
            onClick={() => onReanswer?.(q)}
            className="h-7 px-2.5 text-xs"
          >
            {isReanswering
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
            AI 重答
          </Button>
          <Button
            type="button"
            variant="text"
            size="sm"
            disabled={submitting}
            onClick={() => onAskCopilot?.(q, displayIndex, currentAnswer)}
            className="h-7 px-2.5 text-xs"
          >
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            问 AI 助手
          </Button>
        </div>
      </div>

      <p className="selectable-content whitespace-pre-wrap break-words text-sm leading-relaxed text-on-surface">
        {q.title}
      </p>

      {Array.isArray(q.images) && q.images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {q.images.map((rawSrc, idx) => {
            const src = normalizeQuestionImageUrl(rawSrc);
            return (
              <button
                key={`${q.id}-img-${idx}`}
                type="button"
                onClick={() => setZoomedImg(src)}
                aria-label={`放大查看第 ${displayIndex} 题配图 ${idx + 1}`}
                className="group relative overflow-hidden rounded-[10px] border border-outline-variant/60 bg-surface-container-low focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <img
                  src={src}
                  alt={`第 ${displayIndex} 题配图 ${idx + 1}`}
                  className="max-h-32 object-contain"
                />
                <span className="pointer-events-none absolute bottom-1 right-1 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white opacity-85 transition-opacity group-hover:opacity-100">
                  <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {zoomedImg && typeof document !== 'undefined' && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label="放大查看题目配图"
          className="fixed inset-0 z-[72] flex items-center justify-center bg-black/85 p-4"
        >
          <button
            type="button"
            aria-label="关闭背景遮罩"
            onClick={() => setZoomedImg(null)}
            className="absolute inset-0 h-full w-full cursor-default bg-transparent"
          />
          <button
            type="button"
            aria-label="关闭大图预览"
            onClick={() => setZoomedImg(null)}
            className="absolute right-4 top-4 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
          <img
            src={zoomedImg}
            alt={`第 ${displayIndex} 题放大配图`}
            className="relative z-10 max-h-[88dvh] max-w-[94vw] rounded-[12px] object-contain"
          />
        </div>,
        document.body,
      )}

      {q.type === 'single' && options.length > 0 ? (
        <div className="space-y-1.5" role="radiogroup" aria-label={`第 ${displayIndex} 题答案`}>
          {options.map((opt) => {
            const label = opt.label || opt.text || '';
            const selected = String(currentAnswer).toUpperCase() === String(label).toUpperCase();
            return (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={submitting}
                onClick={() => onChangeAnswer(q.id, label)}
                className={cn(
                  'md-state-layer flex min-h-[48px] w-full items-center gap-2.5 rounded-[12px] px-3 py-2.5 text-left text-[13.5px] transition-colors',
                  selected ? 'bg-secondary-container font-medium text-on-secondary-container' : 'bg-surface-container text-on-surface-variant hover:text-on-surface',
                )}
              >
                <span className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold', selected ? 'bg-primary text-on-primary' : 'bg-surface-container-highest text-on-surface-variant')}>
                  {opt.label || '·'}
                </span>
                <span className="selectable-content min-w-0 break-words">{opt.text}</span>
              </button>
            );
          })}
        </div>
      ) : q.type === 'multiple' && options.length > 0 ? (
        <div className="space-y-1.5" role="group" aria-label={`第 ${displayIndex} 题多选答案`}>
          {options.map((opt) => {
            const label = String(opt.label || '').toUpperCase();
            const selected = String(currentAnswer).toUpperCase().includes(label) && label !== '';
            return (
              <button
                key={label || opt.text}
                type="button"
                role="checkbox"
                aria-checked={selected}
                disabled={submitting}
                onClick={() => onChangeAnswer(q.id, toggleMultipleLetter(currentAnswer, label))}
                className={cn(
                  'md-state-layer flex min-h-[48px] w-full items-center gap-2.5 rounded-[12px] px-3 py-2.5 text-left text-[13.5px] transition-colors',
                  selected ? 'bg-secondary-container font-medium text-on-secondary-container' : 'bg-surface-container text-on-surface-variant hover:text-on-surface',
                )}
              >
                <span className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-xs font-semibold', selected ? 'bg-primary text-on-primary' : 'bg-surface-container-highest text-on-surface-variant')}>
                  {opt.label || '·'}
                </span>
                <span className="selectable-content min-w-0 break-words">{opt.text}</span>
              </button>
            );
          })}
        </div>
      ) : q.type === 'judgement' ? (
        <div className="flex gap-2.5" role="radiogroup" aria-label={`第 ${displayIndex} 题判断答案`}>
          {[{ value: 'true', text: '正确' }, { value: 'false', text: '错误' }].map((choice) => {
            const selected = String(currentAnswer).toLowerCase() === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={submitting}
                onClick={() => onChangeAnswer(q.id, choice.value)}
                className={cn(
                  'md-state-layer min-h-[48px] flex-1 rounded-full px-4 py-2 text-sm font-medium transition-colors',
                  selected ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-container text-on-surface-variant hover:text-on-surface',
                )}
              >
                {choice.text}
              </button>
            );
          })}
        </div>
      ) : blankCount > 1 ? (
        <div className="space-y-2" role="group" aria-label={`第 ${displayIndex} 题多空填空`}>
          {Array.from({ length: blankCount }).map((_, blankIdx) => {
            const parts = String(currentAnswer || '').split('###');
            const blankValue = parts[blankIdx] ?? '';
            return (
              <div key={blankIdx} className="flex items-center gap-2.5">
                <span className="w-12 shrink-0 text-xs font-medium text-on-surface-variant tnum">第 {blankIdx + 1} 空</span>
                <Input
                  aria-label={`第 ${displayIndex} 题第 ${blankIdx + 1} 空答案`}
                  disabled={submitting}
                  value={blankValue}
                  placeholder={`请输入第 ${blankIdx + 1} 空答案`}
                  enterKeyHint={blankIdx < blankCount - 1 ? 'next' : 'done'}
                  onChange={(e) => {
                    const nextParts = Array.from({ length: blankCount }, (__, idx) => (idx === blankIdx ? e.target.value : (parts[idx] ?? '')));
                    onChangeAnswer(q.id, nextParts.join('###'));
                  }}
                />
              </div>
            );
          })}
          <p className="text-[11px] text-on-surface-variant">
            共 {blankCount} 个空，系统将在提交时自动规范拼接，无需手动输入分隔符。
          </p>
        </div>
      ) : (
        <Textarea
          aria-label={`第 ${displayIndex} 题答案`}
          rows={q.type === 'short' || q.type === 'shortanswer' ? 3 : 2}
          disabled={submitting}
          value={currentAnswer}
          onChange={(e) => onChangeAnswer(q.id, e.target.value)}
          placeholder="请输入答案"
        />
      )}

      <QuizReanswerPanel
        question={q}
        reanswerState={reanswerState}
        onRetry={onReanswer}
        onCancel={onCancelReanswer}
        onAdopt={onAdoptCandidate}
        onDismiss={onDismissCandidate}
        onGoConfigureKey={onGoConfigureKey}
      />
    </article>
  );
});

export default QuizQuestionCard;
