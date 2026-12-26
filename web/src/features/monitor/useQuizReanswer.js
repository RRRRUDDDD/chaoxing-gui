import { useCallback, useEffect, useRef, useState } from 'react';
import { aiApi } from '../../api/aiApi';

const NO_KEY_PATTERN = /api\s*key|未配置|没有可用.*模型|no.*key|missing.*key/i;

export function formatOptionsForQuery(options) {
  if (!Array.isArray(options) || options.length === 0) return '';
  return options
    .map((opt) => (opt.label ? `${opt.label}. ${opt.text ?? ''}` : String(opt.text ?? '')))
    .filter(Boolean)
    .join('\n');
}

function isAbortError(error) {
  return Boolean(
    error?.cancelled
    || error?.name === 'AbortError'
    || error?.name === 'CanceledError'
    || error?.code === 'ERR_CANCELED',
  );
}

/**
 * Per-question AI re-answer controller enforcing md3-03 §4.1 boundary contracts:
 * 1. Missing API key -> inline guidance preserving draft
 * 2. Full context pass-through (title/options/type/images, allowLocal: false, allowAi: true)
 * 3. Lifecycle abort() on sheet close / minimize / submit / unmount
 * 4. Candidate preview without silently overwriting manual edits
 */
export function useQuizReanswer(open) {
  const [reanswers, setReanswers] = useState({});
  const controllersRef = useRef(new Map());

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

  const cancelOne = useCallback((qid) => {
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

  const dismissOne = useCallback((qid) => {
    setReanswers((prev) => {
      const next = { ...prev };
      delete next[qid];
      return next;
    });
  }, []);

  const triggerOne = useCallback(async (q) => {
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
      );

      if (controller.signal.aborted || controllersRef.current.get(q.id) !== controller) return;

      const candidateAnswer = String(res?.answer ?? res?.finalAnswer ?? '').trim();
      const elapsedMs = Number.isFinite(Number(res?.elapsedMs ?? res?.durationMs))
        ? Number(res.elapsedMs ?? res.durationMs)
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
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || controllersRef.current.get(q.id) !== controller) {
        return;
      }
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
