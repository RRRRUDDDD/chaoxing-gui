import { useEffect, useMemo, useState } from 'react';
import { GitBranch, Link2, Search, Unlink, X } from 'lucide-react';
import { aiApi } from '../../api/aiApi';
import { Button, Input, Select } from '../../components/ui';
import type { NamedStudyGraphEdge, QuestionCandidate, StudyGraphNode } from './types';

interface QuestionListResponse {
  items?: QuestionCandidate[];
}

export interface NodeConnectionsSectionProps {
  selectedNode: StudyGraphNode;
  allNodes?: StudyGraphNode[];
  selectedNodeEdges?: NamedStudyGraphEdge[];
  onAddEdge?: (fromId: number, toId: number, relation: string) => Promise<boolean> | boolean | void;
  onDeleteEdge?: (edgeId: number) => Promise<void> | void;
  onToggleLinkQuestion?: (questionId: number, currentlyLinked: boolean) => Promise<void> | void;
}

export function NodeConnectionsSection({
  selectedNode,
  allNodes = [],
  selectedNodeEdges = [],
  onAddEdge,
  onDeleteEdge,
  onToggleLinkQuestion,
}: NodeConnectionsSectionProps) {
  const [edgeTarget, setEdgeTarget] = useState('');
  const [edgeRelation, setEdgeRelation] = useState('关联');
  const [showLinkPicker, setShowLinkPicker] = useState(false);
  const [linkQuery, setLinkQuery] = useState('');
  const [linkCandidates, setLinkCandidates] = useState<QuestionCandidate[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);

  useEffect(() => {
    if (!showLinkPicker) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoadingCandidates(true);
      aiApi
        .listQuestions<QuestionListResponse>({ keyword: linkQuery.trim(), page: 1, pageSize: 12 })
        .then((res) => {
          if (!cancelled) setLinkCandidates(res?.items || []);
        })
        .catch(() => {})
        .finally(() => { if (!cancelled) setLoadingCandidates(false); });
    }, 200);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [showLinkPicker, linkQuery]);

  const linkedQuestionIds = useMemo(
    () => new Set((selectedNode?.questions || []).map((q) => q.id)),
    [selectedNode],
  );
  const linkedQuestions = selectedNode?.questions || [];
  const linkedCount = linkedQuestions.length;

  return (
    <>
      <div className="space-y-2.5 rounded-[12px] bg-app-canvas p-3.5 text-xs">
        <p className="flex items-center gap-1.5 font-semibold text-on-surface">
          <GitBranch className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          知识连边（{selectedNodeEdges.length}）
        </p>
        {selectedNodeEdges.length > 0 && (
          <div className="space-y-1">
            {selectedNodeEdges.map((edge) => (
              <div key={edge.id} className="flex items-center justify-between rounded-[10px] bg-app-card-tonal px-2.5 py-1.5">
                <span className="truncate text-on-surface-variant">
                  {edge.fromName} <span className="text-primary">→ {edge.relation || '关联'} →</span> {edge.toName}
                </span>
                <button
                  type="button"
                  onClick={() => void onDeleteEdge?.(edge.id)}
                  aria-label="移除连边"
                  className="ml-2 shrink-0 rounded-full p-0.5 text-on-surface-variant hover:text-error"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-12 gap-1.5">
          <Select aria-label="选择目标节点" value={edgeTarget} onChange={(e) => setEdgeTarget(e.target.value)} className="col-span-6 h-8 text-xs">
            <option value="">连接到节点...</option>
            {allNodes.filter((n) => n.id !== selectedNode.id).map((n) => (
              <option key={n.id} value={n.id}>{n.name}</option>
            ))}
          </Select>
          <Input aria-label="连边关系名称" value={edgeRelation} onChange={(e) => setEdgeRelation(e.target.value)} placeholder="关系" className="col-span-3 h-8 text-xs" />
          <Button
            type="button"
            size="sm"
            variant="outlined"
            className="col-span-3 h-8 px-2"
            disabled={!edgeTarget}
            onClick={async () => {
              if (!edgeTarget) return;
              const ok = await onAddEdge?.(selectedNode.id, Number(edgeTarget), edgeRelation.trim() || '关联');
              if (ok) setEdgeTarget('');
            }}
          >
            连接
          </Button>
        </div>
      </div>

      <div className="space-y-2 rounded-[12px] bg-app-canvas p-3.5 text-xs">
        <div className="flex items-center justify-between">
          <p className="flex items-center gap-1.5 font-semibold text-on-surface">
            <Link2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            关联题库题目（{linkedCount}）
          </p>
          <Button type="button" size="sm" variant="text" className="h-7 px-2 text-xs" onClick={() => setShowLinkPicker((v) => !v)}>
            {showLinkPicker ? '收起' : '+ 关联题目'}
          </Button>
        </div>

        {showLinkPicker && (
          <div className="space-y-2 rounded-[12px] bg-app-card-tonal p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
              <Input
                aria-label="搜索题库题目进行关联"
                value={linkQuery}
                onChange={(e) => setLinkQuery(e.target.value)}
                placeholder="搜索本地题库一键关联..."
                className="h-8 pl-8 text-xs"
              />
            </div>
            {loadingCandidates ? (
              <p className="py-2 text-center text-[11px] text-on-surface-variant">搜索中...</p>
            ) : linkCandidates.length === 0 ? (
              <p className="py-2 text-center text-[11px] text-on-surface-variant">暂无匹配题目</p>
            ) : (
              <div className="max-h-36 space-y-1 overflow-y-auto">
                {linkCandidates.map((q) => {
                  const linked = linkedQuestionIds.has(q.id);
                  return (
                    <div key={q.id} className="flex items-center justify-between gap-2 rounded-[8px] bg-app-canvas px-2.5 py-1.5">
                      <span className="truncate text-[11px] text-on-surface">{q.question}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant={linked ? 'error-tonal' : 'tonal'}
                        className="h-6 px-2 text-[10px]"
                        onClick={() => void onToggleLinkQuestion?.(q.id, linked)}
                      >
                        {linked ? '解绑' : '关联'}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {linkedCount > 0 ? (
          <div className="max-h-40 space-y-1.5 overflow-y-auto">
            {linkedQuestions.map((q) => (
              <div key={q.id} className="flex items-start justify-between gap-2 rounded-[10px] bg-app-card-tonal px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="selectable-content font-medium text-on-surface">{q.question}</p>
                  <p className="mt-0.5 text-tertiary">答：{q.answer}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void onToggleLinkQuestion?.(q.id, true)}
                  aria-label="取消关联此题"
                  className="shrink-0 rounded-full p-1 text-on-surface-variant hover:text-error"
                >
                  <Unlink className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        ) : !showLinkPicker && (
          <p className="text-[11px] text-on-surface-variant">暂未关联题目，点击「+ 关联题目」即可原地绑定本地原题。</p>
        )}
      </div>
    </>
  );
}

export default NodeConnectionsSection;
