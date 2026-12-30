import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { isAndroidShell } from '../../lib/androidBridge';
import { triggerHttpDownload } from '../../lib/downloadFile';
import { downloadExportedQuestions } from './ImportExportSheet';
import type {
  QuestionBankIntent,
  QuestionBankItem,
  QuestionBankToastType,
  QuestionBankWorkspaceStats,
  QuestionEditorDraft,
  QuestionFolder,
  QuestionImportFormat,
  QuestionImportResult,
} from './questionBankConstants';

const BULK_CORRECTION_CONCURRENCY = 4;

interface AbortLikeError {
  name?: string;
  cancelled?: boolean;
  message?: string;
}

interface QuestionsListResponse {
  items?: QuestionBankItem[];
  total?: number;
}

export interface UseQuestionBankStateOptions {
  intent?: QuestionBankIntent;
  externalPendingCount?: number;
  workspaceStats?: QuestionBankWorkspaceStats;
  onStatsChanged?: () => void;
  onToast?: (message: string, type?: QuestionBankToastType) => void;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  const e = err as AbortLikeError | null | undefined;
  return Boolean(signal?.aborted || e?.name === 'AbortError' || e?.name === 'CanceledError' || e?.cancelled);
}

function getErrorMessage(err: unknown, fallback: string): string {
  const e = err as AbortLikeError | null | undefined;
  return e?.message || fallback;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<unknown>,
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) {
        await worker(next);
      }
    }
  });
  await Promise.all(workers);
}

