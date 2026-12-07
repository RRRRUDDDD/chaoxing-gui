import { useMemo, useState } from 'react';
import Button from './ui/Button';
import {
  CheckCircle2,
  ClipboardCheck,
  AlertTriangle,
  Loader2,
  Save,
  SkipForward,
  X,
} from 'lucide-react';

const TYPE_LABELS = {
  single: '单选题',
  multiple: '多选题',
  judgement: '判断题',
  completion: '填空题',
  short: '简答题',
  shortanswer: '简答题',
  translation: '翻译题',
};

const SOURCE_LABELS = {
  cache: { text: '本地缓存', cls: 'bg-soft text-body' },
  local: { text: '本地 SQLite', cls: 'bg-brand-soft text-brand' },
  local_same: { text: '本地同题', cls: 'bg-brand-soft text-brand' },
  ocs: { text: '外部 OCS', cls: 'bg-brand-soft text-brand' },
  ai_batch: { text: 'AI 批量', cls: 'bg-brand-soft text-brand' },
  ai_vision: { text: 'AI 视觉', cls: 'bg-brand-soft text-brand' },
  ai: { text: 'AI 答题', cls: 'bg-brand-soft text-brand' },
  tiku: { text: '题库命中', cls: 'bg-brand-soft text-brand' },
  manual: { text: '已修改', cls: 'bg-success/10 text-success-ink' },
  random: { text: '随机填充', cls: 'bg-warning/15 text-warning-ink' },
};

function toggleMultipleLetter(current, letter) {
  const set = new Set(String(current || '').toUpperCase().replace(/[^A-Z]/g, '').split(''));
  if (set.has(letter)) set.delete(letter);
  else set.add(letter);
  return [...set].sort().join('');
}

