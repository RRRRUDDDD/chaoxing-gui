import { useState } from 'react';
import { CheckCircle2, ChevronDown, ExternalLink, Wrench, XCircle } from 'lucide-react';
import { Badge, Button } from '../../components/ui';
import { AgentLiveProgressCard } from './AgentLiveProgressCard';
import type {
  AgentToolCall,
  ChatNavigateFn,
  DueKnowledgeNode,
  ReviewQuality,
  RichCourseItem,
  SwitchTabFn,
} from './types';

interface ToolPreviewPayload {
  dueNodes?: DueKnowledgeNode[];
  courses?: RichCourseItem[];
}

function tryParseToolPreview(preview: string | undefined): ToolPreviewPayload | null {
  if (!preview || typeof preview !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(preview);
    return parsed && typeof parsed === 'object' ? (parsed as ToolPreviewPayload) : null;
  } catch {
    return null;
  }
}

export interface AgentToolTimelineProps {
  toolCalls?: AgentToolCall[] | null;
  onNavigate?: ChatNavigateFn;
  onSwitchTab?: SwitchTabFn;
  onReviewNode?: (
    nodeId: number | string,
    quality: ReviewQuality,
    nodeName?: string,
  ) => Promise<void> | void;
}

/**
 * Collapsible Agent tool timeline + rich interactive cards (due knowledge node review & course table).
 */
