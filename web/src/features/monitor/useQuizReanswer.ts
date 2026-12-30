import { useCallback, useEffect, useRef, useState } from 'react';
import { aiApi } from '../../api/aiApi';

export interface QuizOption {
  label?: string;
  text?: string;
}

export interface QuizQuestion {
  id: string;
  title?: string;
  type?: string;
  options?: QuizOption[];
  images?: string[];
  answer?: string;
  source?: string;
  is_random?: boolean;
  blank_count?: number;
}

export type ReanswerState =
  | { status: 'loading' }
  | { status: 'no_key' }
  | { status: 'error'; error: string }
  | {
    status: 'ready';
    answer: string;
    model: string;
    elapsedMs: number;
    reasoning: string;
  };

export interface UseQuizReanswerReturn {
  reanswers: Record<string, ReanswerState>;
  abortAll: () => void;
  clearLoadingStates: () => void;
  cancelOne: (qid: string) => void;
  dismissOne: (qid: string) => void;
  triggerOne: (q: QuizQuestion) => Promise<void>;
}

interface AiQueryResultLike {
  answer?: string;
  finalAnswer?: string;
  elapsedMs?: number;
  durationMs?: number;
  modelName?: string;
  model?: string;
  provider?: string;
  reasoning?: string;
  explanation?: string;
}

interface ReanswerErrorLike {
  cancelled?: boolean;
  name?: string;
  code?: string;
  message?: string;
  response?: {
    data?: {
      msg?: string;
    };
  };
}

const NO_KEY_PATTERN = /api\s*key|未配置|没有可用.*模型|no.*key|missing.*key/i;

export function formatOptionsForQuery(options?: QuizOption[] | null): string {
  if (!Array.isArray(options) || options.length === 0) return '';
  return options
    .map((opt) => (opt.label ? `${opt.label}. ${opt.text ?? ''}` : String(opt.text ?? '')))
    .filter(Boolean)
    .join('\n');
}

function isAbortError(error: unknown): boolean {
  const err = error as ReanswerErrorLike | null | undefined;
  return Boolean(
    err?.cancelled
    || err?.name === 'AbortError'
    || err?.name === 'CanceledError'
    || err?.code === 'ERR_CANCELED',
  );
}

/**
 * Per-question AI re-answer controller enforcing md3-03 §4.1 boundary contracts:
 * 1. Missing API key -> inline guidance preserving draft
 * 2. Full context pass-through (title/options/type/images, allowLocal: false, allowAi: true)
 * 3. Lifecycle abort() on sheet close / minimize / submit / unmount
 * 4. Candidate preview without silently overwriting manual edits
 */
export function useQuizReanswer(open: boolean): UseQuizReanswerReturn {
  const [reanswers, setReanswers] = useState<Record<string, ReanswerState>>({});
  const controllersRef = useRef<Map<string, AbortController>>(new Map());

  const abortAll = useCallback(() => {
    for (const controller of controllersRef.current.values()) {
      controller.abort();
    }
    controllersRef.current.clear();
  }, []);

  useEffect(() => () => {
    abortAll();
  }, [abortAll]);

  useEffect(() => {
    if (!open) abortAll();
  }, [open, abortAll]);

  const clearLoadingStates = useCallback(() => {
    setReanswers((prev) => {
      const next = { ...prev };
      for (const [qid, item] of Object.entries(next)) {
        if (item?.status === 'loading') delete next[qid];
      }
      return next;
    });
  }, []);

  const cancelOne = useCallback((qid: string) => {
    const existing = controllersRef.current.get(qid);
    if (existing) {
      existing.abort();
      controllersRef.current.delete(qid);
    }
    setReanswers((prev) => {
      const next = { ...prev };
      delete next[qid];
      return next;
    });
  }, []);

  const dismissOne = useCallback((qid: string) => {
    setReanswers((prev) => {
      const next = { ...prev };
      delete next[qid];
      return next;
    });
  }, []);

  const triggerOne = useCallback(async (q: QuizQuestion) => {
    const prevCtrl = controllersRef.current.get(q.id);
    if (prevCtrl) prevCtrl.abort();

    const controller = new AbortController();
    controllersRef.current.set(q.id, controller);
    const startedAt = Date.now();

    setReanswers((prev) => ({ ...prev, [q.id]: { status: 'loading' } }));

    try {
      const res = await aiApi.runQuery(
        {
          title: q.title || '',
          options: formatOptionsForQuery(q.options),
          type: q.type || '',
          images: Array.isArray(q.images) ? q.images : [],
          allowLocal: false,
          allowAi: true,
        },
        { signal: controller.signal },
      ) as AiQueryResultLike | null | undefined;

      if (controller.signal.aborted || controllersRef.current.get(q.id) !== controller) return;

      const candidateAnswer = String(res?.answer ?? res?.finalAnswer ?? '').trim();
      const rawElapsed = res?.elapsedMs ?? res?.durationMs;
      const elapsedMs = rawElapsed !== undefined && Number.isFinite(Number(rawElapsed))
        ? Number(rawElapsed)
        : Date.now() - startedAt;

      setReanswers((prev) => ({
        ...prev,
        [q.id]: {
          status: 'ready',
          answer: candidateAnswer,
          model: res?.modelName || res?.model || res?.provider || 'AI 模型',
          elapsedMs,
          reasoning: res?.reasoning || res?.explanation || '',
        },
      }));
    } catch (error: unknown) {
      if (isAbortError(error) || controller.signal.aborted || controllersRef.current.get(q.id) !== controller) {
        return;
      }
      const err = error as ReanswerErrorLike | null | undefined;
      const message = err?.response?.data?.msg || err?.message || 'AI 重答失败，请稍后重试';
      if (err?.code === 'NO_API_KEY' || NO_KEY_PATTERN.test(message)) {
        setReanswers((prev) => ({ ...prev, [q.id]: { status: 'no_key' } }));
      } else {
        setReanswers((prev) => ({ ...prev, [q.id]: { status: 'error', error: message } }));
      }
    } finally {
      if (controllersRef.current.get(q.id) === controller) {
        controllersRef.current.delete(q.id);
      }
    }
  }, []);

  return {
    reanswers,
    abortAll,
    clearLoadingStates,
    cancelOne,
    dismissOne,
    triggerOne,
  };
}

export default useQuizReanswer;