const QuizReviewDrawer = ({
  review,
  submitting = false,
  error = '',
  onSubmitDecision,
  onMinimize,
}) => {
  const questions = useMemo(() => (Array.isArray(review?.questions) ? review.questions : []), [review]);
  const [edits, setEdits] = useState({});
  const [saveCorrections, setSaveCorrections] = useState(true);

  const editedCount = useMemo(
    () => questions.filter((q) => Object.hasOwn(edits, q.id) && edits[q.id] !== q.answer).length,
    [questions, edits],
  );

  const setQuestionAnswer = (qid, nextValue) => {
    setEdits((prev) => ({ ...prev, [qid]: nextValue }));
  };

  const buildEditedPayload = () => {
    const out = {};
    for (const q of questions) {
      if (Object.hasOwn(edits, q.id) && edits[q.id] !== q.answer) {
        out[q.id] = edits[q.id];
      }
    }
    return out;
  };

  const triggerAction = (action) => {
    if (submitting || !onSubmitDecision) return;
    onSubmitDecision({
      action,
      editedAnswers: buildEditedPayload(),
      saveCorrections: action !== 'skip' && saveCorrections && editedCount > 0,
    });
  };

  const drawerTitle = review?.kind === 'homework' ? '独立作业人工核验' : '章节测验人工核验';

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-ink/35 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label={drawerTitle}
    >
      <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl border-l border-line">
        {/* 顶栏 */}
        <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ClipboardCheck className="h-4.5 w-4.5 shrink-0 text-brand" aria-hidden="true" />
              <h2 className="truncate text-base font-semibold text-ink">{drawerTitle}</h2>
              <span className="rounded-full bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand tnum">
                覆盖率 {review?.cover_rate ?? 0}%
              </span>
            </div>
            <p className="mt-1 truncate text-xs text-faint">
              {review?.course_name || '未知课程'}
              {review?.chapter_name ? ` · ${review.chapter_name}` : ''}
              {review?.quiz_title ? ` · ${review.quiz_title}` : ''}
            </p>
            <p className="mt-0.5 text-xs text-body tnum">
              题库命中 {review?.found_answers ?? 0} / {review?.total_questions ?? questions.length} 题
              {editedCount > 0 && (
                <span className="ml-2 font-medium text-brand">· 已手动修改 {editedCount} 题</span>
              )}
            </p>
          </div>
          {onMinimize && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              onClick={onMinimize}
              aria-label="暂时收起核验抽屉"
              title="暂时收起（任务将继续等待）"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          )}
        </div>

        {/* 逐题核验列表 */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {questions.map((q, index) => {
            const currentAnswer = Object.hasOwn(edits, q.id) ? edits[q.id] : (q.answer || '');
            const isModified = Object.hasOwn(edits, q.id) && edits[q.id] !== (q.answer || '');
            const typeLabel = TYPE_LABELS[q.type] || q.type || '题目';
            const sourceInfo = isModified
              ? SOURCE_LABELS.manual
              : (SOURCE_LABELS[q.source] || (q.is_random ? SOURCE_LABELS.random : SOURCE_LABELS.tiku));
            const options = Array.isArray(q.options) ? q.options : [];

            return (
              <article
                key={q.id}
                className={`rounded-xl border p-4 space-y-3 ${
                  q.is_random && !isModified ? 'border-warning/40 bg-warning/5' : 'border-line bg-white'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-faint tnum">第 {index + 1} 题</span>
                    <span className="rounded bg-soft px-1.5 py-0.5 text-[11px] font-medium text-body">
                      {typeLabel}
                    </span>
                  </div>
                  <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${sourceInfo.cls}`}>
                    {q.is_random && !isModified && <AlertTriangle className="h-3 w-3" aria-hidden="true" />}
                    {sourceInfo.text}
                  </span>
                </div>

                <p className="text-sm leading-relaxed text-ink whitespace-pre-wrap break-words">
                  {q.title}
                </p>

                {q.type === 'single' && options.length > 0 ? (
                  <div className="space-y-1.5" role="radiogroup" aria-label={`第 ${index + 1} 题答案`}>
                    {options.map((opt) => {
                      const label = opt.label || opt.text;
                      const selected = String(currentAnswer).toUpperCase() === String(label).toUpperCase();
                      return (
                        <button
                          key={label}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={submitting}
                          onClick={() => setQuestionAnswer(q.id, label)}
                          className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors ${
                            selected
                              ? 'border-brand bg-brand-soft/60 font-medium text-ink'
                              : 'border-line bg-white text-body hover:bg-soft/60'
                          }`}
                        >
                          <span className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                            selected ? 'bg-brand text-white' : 'bg-soft text-faint'
                          }`}>
                            {opt.label || '·'}
                          </span>
                          <span className="min-w-0 break-words">{opt.text}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : q.type === 'multiple' && options.length > 0 ? (
                  <div className="space-y-1.5" role="group" aria-label={`第 ${index + 1} 题多选答案`}>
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
                          onClick={() => setQuestionAnswer(q.id, toggleMultipleLetter(currentAnswer, label))}
                          className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left text-[13px] transition-colors ${
                            selected
                              ? 'border-brand bg-brand-soft/60 font-medium text-ink'
                              : 'border-line bg-white text-body hover:bg-soft/60'
                          }`}
                        >
                          <span className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-xs font-semibold ${
                            selected ? 'bg-brand text-white' : 'bg-soft text-faint'
                          }`}>
                            {opt.label || '·'}
                          </span>
                          <span className="min-w-0 break-words">{opt.text}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : q.type === 'judgement' ? (
                  <div className="flex gap-2.5" role="radiogroup" aria-label={`第 ${index + 1} 题判断答案`}>
                    {[
                      { value: 'true', text: '正确' },
                      { value: 'false', text: '错误' },
                    ].map((choice) => {
                      const selected = String(currentAnswer).toLowerCase() === choice.value;
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={submitting}
                          onClick={() => setQuestionAnswer(q.id, choice.value)}
                          className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                            selected
                              ? 'border-brand bg-brand-soft/60 text-brand'
                              : 'border-line bg-white text-body hover:bg-soft/60'
                          }`}
                        >
                          {choice.text}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="space-y-1">
                    <textarea
                      aria-label={`第 ${index + 1} 题答案`}
                      rows={q.type === 'short' || q.type === 'shortanswer' ? 3 : 2}
                      disabled={submitting}
                      value={currentAnswer}
                      onChange={(e) => setQuestionAnswer(q.id, e.target.value)}
                      placeholder={q.blank_count > 1 ? `共 ${q.blank_count} 个空，请使用 ### 分隔` : '请输入答案'}
                      className="flex w-full rounded-lg border border-line bg-white px-3 py-2 text-xs text-ink placeholder:text-faint focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
                    />
                    {q.blank_count > 1 && (
                      <p className="text-[11px] text-faint">本题共 {q.blank_count} 个空，请使用 ### 分隔各空答案。</p>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>

        {/* 底栏决策操作 */}
        <div className="border-t border-line bg-soft/40 px-5 py-4 space-y-3">
          {error && (
            <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
          <label htmlFor="quiz-review-save-corrections" className="flex cursor-pointer items-center gap-2 text-xs font-medium text-body">
            <input
              id="quiz-review-save-corrections"
              type="checkbox"
              className="h-4 w-4 accent-brand"
              checked={saveCorrections}
              disabled={submitting}
              onChange={(e) => setSaveCorrections(e.target.checked)}
            />
            将手动修改后的答案回写本地 SQLite 纠错表
          </label>
          <div className="flex flex-wrap items-center justify-end gap-2.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={submitting}
              onClick={() => triggerAction('skip')}
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              跳过
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting}
              onClick={() => triggerAction('save_only')}
            >
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              仅保存
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={submitting}
              onClick={() => triggerAction('submit')}
            >
              {submitting
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
              确认提交
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default QuizReviewDrawer;