export function AgentToolTimeline({
  toolCalls,
  onNavigate,
  onSwitchTab,
  onReviewNode,
}: AgentToolTimelineProps) {
  const [reviewedMap, setReviewedMap] = useState<Record<string | number, ReviewQuality>>({});
  const [reviewingId, setReviewingId] = useState<number | string | null>(null);

  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;

  const failedCount = toolCalls.filter((tc) => !tc.ok).length;
  const totalMs = toolCalls.reduce((sum, tc) => sum + (Number(tc.durationMs) || 0), 0);
  const startedTask = toolCalls.find(
    (tc) => tc.ok && (
      tc.name === 'chaoxing_start_study'
      || tc.name === 'chaoxing_start_course_tool'
      || tc.name === 'chaoxing_resume_task'
    ),
  );
  const bankMutated = toolCalls.some(
    (tc) => tc.ok && (
      tc.name === 'ai_save_question'
      || tc.name === 'ai_correct_question'
      || tc.name === 'ai_manage_folder'
      || tc.name === 'ai_move_questions'
      || tc.name === 'ai_record_practice'
    ),
  );
  const graphTouched = toolCalls.some(
    (tc) => tc.ok && (
      tc.name === 'ai_review_knowledge_node'
      || tc.name === 'ai_get_knowledge_graph'
      || tc.name === 'ai_create_subject'
      || tc.name === 'ai_generate_knowledge_graph'
      || tc.name === 'ai_upsert_graph_node'
      || tc.name === 'ai_link_question_node'
    ),
  );

  let dueNodesRich: DueKnowledgeNode[] = [];
  let coursesRich: RichCourseItem[] = [];
  for (const tc of toolCalls) {
    if (!tc.ok) continue;
    const parsed = tryParseToolPreview(tc.resultPreview);
    if (!parsed) continue;
    if (tc.name === 'ai_get_study_overview' && Array.isArray(parsed.dueNodes) && parsed.dueNodes.length > 0) {
      dueNodesRich = parsed.dueNodes.slice(0, 6);
    }
    if (tc.name === 'chaoxing_list_courses' && Array.isArray(parsed.courses) && parsed.courses.length > 0) {
      coursesRich = parsed.courses.slice(0, 20);
    }
  }

  const handleQuickReview = async (node: DueKnowledgeNode, quality: ReviewQuality) => {
    if (!onReviewNode || reviewingId !== null) return;
    setReviewingId(node.nodeId);
    try {
      await onReviewNode(node.nodeId, quality, node.name);
      setReviewedMap((prev) => ({ ...prev, [node.nodeId]: quality }));
    } catch {
      // Handled by caller
    } finally {
      setReviewingId(null);
    }
  };

  const summaryLabels = toolCalls.slice(0, 3).map((tc) => tc.label || tc.name).join('、');

  return (
    <div className="mb-3 space-y-2.5">
      <details className="group rounded-[14px] bg-app-card-tonal px-3.5 py-2.5 text-xs">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-on-surface">
          <span className="flex min-w-0 items-center gap-2">
            <Wrench className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate font-medium">
              已执行 {toolCalls.length} 项操作：{summaryLabels}{toolCalls.length > 3 ? ' 等' : ''}
            </span>
            {failedCount > 0 && <Badge variant="error" size="sm">{failedCount} 项失败</Badge>}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-on-surface-variant tnum">
            {totalMs > 0 && <span>{totalMs}ms</span>}
            <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
          </span>
        </summary>

        <div className="mt-2.5 space-y-1.5 border-t border-outline-variant/50 pt-2.5">
          {toolCalls.map((tc, idx) => (
            <details key={tc.id || idx} className="rounded-[10px] bg-surface-container-high/60 px-3 py-2">
              <summary className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                <span className="flex min-w-0 items-center gap-1.5">
                  {tc.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-tertiary" aria-hidden="true" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-error" aria-hidden="true" />
                  )}
                  <span className="shrink-0 font-medium text-on-surface">{tc.label || tc.name}</span>
                  {tc.rejected && <Badge variant="warning" size="sm">已拒绝</Badge>}
                  {tc.summary && <span className="truncate text-on-surface-variant">· {tc.summary}</span>}
                </span>
                {typeof tc.durationMs === 'number' && (
                  <span className="shrink-0 text-[11px] text-on-surface-variant tnum">{tc.durationMs}ms</span>
                )}
              </summary>
              <div className="mt-2 space-y-2 border-t border-outline-variant/50 pt-2 text-[11px]">
                {tc.arguments && Object.keys(tc.arguments).length > 0 && (
                  <div>
                    <p className="mb-1 font-medium text-on-surface-variant">调用参数</p>
                    <pre className="select-text max-h-28 overflow-auto rounded-[8px] bg-app-canvas p-2.5 font-mono text-[11px] text-on-surface">
                      {JSON.stringify(tc.arguments, null, 2)}
                    </pre>
                  </div>
                )}
                {tc.resultPreview && (
                  <div>
                    <p className="mb-1 font-medium text-on-surface-variant">返回数据</p>
                    <pre className="select-text max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-[8px] bg-app-canvas p-2.5 font-mono text-[11px] text-on-surface-variant">
                      {tc.resultPreview}
                    </pre>
                  </div>
                )}
              </div>
            </details>
          ))}
        </div>
      </details>

      {(startedTask || bankMutated || graphTouched) && (onNavigate || onSwitchTab) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {startedTask && onNavigate && (
            <Button type="button" variant="tonal" size="sm" onClick={() => onNavigate('/monitor')} className="h-7 px-3 text-xs">
              <span>查看任务进度</span>
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </Button>
          )}
          {bankMutated && (
            <Button
              type="button"
              variant="outlined"
              size="sm"
              onClick={() => (typeof onSwitchTab === 'function' ? onSwitchTab('bank') : onNavigate?.('/companion/bank'))}
              className="h-7 px-3 text-xs"
            >
              前往题库
            </Button>
          )}
          {graphTouched && (
            <Button
              type="button"
              variant="outlined"
              size="sm"
              onClick={() => (typeof onSwitchTab === 'function' ? onSwitchTab('graph') : onNavigate?.('/companion/graph'))}
              className="h-7 px-3 text-xs"
            >
              查看图谱
            </Button>
          )}
        </div>
      )}

      {dueNodesRich.length > 0 && onReviewNode && (
        <div className="space-y-2 rounded-[14px] bg-app-card-tonal p-3">
          <p className="text-xs font-semibold text-on-surface">到期知识点一键复习打卡</p>
          <div className="space-y-1.5">
            {dueNodesRich.map((node) => {
              const doneQuality = reviewedMap[node.nodeId];
              return (
                <div
                  key={node.nodeId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] bg-app-canvas px-3 py-2 text-xs"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-on-surface">{node.name}</span>
                    <span className="ml-2 text-[11px] text-on-surface-variant tnum">
                      {node.subjectName ? `${node.subjectName} · ` : ''}留存 {node.retentionPct ?? 0}%
                    </span>
                  </span>
                  {doneQuality ? (
                    <Badge variant="success" size="sm">
                      已打卡（{doneQuality === 'good' ? '熟练' : doneQuality === 'fair' ? '模糊' : '遗忘'}）
                    </Badge>
                  ) : (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'good')}
                        className="md-state-layer inline-flex min-h-[36px] items-center justify-center rounded-full bg-tertiary-container px-3 py-1.5 text-xs font-medium text-on-tertiary-container disabled:opacity-40 [@media(pointer:coarse)]:min-h-[40px]"
                      >
                        熟练
                      </button>
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'fair')}
                        className="md-state-layer inline-flex min-h-[36px] items-center justify-center rounded-full bg-warning-container px-3 py-1.5 text-xs font-medium text-on-warning-container disabled:opacity-40 [@media(pointer:coarse)]:min-h-[40px]"
                      >
                        模糊
                      </button>
                      <button
                        type="button"
                        disabled={reviewingId === node.nodeId}
                        onClick={() => void handleQuickReview(node, 'poor')}
                        className="md-state-layer inline-flex min-h-[36px] items-center justify-center rounded-full bg-error-container px-3 py-1.5 text-xs font-medium text-on-error-container disabled:opacity-40 [@media(pointer:coarse)]:min-h-[40px]"
                      >
                        遗忘
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {coursesRich.length > 0 && (
        <details className="rounded-[14px] bg-app-card-tonal px-3.5 py-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-on-surface tnum">
            课程表速览（{coursesRich.length} 门）
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-outline-variant/60 text-[11px] text-on-surface-variant">
                  <th className="py-1.5 pr-3 font-medium">课程名称</th>
                  <th className="py-1.5 pr-3 font-medium">教师</th>
                  <th className="py-1.5 font-medium">课程 ID</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/40">
                {coursesRich.map((c) => (
                  <tr key={c.courseId}>
                    <td className="select-text py-1.5 pr-3 font-medium text-on-surface">{c.title}</td>
                    <td className="py-1.5 pr-3 text-on-surface-variant">{c.teacher || '-'}</td>
                    <td className="select-text py-1.5 font-mono text-[11px] text-on-surface-variant tnum">{c.courseId}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}

export { AgentLiveProgressCard, AgentToolTimeline as AgentToolCallsBlock };
export default AgentToolTimeline;
