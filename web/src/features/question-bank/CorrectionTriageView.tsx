import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  MessageSquare,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { Badge, Button, Input, Label, Progress, Textarea } from '../../components/ui';
import { useKeyboardShortcut } from '../../hooks';
import {
  getQuestionTypeLabel,
  type QuestionBankAskTutorPayload,
  type QuestionBankItem,
  type QuestionBankToastType,
} from './questionBankConstants';

interface VerifySuggestion {
  answer: string;
  modelName: string;
  elapsedMs: number;
  reasoning: string;
  searchCount: number;
}

interface VerifyQueryResult {
  answer?: string;
  modelName?: string;
  model?: string;
  elapsedMs?: number;
  responseTimeMs?: number;
  reasoning?: string;
  explanation?: string;
  searchResults?: unknown[];
}

interface TriageQuestionCardProps {
  current: QuestionBankItem;
  safeIndex: number;
  totalCount: number;
  onResolved?: (questionId: number) => void | Promise<void>;
  onSkip: () => void;
  onExit?: () => void;
  onAskTutor?: (payload: QuestionBankAskTutorPayload) => void;
  onNotify?: (message: string, type?: QuestionBankToastType) => void;
}

function TriageQuestionCard({
  current,
  safeIndex,
  totalCount,
  onResolved,
  onSkip,
  onExit,
  onAskTutor,
  onNotify,
}: TriageQuestionCardProps) {
  const [verifying, setVerifying] = useState(false);
  const [suggestion, setSuggestion] = useState<VerifySuggestion | null>(null);
  const [verifyError, setVerifyError] = useState('');
  const [manualAnswer, setManualAnswer] = useState(current.answer || '');
  const [manualExplanation, setManualExplanation] = useState(current.explanation || '');
  const [saving, setSaving] = useState(false);

  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const manualAnsId = useId();
  const manualExpId = useId();

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  const handleRunVerify = useCallback(async () => {
    if (verifying) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setVerifying(true);
    setVerifyError('');
    try {
      const res = (await aiApi.runQuery(
        { title: current.question, options: current.options || '', type: current.questionType || 'single', allowLocal: false, allowAi: true },
        { signal: controller.signal },
      )) as VerifyQueryResult | null;
      if (controller.signal.aborted) return;
      const suggestedAns = String(res?.answer || '').trim();
      setSuggestion({
        answer: suggestedAns,
        modelName: res?.modelName || res?.model || '',
        elapsedMs: res?.elapsedMs || res?.responseTimeMs || 0,
        reasoning: res?.reasoning || res?.explanation || '',
        searchCount: Array.isArray(res?.searchResults) ? res.searchResults.length : 0,
      });
      if (!suggestedAns) setVerifyError('AI 未返回有效候选答案，请手动输入修正');
    } catch (err) {
      const e = err as { name?: string; message?: string } | null | undefined;
      if (controller.signal.aborted || e?.name === 'AbortError' || e?.name === 'CanceledError') return;
      setVerifyError(e?.message || 'AI 联网复核失败，请检查模型配置后重试');
    } finally {
      if (!controller.signal.aborted) setVerifying(false);
    }
  }, [current, verifying]);

  const submitCorrection = useCallback(async (answerText: string, explanationText: string, toastText: string) => {
    if (!answerText.trim() || saving) return;
    setSaving(true);
    try {
      await aiApi.setCorrection({
        id: current.id,
        pending: false,
        answer: answerText.trim(),
        explanation: explanationText?.trim() || undefined,
      });
      onNotify?.(toastText, 'success');
      await onResolved?.(current.id);
    } catch (err) {
      const e = err as { message?: string } | null | undefined;
      setVerifyError(e?.message || '保存修正失败');
    } finally {
      setSaving(false);
    }
  }, [current.id, saving, onNotify, onResolved]);

  const handleAcceptSuggestion = useCallback(() => {
    if (!suggestion?.answer) return;
    void submitCorrection(suggestion.answer, suggestion.reasoning || manualExplanation, '已采纳 AI 建议并解除待修正状态');
  }, [suggestion, manualExplanation, submitCorrection]);

  useKeyboardShortcut('a', () => handleAcceptSuggestion(), { enabled: Boolean(suggestion?.answer && !saving) });
  useKeyboardShortcut('e', () => manualInputRef.current?.focus(), { enabled: true });
  useKeyboardShortcut('ArrowRight', () => onSkip(), { enabled: totalCount > 1 });

  const optionLines = String(current.options || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const progressValue = Math.round(((safeIndex + 1) / totalCount) * 100);

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] bg-app-card-tonal px-4 py-2.5">
        <div className="flex items-center gap-3">
          <Button type="button" size="sm" variant="text" onClick={onExit}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            返回列表
          </Button>
          <span className="text-sm font-semibold text-on-surface tnum">
            逐题核对 · 第 {safeIndex + 1} / {totalCount} 题
          </span>
        </div>
        <div className="hidden items-center gap-2 text-xs text-on-surface-variant sm:flex">
          <span className="kbd-chip">A</span><span>采纳建议</span>
          <span className="kbd-chip">E</span><span>原地速改</span>
          <span className="kbd-chip">→</span><span>跳过</span>
        </div>
      </div>

      <Progress value={progressValue} ariaLabel="逐题核对进度" size="sm" />

      <article className="space-y-5 rounded-[16px] bg-app-card-tonal p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="primary">{getQuestionTypeLabel(current.questionType)}</Badge>
            <Badge variant="neutral">{current.folderName || '默认文件夹'}</Badge>
            <Badge variant="warning">待修正</Badge>
          </div>
          <Button
            type="button"
            size="sm"
            variant="text"
            onClick={() => onAskTutor?.({
              id: `bank-triage-${current.id}`,
              type: 'question',
              label: `核对题目 · ${current.question.slice(0, 16)}`,
              prompt: `请核验这道待修正题目并给出正确标准答案：\n题目：${current.question}${current.options ? `\n选项：\n${current.options}` : ''}\n当前旧答案：${current.answer}`,
            })}
          >
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            问助手
          </Button>
        </div>

        <p className="selectable-content text-[16px] font-medium leading-[1.65] text-on-surface">
          {current.question}
        </p>

        {optionLines.length > 0 && (
          <div className="selectable-content grid gap-1.5 rounded-[12px] bg-app-canvas p-3.5 text-sm text-on-surface-variant sm:grid-cols-2">
            {optionLines.map((line, idx) => <p key={idx} className="leading-relaxed">{line}</p>)}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] bg-warning-container/70 px-4 py-3 text-sm text-on-warning-container">
          <div className="min-w-0">
            <span className="mr-2 text-xs font-semibold">当前旧答案</span>
            <span className="selectable-content font-medium">{current.answer || '（空）'}</span>
          </div>
          <Button type="button" size="sm" variant="tonal" disabled={verifying} onClick={() => void handleRunVerify()}>
            {verifying ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
            {verifying ? 'AI 复核中...' : 'AI 联网复核'}
          </Button>
        </div>

        {verifyError && (
          <div role="alert" className="rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs text-on-error-container">
            {verifyError}
          </div>
        )}

        {suggestion && (
          <div className="space-y-3 rounded-[12px] bg-app-canvas p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-primary">AI 复核建议</span>
                {suggestion.modelName && <Badge variant="neutral" size="sm">{suggestion.modelName}</Badge>}
                {suggestion.searchCount > 0 && <Badge variant="neutral" size="sm">联网 {suggestion.searchCount} 条</Badge>}
              </div>
              {suggestion.elapsedMs > 0 && (
                <span className="text-[11px] text-on-surface-variant tnum">{(suggestion.elapsedMs / 1000).toFixed(1)}s</span>
              )}
            </div>
            <p className="selectable-content rounded-[12px] bg-tertiary-container/60 px-3.5 py-2.5 text-sm font-semibold text-on-tertiary-container">
              {suggestion.answer || '未生成有效答案'}
            </p>
            {suggestion.reasoning && (
              <details className="text-xs text-on-surface-variant">
                <summary className="cursor-pointer font-medium text-on-surface">查看推理依据</summary>
                <p className="selectable-content mt-2 whitespace-pre-wrap leading-relaxed">{suggestion.reasoning}</p>
              </details>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button type="button" size="sm" variant="filled" disabled={saving || !suggestion.answer} onClick={handleAcceptSuggestion}>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                采纳建议并解除待修正
              </Button>
              <Button type="button" size="sm" variant="outlined" onClick={() => { setManualAnswer(suggestion.answer || ''); manualInputRef.current?.focus(); }}>
                填入下方微调
              </Button>
            </div>
          </div>
        )}

        <form onSubmit={(e) => { e.preventDefault(); void submitCorrection(manualAnswer, manualExplanation, '已保存手动修正并解除待修正状态'); }} className="space-y-3 border-t border-outline-variant/60 pt-4">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-on-surface">
            <Wrench className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>原地速改答案</span>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={manualAnsId}>修正后的标准答案（多选/多空使用 ### 分隔）</Label>
            <Input id={manualAnsId} ref={manualInputRef} value={manualAnswer} onChange={(e) => setManualAnswer(e.target.value)} placeholder="输入正确标准答案..." required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={manualExpId}>补充解析（选填）</Label>
            <Textarea id={manualExpId} rows={2} value={manualExplanation} onChange={(e) => setManualExplanation(e.target.value)} placeholder="记录考点或修正原因..." />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button type="button" size="sm" variant="text" disabled={totalCount <= 1} onClick={onSkip}>
              跳过本题
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            <Button type="submit" size="sm" variant="filled" loading={saving} disabled={!manualAnswer.trim()}>
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              保存修正并解除待修正
            </Button>
          </div>
        </form>
      </article>
    </div>
  );
}

export interface CorrectionTriageViewProps {
  questions?: QuestionBankItem[];
  onResolved?: (questionId?: number) => void | Promise<void>;
  onExit?: () => void;
  onAskTutor?: (payload: QuestionBankAskTutorPayload) => void;
  onNotify?: (message: string, type?: QuestionBankToastType) => void;
}

export function CorrectionTriageView({ questions = [], onResolved, onExit, onAskTutor, onNotify }: CorrectionTriageViewProps) {
  const [index, setIndex] = useState(0);
  const safeIndex = questions.length > 0 ? Math.min(index, questions.length - 1) : 0;
  const current = questions[safeIndex] || null;

  if (!current) {
    return (
      <div className="flex flex-col items-center justify-center rounded-[16px] bg-app-card-tonal px-6 py-16 text-center">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-[16px] bg-tertiary-container text-on-tertiary-container">
          <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
        </div>
        <h3 className="text-base font-semibold text-on-surface">待修正队列已全部清空</h3>
        <p className="mt-1 text-sm text-on-surface-variant">所有存疑题目均已核对完成。</p>
        <Button type="button" variant="tonal" className="mt-5" onClick={onExit}>
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          返回题库列表
        </Button>
      </div>
    );
  }

  return (
    <TriageQuestionCard
      key={current.id}
      current={current}
      safeIndex={safeIndex}
      totalCount={questions.length}
      onResolved={onResolved}
      onSkip={() => { if (questions.length > 1) setIndex((prev) => (prev + 1) % questions.length); }}
      onExit={onExit}
      onAskTutor={onAskTutor}
      onNotify={onNotify}
    />
  );
}

export default CorrectionTriageView;
