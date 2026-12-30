import { useMemo } from 'react';
import { CheckCircle2, Database, MessageSquare, RotateCcw } from 'lucide-react';
import { Badge, Button, CopyButton } from '../../components/ui';
import { cn } from '../../lib/utils';

export interface AiSearchTraceResult {
  title?: string;
  snippet?: string;
  url?: string;
}

export interface AiSearchTrace {
  provider?: string;
  results?: AiSearchTraceResult[];
}

export interface AiQueryResult {
  ok?: boolean;
  source?: string;
  modelName?: string;
  answer?: string;
  error?: string;
  durationMs?: number;
  reasoning?: string;
  searchTraces?: AiSearchTrace[];
  _usedAllowLocal?: boolean;
}

export interface QueryResultCardProps {
  result: AiQueryResult | null;
  allowLocal?: boolean;
  querying?: boolean;
  onForceAi?: () => void;
  onAskCopilot?: () => void;
  onViewBank?: () => void;
}

type PipelineStepState = 'hit' | 'miss' | 'skip' | 'error';

interface PipelineStepItem {
  id: string;
  label: string;
  state: PipelineStepState;
  detail: string;
}

function buildPipelineSteps(result: AiQueryResult | null, allowLocal: boolean): PipelineStepItem[] {
  if (!result) return [];
  const src = result.source || '';
  const searchCount = result.searchTraces?.[0]?.results?.length || 0;
  const isLocalDirect = src === 'local';
  const isLocalSame = src === 'local_same';
  const isAi = src === 'ai' || src === 'ai_vision';

  return [
    {
      id: 'local',
      label: '本地匹配',
      state: !allowLocal ? 'skip' : isLocalDirect ? 'hit' : 'miss',
      detail: !allowLocal ? '已跳过' : isLocalDirect ? '直接命中' : '未命中',
    },
    {
      id: 'same',
      label: 'AI 判重',
      state: !allowLocal || isLocalDirect ? 'skip' : isLocalSame ? 'hit' : 'miss',
      detail: !allowLocal || isLocalDirect ? '跳过' : isLocalSame ? '同题复用' : '未命中',
    },
    {
      id: 'search',
      label: '联网搜题',
      state: searchCount > 0 ? 'hit' : 'skip',
      detail: searchCount > 0 ? `${searchCount} 条` : '未触发',
    },
    {
      id: 'solve',
      label: '多模型/视觉解答',
      state: isAi ? 'hit' : 'skip',
      detail: src === 'ai_vision' ? '视觉直答' : src === 'ai' ? '多模型解答' : '无需调用',
    },
    {
      id: 'review',
      label: '汇总复核',
      state: result.ok ? 'hit' : 'error',
      detail: result.ok
        ? (typeof result.durationMs === 'number' ? `${(result.durationMs / 1000).toFixed(2)}s` : '已完成')
        : '失败',
    },
  ];
}

/**
 * Displays the 5-step pipeline breakdown, final answer with copy, force-AI re-answer,
 * ask copilot handoff, and collapsible search traces / reasoning.
 */
export function QueryResultCard({
  result,
  allowLocal = true,
  querying = false,
  onForceAi,
  onAskCopilot,
  onViewBank,
}: QueryResultCardProps) {
  const pipelineSteps = useMemo(
    () => buildPipelineSteps(result, result?._usedAllowLocal ?? allowLocal),
    [result, allowLocal],
  );

  if (!result) return null;
  const isLocalResult = result.source === 'local' || result.source === 'local_same';

  return (
    <div data-testid="query-result-panel" className="space-y-3 rounded-[12px] bg-app-canvas p-3.5 sm:p-4">
      <ol aria-label="查题管线步骤" className="flex flex-wrap items-center gap-1.5 text-xs">
        {pipelineSteps.map((step, idx) => (
          <li key={step.id} className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium tnum',
                step.state === 'hit' && 'bg-tertiary-container text-on-tertiary-container',
                step.state === 'error' && 'bg-error-container text-on-error-container',
                (step.state === 'miss' || step.state === 'skip') && 'bg-surface-container-high text-on-surface-variant',
              )}
            >
              {step.state === 'hit' && <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
              <span>{idx + 1}. {step.label}</span>
              <span className="opacity-80">· {step.detail}</span>
            </span>
          </li>
        ))}
      </ol>

      {result.ok ? (
        <div className="space-y-3 rounded-[12px] bg-app-card-tonal p-3.5 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant={isLocalResult ? 'success' : 'primary'} size="sm">
                {isLocalResult ? '本地命中' : result.source === 'ai_vision' ? '视觉直答' : 'AI 解答'}
              </Badge>
              {result.modelName && (
                <span className="text-xs text-on-surface-variant">{result.modelName}</span>
              )}
            </div>
            <CopyButton text={result.answer || ''} label="复制答案" size="xs" />
          </div>

          <p className="select-text whitespace-pre-wrap text-[15px] font-semibold leading-relaxed text-on-surface">
            {result.answer}
          </p>

          <div className="flex flex-wrap items-center gap-2 border-t border-outline-variant/45 pt-2.5">
            {isLocalResult && (
              <Button type="button" variant="outlined" size="sm" disabled={querying} onClick={onForceAi}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>跳过本地 AI 重答</span>
              </Button>
            )}
            <Button type="button" variant="tonal" size="sm" onClick={onAskCopilot}>
              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span>追问助手</span>
            </Button>
            {onViewBank && (
              <Button type="button" variant="text" size="sm" onClick={onViewBank}>
                <Database className="h-3.5 w-3.5" aria-hidden="true" />
                <span>去题库查看</span>
              </Button>
            )}
          </div>
        </div>
      ) : (
        <p className="rounded-[12px] bg-error-container p-3 text-xs text-on-error-container">
          {result.error || '查题失败'}
        </p>
      )}

      {result.searchTraces && result.searchTraces.length > 0 && (
        <details className="rounded-[12px] bg-app-card-tonal px-3.5 py-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-on-surface">
            联网搜题轨迹（{result.searchTraces[0].provider} · {result.searchTraces[0].results?.length || 0} 条）
          </summary>
          <div className="mt-2 space-y-2 text-on-surface-variant">
            {(result.searchTraces[0].results || []).map((r, i) => (
              <div key={i} className="border-t border-outline-variant/40 pt-1.5">
                <p className="font-medium text-on-surface">{r.title}</p>
                <p className="line-clamp-2">{r.snippet}</p>
              </div>
            ))}
          </div>
        </details>
      )}

      {result.reasoning && (
        <details className="rounded-[12px] bg-app-card-tonal px-3.5 py-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-on-surface">查看推理过程</summary>
          <pre className="select-text mt-2 whitespace-pre-wrap font-sans leading-relaxed text-on-surface-variant">
            {result.reasoning}
          </pre>
        </details>
      )}
    </div>
  );
}

export default QueryResultCard;
