import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Camera, ChevronRight, ImagePlus, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import { Button, FilterChip, Label, Select, Switch, Textarea } from '../../components/ui';
import { useUiStore } from '../../stores';
import type { AiConfig } from '../settings/settingsHelpers';
import {
  extractClipboardImageFiles,
  prepareAttachedImages,
  type AttachedImage,
} from '../tutor/imageUtils';
import { QueryResultCard, type AiQueryResult } from './QueryResultCard';

const MAX_QUERY_IMAGES = 4;

type QuestionTypeValue = 'single' | 'multiple' | 'judgement' | 'completion' | 'short';

const QUESTION_TYPE_OPTIONS: ReadonlyArray<{ value: QuestionTypeValue; label: string }> = [
  { value: 'single', label: '单选题' }, { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' }, { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

const SAMPLE_QUESTION: { title: string; options: string; type: QuestionTypeValue } = {
  title: '在操作系统中，采用分页存储管理的主要目的是什么？',
  options: 'A. 提高外存利用率\nB. 解决外部碎片问题，提高内存利用率\nC. 方便用户按逻辑模块编程\nD. 加快 CPU 指令译码速度',
  type: 'single',
};

export interface QueryPrefill {
  title: string;
  options: string;
  type?: string;
  _ts: string | number;
}

export interface QueryTesterCardProps {
  config: AiConfig | null;
  externalPrefill?: QueryPrefill | null;
  onNavigate?: NavigateFunction;
  onSwitchTab?: (tab: string, state?: unknown) => void;
  onQueryCompleted?: (result: AiQueryResult) => void;
}

function isQuestionTypeValue(value: string): value is QuestionTypeValue {
  return QUESTION_TYPE_OPTIONS.some((t) => t.value === value);
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; cancelled?: boolean };
  return Boolean(e.name === 'AbortError' || e.name === 'CanceledError' || e.cancelled);
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * NotebookLM-style Online Query Testing Lab:
 * - Up to 4 images via paste / upload / camera (strictly `data:` URLs for Tauri CSP)
 * - Active lineup quick-switch & link to `/settings/models`
 * - Delegates 5-step pipeline result rendering to `<QueryResultCard />`
 */
export function QueryTesterCard({
  config,
  externalPrefill = null,
  onNavigate,
  onSwitchTab,
  onQueryCompleted,
}: QueryTesterCardProps) {
  const queryClient = useQueryClient();
  const [qTitle, setQTitle] = useState('');
  const [qOptions, setQOptions] = useState('');
  const [qType, setQType] = useState<QuestionTypeValue>('single');
  const [qImages, setQImages] = useState<AttachedImage[]>([]);
  const [allowLocal, setAllowLocal] = useState(true);
  const [querying, setQuerying] = useState(false);
  const [queryResult, setQueryResult] = useState<AiQueryResult | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const [prevPrefillTs, setPrevPrefillTs] = useState<string | number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const queryAbortRef = useRef<AbortController | null>(null);
  const titleId = useId();
  const typeId = useId();
  const optionsId = useId();
  const allowLocalId = useId();

  useEffect(() => () => {
    queryAbortRef.current?.abort();
  }, []);

  if (externalPrefill?._ts && externalPrefill._ts !== prevPrefillTs) {
    setPrevPrefillTs(externalPrefill._ts);
    setQTitle(String(externalPrefill.title || ''));
    setQOptions(String(externalPrefill.options || ''));
    if (externalPrefill.type && isQuestionTypeValue(externalPrefill.type)) {
      setQType(externalPrefill.type);
    }
    setQueryResult(null);
    setErrorMsg('');
  }

  const configuredModels = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    for (const p of config?.platforms || []) {
      if (p.enabled === false) continue;
      if (!p.apiKey && p.id !== 'ollama') continue;
      for (const m of p.models || []) {
        if (m.enabled === false) continue;
        out.push({ id: m.id, label: m.displayName || m.modelId });
      }
    }
    return out;
  }, [config]);

  const selectedText = config?.selectedTextModels || [];
  const hasSummary = Boolean(config?.selectedSummaryModels?.[0]);
  const hasVision = Boolean(config?.selectedVisionModel);
  const searchEnabled = Boolean(config?.search?.enabled);

  const handleToggleLineupModel = async (modelId: string) => {
    const exists = selectedText.includes(modelId);
    if (!exists && selectedText.length >= 5) {
      toast('最多同时启用 5 个基础答题模型');
      return;
    }
    const next = exists ? selectedText.filter((id) => id !== modelId) : [...selectedText, modelId];
    try {
      await aiApi.saveConfig({ selectedTextModels: next });
      await queryClient.invalidateQueries({ queryKey: queryKeys.aiConfig });
    } catch (err) {
      toast.error(getErrorMessage(err, '更新答题阵容失败'));
    }
  };

  const appendImageFiles = async (files: FileList | File[] | null) => {
    const { added, error } = await prepareAttachedImages(files, qImages, { maxImages: MAX_QUERY_IMAGES });
    if (added.length > 0) {
      setQImages((prev) => [...prev, ...added].slice(0, MAX_QUERY_IMAGES));
    }
    if (error) {
      toast.error(error);
    }
    return added.length;
  };

  const handlePaste = (e: ClipboardEvent<HTMLFormElement>) => {
    const files = extractClipboardImageFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void appendImageFiles(files).then((addedCount) => {
        if (addedCount > 0) toast(`已附加 ${addedCount} 张题目图片`);
      });
    }
  };

  const executeQuery = async ({ forceAi = false }: { forceAi?: boolean } = {}) => {
    if (!qTitle.trim() || querying) return;
    queryAbortRef.current?.abort();
    const controller = new AbortController();
    queryAbortRef.current = controller;

    setQuerying(true);
    setErrorMsg('');
    setQueryResult(null);
    try {
      const res = (await aiApi.runQuery(
        {
          title: qTitle.trim(),
          options: qOptions.trim(),
          type: qType,
          images: qImages.map((img) => img.dataUrl),
          allowLocal: forceAi ? false : allowLocal,
          allowAi: true,
        },
        { signal: controller.signal },
      )) as AiQueryResult;
      if (controller.signal.aborted) return;
      setQueryResult({ ...res, _usedAllowLocal: forceAi ? false : allowLocal });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.aiLogs }),
        queryClient.invalidateQueries({ queryKey: queryKeys.aiStats }),
      ]);
      onQueryCompleted?.(res);
    } catch (err) {
      if (!isAbortError(err, controller.signal)) {
        setErrorMsg(getErrorMessage(err, '查题执行失败'));
      }
    } finally {
      if (queryAbortRef.current === controller) {
        queryAbortRef.current = null;
        if (!controller.signal.aborted) setQuerying(false);
      }
    }
  };

  const handleAskCopilot = () => {
    const promptLines = [
      '请帮我核验并详细讲解这道题：',
      `题目：${qTitle.trim()}`,
      qOptions.trim() ? `选项：\n${qOptions.trim()}` : '',
      queryResult?.answer ? `当前查到的答案：${queryResult.answer}` : '',
    ].filter(Boolean);

    useUiStore.getState().openCopilot({
      sourceChips: [
        {
          id: `hub-query:${qTitle.trim().slice(0, 24)}`,
          type: 'question',
          label: `查题追问 · ${qTitle.trim().slice(0, 18)}`,
          payload: { title: qTitle.trim(), options: qOptions.trim(), answer: queryResult?.answer || '' },
        },
      ],
      prefillPrompt: promptLines.join('\n'),
    });
  };

  const handleViewBank = () => {
    const keyword = qTitle.trim().slice(0, 20);
    const state = keyword ? { keyword } : undefined;
    if (typeof onSwitchTab === 'function') {
      onSwitchTab('bank', state);
    } else if (typeof onNavigate === 'function') {
      onNavigate('/companion/bank', state ? { state } : undefined);
    }
  };

  return (
    <section
      id="ai-test-query"
      data-testid="query-tester-card"
      className="space-y-4 rounded-[16px] bg-app-card-tonal p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold text-on-surface">在线查题实验室</h2>
          <p className="mt-0.5 text-xs text-on-surface-variant">
            支持最多 4 张图片粘贴/拍照，完整复现本地与多模型查题管线
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Button type="button" variant="text" size="sm" onClick={() => { setQTitle(SAMPLE_QUESTION.title); setQOptions(SAMPLE_QUESTION.options); setQType(SAMPLE_QUESTION.type); }}>
            填入示例题
          </Button>
          <div className="flex items-center gap-2">
            <label htmlFor={allowLocalId} className="cursor-pointer text-xs font-medium text-on-surface">优先查本地</label>
            <Switch id={allowLocalId} size="sm" checked={allowLocal} onCheckedChange={setAllowLocal} />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-app-canvas px-3.5 py-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="font-medium text-on-surface-variant tnum">
            当前阵容：{selectedText.length} 基础{hasSummary ? ' · 复核已启' : ''}{hasVision ? ' · 视觉已启' : ''}{searchEnabled ? ' · 联网已启' : ''}
          </span>
          {configuredModels.slice(0, 4).map((m) => (
            <FilterChip key={m.id} selected={selectedText.includes(m.id)} onClick={() => void handleToggleLineupModel(m.id)} className="h-7 px-2.5 text-xs">
              {m.label}
            </FilterChip>
          ))}
        </div>
        {onNavigate && (
          <Button type="button" variant="text" size="sm" onClick={() => onNavigate('/settings/models')} className="h-7 shrink-0 px-2 text-xs">
            <span>调整阵容</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}
      </div>

      <form onSubmit={(e) => { e.preventDefault(); void executeQuery({ forceAi: false }); }} onPaste={handlePaste} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-12">
          <div className="space-y-1.5 sm:col-span-9">
            <Label htmlFor={titleId}>题目题干（支持 Ctrl+V 贴图 · Ctrl+Enter 查题）</Label>
            <Textarea
              id={titleId}
              rows={2}
              required
              value={qTitle}
              onChange={(e) => setQTitle(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void executeQuery({ forceAi: false });
                }
              }}
              placeholder="输入或粘贴题目题干..."
            />
          </div>
          <div className="space-y-1.5 sm:col-span-3">
            <Label htmlFor={typeId}>题型</Label>
            <Select
              id={typeId}
              value={qType}
              onChange={(e) => {
                const next = e.target.value;
                if (isQuestionTypeValue(next)) setQType(next);
              }}
            >
              {QUESTION_TYPE_OPTIONS.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </Select>
          </div>
        </div>

        {(qType === 'single' || qType === 'multiple' || qOptions.trim()) && (
          <div className="space-y-1.5">
            <Label htmlFor={optionsId}>选项（每行一个，选填）</Label>
            <Textarea
              id={optionsId}
              rows={3}
              value={qOptions}
              onChange={(e) => setQOptions(e.target.value)}
              placeholder={'A. 选项一\nB. 选项二\nC. 选项三\nD. 选项四'}
            />
          </div>
        )}

        {qImages.length > 0 && (
          <div className="flex flex-wrap gap-2 rounded-[12px] bg-app-canvas p-2.5">
            {qImages.map((img, idx) => (
              <div key={img.id || idx} className="relative h-16 w-16 overflow-hidden rounded-[10px] bg-surface-container-high">
                <img src={img.dataUrl} alt={img.name || `题目图片 ${idx + 1}`} className="h-full w-full object-cover" />
                <button
                  type="button"
                  onClick={() => setQImages((prev) => prev.filter((_, i) => i !== idx))}
                  aria-label={`移除图片 ${idx + 1}`}
                  className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded-full bg-inverse-surface/85 text-inverse-on-surface hover:bg-error hover:text-on-error"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                void appendImageFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                void appendImageFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <Button
              type="button"
              variant="tonal"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              className="h-10 sm:h-9"
            >
              <ImagePlus className="h-4 w-4" aria-hidden="true" />
              <span>从相册选择 ({qImages.length}/{MAX_QUERY_IMAGES})</span>
            </Button>
            <Button
              type="button"
              variant="outlined"
              size="sm"
              onClick={() => cameraInputRef.current?.click()}
              className="h-10 sm:hidden"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>拍照</span>
            </Button>
            {(qTitle || qImages.length > 0) && (
              <Button
                type="button"
                variant="text"
                size="sm"
                onClick={() => {
                  setQTitle('');
                  setQOptions('');
                  setQImages([]);
                  setQueryResult(null);
                  setErrorMsg('');
                }}
              >
                清空
              </Button>
            )}
          </div>

          <Button type="submit" variant="filled" loading={querying} disabled={!qTitle.trim() || querying}>
            <Search className="h-4 w-4" aria-hidden="true" />
            <span>{querying ? '查题中...' : '运行查题'}</span>
          </Button>
        </div>
      </form>

      {errorMsg && (
        <p role="alert" className="rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs font-medium text-on-error-container">
          {errorMsg}
        </p>
      )}

      <QueryResultCard
        result={queryResult}
        allowLocal={allowLocal}
        querying={querying}
        onForceAi={() => void executeQuery({ forceAi: true })}
        onAskCopilot={handleAskCopilot}
        onViewBank={(onSwitchTab || onNavigate) ? handleViewBank : undefined}
      />
    </section>
  );
}

export default QueryTesterCard;