export function useQuestionBankState({
  intent,
  externalPendingCount,
  workspaceStats,
  onStatsChanged,
  onToast,
}: UseQuestionBankStateOptions) {
  const queryClient = useQueryClient();
  const listAbortRef = useRef<AbortController | null>(null);
  const [folders, setFolders] = useState<QuestionFolder[]>([]);
  const [activeFolderId, setActiveFolderId] = useState<number>(() => (
    intent?.openTriage ? -2 : (intent?.folderId !== undefined ? intent.folderId : -1)
  ));
  const [questions, setQuestions] = useState<QuestionBankItem[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [pendingTotal, setPendingTotal] = useState<number>(
    () => externalPendingCount ?? workspaceStats?.pendingCorrections ?? 0,
  );

  const [keywordInput, setKeywordInput] = useState<string>(() => intent?.keyword || '');
  const [keyword, setKeyword] = useState<string>(() => intent?.keyword || '');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [masteryFilter, setMasteryFilter] = useState<string>('all');
  const [difficultyFilter, setDifficultyFilter] = useState<string>('all');
  const [importanceFilter, setImportanceFilter] = useState<string>('all');

  const [manualLoading, setManualLoading] = useState<boolean>(false);
  const [settledListKey, setSettledListKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [moveTargetFolder, setMoveTargetFolder] = useState<string>('0');
  const [triageOpen, setTriageOpen] = useState<boolean>(() => Boolean(intent?.openTriage));
  const [triageQuestions, setTriageQuestions] = useState<QuestionBankItem[]>([]);

  const [inlineFixId, setInlineFixId] = useState<number | null>(null);
  const [inlineFixAnswer, setInlineFixAnswer] = useState<string>('');
  const [inlineFixSaving, setInlineFixSaving] = useState<boolean>(false);

  const [editing, setEditing] = useState<QuestionEditorDraft | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [showImport, setShowImport] = useState<boolean>(false);
  const [importing, setImporting] = useState<boolean>(false);
  const [idsToDelete, setIdsToDelete] = useState<number[] | null>(null);
  const [folderToDelete, setFolderToDelete] = useState<QuestionFolder | null>(null);
  const [deleteFolderWithQs, setDeleteFolderWithQs] = useState<boolean>(false);
  const [folderToClear, setFolderToClear] = useState<QuestionFolder | null>(null);
  const [folderToMove, setFolderToMove] = useState<QuestionFolder | null>(null);
  const [moveFolderTargetId, setMoveFolderTargetId] = useState<number>(0);
  const [deleting, setDeleting] = useState<boolean>(false);
  const [clearing, setClearing] = useState<boolean>(false);
  const [movingFolder, setMovingFolder] = useState<boolean>(false);

  const notify = useCallback((message: string, type: QuestionBankToastType = 'info') => {
    if (onToast) onToast(message, type);
    else if (type === 'success') toast.success(message);
    else if (type === 'error') toast.error(message);
    else toast.info(message);
  }, [onToast]);

  const invalidateBankQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiQuestions });
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiFolders });
    void queryClient.invalidateQueries({ queryKey: queryKeys.aiStats });
    onStatsChanged?.();
  }, [queryClient, onStatsChanged]);

  const loadPendingSummary = useCallback(async () => {
    try {
      const res = (await aiApi.listQuestions({ pendingOnly: true, page: 1, pageSize: 100 })) as QuestionsListResponse | null;
      setPendingTotal(res?.total ?? (res?.items || []).length);
      setTriageQuestions(res?.items || []);
    } catch { /* best effort */ }
  }, []);

  const applyRouteState = useCallback((state: unknown) => {
    if (!state || typeof state !== 'object') return;
    const routeState = state as QuestionBankIntent;
    if (routeState.openTriage) {
      setActiveFolderId(-2);
      setTriageOpen(true);
      setPage(1);
      void loadPendingSummary();
      return;
    }
    if (routeState.folderId !== undefined || routeState.keyword !== undefined) {
      setTriageOpen(false);
    }
    if (routeState.folderId !== undefined) { setActiveFolderId(routeState.folderId); setPage(1); }
    if (routeState.keyword !== undefined) { setKeywordInput(String(routeState.keyword)); setKeyword(String(routeState.keyword)); setPage(1); }
  }, [loadPendingSummary]);

  const activeFilterCount = useMemo(
    () => [typeFilter, sourceFilter, masteryFilter, difficultyFilter, importanceFilter].filter((v) => v !== 'all').length,
    [typeFilter, sourceFilter, masteryFilter, difficultyFilter, importanceFilter],
  );

  const resetFilters = useCallback(() => {
    setTypeFilter('all');
    setSourceFilter('all');
    setMasteryFilter('all');
    setDifficultyFilter('all');
    setImportanceFilter('all');
    setPage(1);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword((prev) => { if (prev !== keywordInput) setPage(1); return keywordInput; });
    }, 240);
    return () => clearTimeout(timer);
  }, [keywordInput]);

  const loadFolders = useCallback(async () => {
    const res = (await aiApi.listFolders()) as { items?: QuestionFolder[] } | null;
    setFolders(res?.items || []);
  }, []);

  const listFilterKey = useMemo(
    () => JSON.stringify([activeFolderId, keyword, typeFilter, sourceFilter, page]),
    [activeFolderId, keyword, typeFilter, sourceFilter, page],
  );
  const loading = manualLoading || settledListKey !== listFilterKey;

  const fetchQuestions = useCallback(async (signal: AbortSignal, filterKey: string) => {
    const res = (await aiApi.listQuestions(
      {
        folderId: activeFolderId >= 0 ? activeFolderId : null,
        pendingOnly: activeFolderId === -2,
        keyword,
        questionType: typeFilter,
        source: sourceFilter,
        page,
        pageSize: 30,
      },
      { signal },
    )) as QuestionsListResponse | null;
    if (signal.aborted) return;
    setQuestions(res?.items || []);
    setTotal(res?.total || 0);
    setSelectedIds([]);
    setErrorMsg('');
    if (activeFolderId === -2) {
      setPendingTotal(res?.total ?? (res?.items || []).length);
      setTriageQuestions(res?.items || []);
    }
    setSettledListKey(filterKey);
  }, [activeFolderId, keyword, typeFilter, sourceFilter, page]);

  const loadQuestions = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    setManualLoading(true);
    setErrorMsg('');
    try {
      await fetchQuestions(controller.signal, listFilterKey);
    } catch (err) {
      if (!isAbortError(err, controller.signal)) {
        setErrorMsg(getErrorMessage(err, '加载题库失败'));
        setSettledListKey(listFilterKey);
      }
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
        if (!controller.signal.aborted) setManualLoading(false);
      }
    }
  }, [fetchQuestions, listFilterKey]);

  useEffect(() => {
    let cancelled = false;
    (aiApi.listFolders() as Promise<{ items?: QuestionFolder[] } | null>)
      .then((res) => { if (!cancelled) setFolders(res?.items || []); })
      .catch(() => {});
    (aiApi.listQuestions({ pendingOnly: true, page: 1, pageSize: 100 }) as Promise<QuestionsListResponse | null>)
      .then((res) => {
        if (cancelled) return;
        setPendingTotal(res?.total ?? (res?.items || []).length);
        setTriageQuestions(res?.items || []);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;

    (aiApi.listQuestions(
      {
        folderId: activeFolderId >= 0 ? activeFolderId : null,
        pendingOnly: activeFolderId === -2,
        keyword,
        questionType: typeFilter,
        source: sourceFilter,
        page,
        pageSize: 30,
      },
      { signal: controller.signal },
    ) as Promise<QuestionsListResponse | null>)
      .then((res) => {
        if (controller.signal.aborted) return;
        setQuestions(res?.items || []);
        setTotal(res?.total || 0);
        setSelectedIds([]);
        setErrorMsg('');
        if (activeFolderId === -2) {
          setPendingTotal(res?.total ?? (res?.items || []).length);
          setTriageQuestions(res?.items || []);
        }
        setSettledListKey(listFilterKey);
      })
      .catch((err: unknown) => {
        if (!isAbortError(err, controller.signal)) {
          setErrorMsg(getErrorMessage(err, '加载题库失败'));
          setSettledListKey(listFilterKey);
        }
      })
      .finally(() => {
        if (listAbortRef.current === controller) {
          listAbortRef.current = null;
        }
      });

    return () => {
      controller.abort();
    };
  }, [activeFolderId, keyword, typeFilter, sourceFilter, page, listFilterKey]);

  const visibleQuestions = useMemo(() => questions.filter((q) => {
    if (masteryFilter !== 'all' && Number(q.mastery ?? 0) !== Number(masteryFilter)) return false;
    if (difficultyFilter !== 'all' && Number(q.difficulty ?? 0) !== Number(difficultyFilter)) return false;
    if (importanceFilter !== 'all' && Number(q.importance ?? 0) !== Number(importanceFilter)) return false;
    return true;
  }), [questions, masteryFilter, difficultyFilter, importanceFilter]);

  const activeFolderLabel = useMemo(() => {
    if (activeFolderId === -1) return '全部题目';
    if (activeFolderId === -2) return '待修正错题';
    return folders.find((f) => f.id === activeFolderId)?.name || '默认文件夹';
  }, [activeFolderId, folders]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadFolders(), loadQuestions(), loadPendingSummary()]);
    invalidateBankQueries();
  }, [loadFolders, loadQuestions, loadPendingSummary, invalidateBankQueries]);

  const runAction = async <T,>(fn: () => Promise<T>, fallbackErr: string): Promise<T | false> => {
    try { return await fn(); } catch (err) { setErrorMsg(getErrorMessage(err, fallbackErr)); return false; }
  };

  const handleCreateFolder = (name: string, parentId = 0) => runAction(async () => {
    await aiApi.createFolder(name, parentId);
    await loadFolders();
    invalidateBankQueries();
    notify('目录已创建', 'success');
    return true;
  }, '创建目录失败');

  const handleRenameFolder = (id: number, name: string) => runAction(async () => {
    await aiApi.renameFolder(id, name);
    await Promise.all([loadFolders(), loadQuestions()]);
    invalidateBankQueries();
    notify('目录已重命名', 'success');
    return true;
  }, '重命名目录失败');

  const handleMoveFolder = async (folderId: number, targetParentId: number) => {
    setMovingFolder(true);
    await runAction(async () => {
      await aiApi.moveFolder(folderId, targetParentId);
      setFolderToMove(null);
      await Promise.all([loadFolders(), loadQuestions()]);
      invalidateBankQueries();
      notify('目录已移动', 'success');
    }, '移动目录失败');
    setMovingFolder(false);
  };

  const handleClearFolder = async () => {
    if (!folderToClear) return;
    setClearing(true);
    await runAction(async () => {
      const res = (await aiApi.clearFolder(folderToClear.id)) as { deleted?: number } | null;
      setFolderToClear(null);
      await refreshAll();
      notify(`已清空 ${res?.deleted ?? 0} 道题目`, 'success');
    }, '清空目录失败');
    setClearing(false);
  };

  const handleDeleteFolder = async () => {
    if (!folderToDelete || folderToDelete.id === 0) return;
    setDeleting(true);
    await runAction(async () => {
      await aiApi.deleteFolder(folderToDelete.id, deleteFolderWithQs);
      if (activeFolderId === folderToDelete.id) setActiveFolderId(-1);
      setFolderToDelete(null);
      setDeleteFolderWithQs(false);
      await refreshAll();
      notify('目录已删除', 'success');
    }, '删除目录失败');
    setDeleting(false);
  };

  const handleSaveQuestion = async (payload: QuestionEditorDraft | null) => {
    if (!payload || saving) return;
    setSaving(true);
    await runAction(async () => {
      await aiApi.saveQuestion(payload);
      setEditing(null);
      await refreshAll();
      notify(payload.id ? '题目已更新' : '已新增题目到题库', 'success');
    }, '保存题目失败');
    setSaving(false);
  };

  const handleInlineFixSubmit = async (e: FormEvent<HTMLFormElement>, q: QuestionBankItem) => {
    e.preventDefault();
    if (!inlineFixAnswer.trim() || inlineFixSaving) return;
    setInlineFixSaving(true);
    await runAction(async () => {
      await aiApi.setCorrection({ id: q.id, pending: false, answer: inlineFixAnswer.trim() });
      setInlineFixId(null);
      setInlineFixAnswer('');
      await Promise.all([loadQuestions(), loadPendingSummary()]);
      invalidateBankQueries();
      notify('答案已修正并解除待修正状态', 'success');
    }, '修正失败');
    setInlineFixSaving(false);
  };

  const handleTogglePending = (item: QuestionBankItem) => runAction(async () => {
    const next = !item.isPendingCorrection;
    await aiApi.setCorrection({ id: item.id, pending: next });
    if (!next && inlineFixId === item.id) setInlineFixId(null);
    await Promise.all([loadQuestions(), loadPendingSummary()]);
    invalidateBankQueries();
    notify(next ? '已标记为待修正错题' : '已取消待修正标记', 'info');
  }, '更新状态失败');

  const handleBatchMove = () => {
    if (!selectedIds.length) return Promise.resolve(false as const);
    return runAction(async () => {
      const count = selectedIds.length;
      await aiApi.moveQuestions(selectedIds, Number(moveTargetFolder));
      await Promise.all([loadFolders(), loadQuestions()]);
      invalidateBankQueries();
      notify(`已移动 ${count} 道题目`, 'success');
    }, '批量移动失败');
  };

  const handleBatchMarkPending = () => {
    if (!selectedIds.length) return Promise.resolve(false as const);
    return runAction(async () => {
      const ids = [...selectedIds];
      await runWithConcurrency(ids, BULK_CORRECTION_CONCURRENCY, (id) => aiApi.setCorrection({ id, pending: true }));
      await Promise.all([loadQuestions(), loadPendingSummary()]);
      invalidateBankQueries();
      notify(`已将 ${ids.length} 道题目设为待修正`, 'info');
    }, '批量标错失败');
  };

  const handleConfirmDeleteQuestions = async () => {
    if (!idsToDelete?.length) return;
    setDeleting(true);
    await runAction(async () => {
      const count = idsToDelete.length;
      await aiApi.deleteQuestions(idsToDelete);
      setIdsToDelete(null);
      await refreshAll();
      notify(`已删除 ${count} 道题目`, 'success');
    }, '删除题目失败');
    setDeleting(false);
  };

  const handleImport = async ({ format, content }: { format: QuestionImportFormat; content: string }): Promise<QuestionImportResult | null> => {
    setImporting(true);
    const res = await runAction(async () => {
      const data = (await aiApi.importQuestions({
        format,
        content,
        folderId: activeFolderId >= 0 ? activeFolderId : 0,
      })) as QuestionImportResult;
      await Promise.all([loadFolders(), loadQuestions()]);
      invalidateBankQueries();
      notify(`成功导入 ${data.imported ?? 0} 题（跳过重复 ${data.skipped ?? 0} 题）`, 'success');
      return data;
    }, '导入失败');
    setImporting(false);
    return res || null;
  };

  const handleExport = (fmt: QuestionImportFormat) => runAction(async () => {
    const folderParam = activeFolderId >= 0 ? activeFolderId : null;
    if (isAndroidShell()) {
      const qs = new URLSearchParams({ format: fmt });
      if (folderParam !== null) qs.set('folderId', String(folderParam));
      const streamed = triggerHttpDownload(`/api/ai/questions/export?${qs.toString()}`, `ai-questions.${fmt}`);
      if (!streamed.ok) {
        throw new Error(streamed.error || '触发流式导出失败');
      }
      notify(`已开始流式导出题库 (${fmt.toUpperCase()})，将保存至系统下载目录`, 'success');
      return;
    }
    const res = (await aiApi.exportQuestions({
      format: fmt,
      folderId: folderParam,
    })) as { content: string; count: number };
    const saved = await downloadExportedQuestions(res.content, fmt);
    if (!saved.ok) {
      throw new Error(saved.error || '导出文件失败');
    }
    const pathSuffix = saved.via === 'android' && saved.displayPath
      ? `（${saved.displayPath}）`
      : '';
    notify(`已导出 ${res.count} 道题目 (${fmt.toUpperCase()})${pathSuffix}`, 'success');
  }, '导出失败');

  return {
    folders, activeFolderId, setActiveFolderId, activeFolderLabel,
    questions, visibleQuestions, total, page, setPage,
    effectivePendingCount: externalPendingCount ?? pendingTotal,
    keywordInput, setKeywordInput, setKeyword,
    typeFilter, setTypeFilter, sourceFilter, setSourceFilter,
    masteryFilter, setMasteryFilter, difficultyFilter, setDifficultyFilter,
    importanceFilter, setImportanceFilter,
    activeFilterCount, resetFilters,
    loading, errorMsg, setErrorMsg, selectedIds, setSelectedIds,
    moveTargetFolder, setMoveTargetFolder,
    triageOpen, setTriageOpen, triageQuestions, loadPendingSummary,
    inlineFixId, setInlineFixId, inlineFixAnswer, setInlineFixAnswer, inlineFixSaving,
    editing, setEditing, saving, showImport, setShowImport, importing,
    idsToDelete, setIdsToDelete, folderToDelete, setFolderToDelete,
    deleteFolderWithQs, setDeleteFolderWithQs, folderToClear, setFolderToClear,
    folderToMove, setFolderToMove, moveFolderTargetId, setMoveFolderTargetId,
    deleting, clearing, movingFolder,
    notify, applyRouteState, refreshAll,
    handleCreateFolder, handleRenameFolder, handleMoveFolder, handleClearFolder,
    handleDeleteFolder, handleSaveQuestion, handleInlineFixSubmit, handleTogglePending,
    handleBatchMove, handleBatchMarkPending, handleConfirmDeleteQuestions,
    handleImport, handleExport,
  };
}
