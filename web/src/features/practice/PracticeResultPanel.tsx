import { useMemo, useState } from 'react';
import {
  BrainCircuit,
  CheckCircle2,
  Link2,
  Loader2,
  Search,
  XCircle,
} from 'lucide-react';
import {
  Button,
  Input,
  MarkdownContent,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SourceChip,
} from '../../components/ui';
import { cn } from '../../lib/utils';
import type { PracticeGraphNodeInfo, PracticeSubmitResult } from './practiceHelpers';

export interface PracticeResultPanelProps {
  submitted: PracticeSubmitResult | null;
  aiExplain?: string;
  currentExplanation?: string;
  linkedNodes?: PracticeGraphNodeInfo[];
  allGraphNodes?: PracticeGraphNodeInfo[];
  linkingNodeId?: number | null;
  onOpenGraphNode?: (node: PracticeGraphNodeInfo) => void;
  onLinkGraphNode?: (node: PracticeGraphNodeInfo) => void | Promise<void>;
}

export function PracticeResultPanel({
  submitted,
  aiExplain,
  currentExplanation,
  linkedNodes = [],
  allGraphNodes = [],
  linkingNodeId = null,
  onOpenGraphNode,
  onLinkGraphNode,
}: PracticeResultPanelProps) {
  const [nodePickerOpen, setNodePickerOpen] = useState(false);
  const [nodeSearch, setNodeSearch] = useState('');

  const linkedNodeIds = useMemo(() => new Set(linkedNodes.map((n) => n.nodeId)), [linkedNodes]);
  const filteredGraphNodes = useMemo(() => {
    const q = nodeSearch.trim().toLowerCase();
    const list = allGraphNodes.filter((n) => !linkedNodeIds.has(n.nodeId));
    if (!q) return list.slice(0, 12);
    return list
      .filter((n) => n.nodeName.toLowerCase().includes(q) || (n.subjectName || '').toLowerCase().includes(q))
      .slice(0, 12);
  }, [allGraphNodes, linkedNodeIds, nodeSearch]);

  if (!submitted) {
    if (!aiExplain) return null;
    return (
      <div className="rounded-[12px] bg-app-canvas p-4 text-on-surface">
        <p className="mb-1.5 text-xs font-semibold text-primary">AI 思路解析</p>
        <MarkdownContent content={aiExplain} />
      </div>
    );
  }

  return (
    <div
      className={cn(
        'space-y-3 rounded-[12px] p-4 text-sm',
        submitted.isCorrect
          ? 'bg-tertiary-container/50 text-on-tertiary-container'
          : 'bg-error-container/55 text-on-error-container',
      )}
    >
      <div className="flex items-center gap-2 font-semibold">
        {submitted.isCorrect ? (
          <CheckCircle2 className="h-4 w-4 text-tertiary" aria-hidden="true" />
        ) : (
          <XCircle className="h-4 w-4 text-error" aria-hidden="true" />
        )}
        <span>{submitted.isCorrect ? '回答正确，掌握度已提升' : '回答有误，已加入错题强化'}</span>
      </div>

      <p className="selectable-content text-xs text-on-surface">
        参考答案：<strong className="font-semibold">{submitted.correctAnswer}</strong>
      </p>

      {(aiExplain || submitted.explanation || currentExplanation) && (
        <div className="rounded-[12px] bg-app-canvas p-3.5 text-on-surface">
          <p className="mb-1.5 text-xs font-semibold">题目解析</p>
          <MarkdownContent content={aiExplain || submitted.explanation || currentExplanation || ''} />
        </div>
      )}

      {/* 判错与答题后的关联知识图谱节点联动 */}
      <div className="flex flex-wrap items-center gap-2 border-t border-outline-variant/40 pt-3">
        <span className="inline-flex items-center gap-1 text-xs font-medium text-on-surface-variant">
          <BrainCircuit className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          关联知识点
        </span>

        {linkedNodes.map((node) => (
          <SourceChip
            key={node.nodeId}
            icon={<BrainCircuit className="h-3.5 w-3.5 text-primary" />}
            onClick={() => onOpenGraphNode?.(node)}
          >
            {node.nodeName} · 留存 {Math.round((node.retention || 0) * 100)}%
          </SourceChip>
        ))}

        <Popover open={nodePickerOpen} onOpenChange={setNodePickerOpen}>
          <PopoverTrigger asChild>
            <Button type="button" size="sm" variant="text" className="h-7 px-2 text-xs">
              <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
              关联到知识节点
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-72 space-y-2.5 p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
              <Input
                aria-label="搜索知识图谱节点"
                value={nodeSearch}
                onChange={(e) => setNodeSearch(e.target.value)}
                placeholder="搜索知识点名称..."
                className="h-8 pl-8 text-xs"
              />
            </div>
            {filteredGraphNodes.length === 0 ? (
              <p className="py-3 text-center text-xs text-on-surface-variant">
                {allGraphNodes.length === 0 ? '暂无知识图谱节点，请先在图谱页创建' : '无更多可关联节点'}
              </p>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto">
                {filteredGraphNodes.map((item) => (
                  <button
                    key={item.nodeId}
                    type="button"
                    disabled={linkingNodeId === item.nodeId}
                    onClick={async () => {
                      await onLinkGraphNode?.(item);
                      setNodePickerOpen(false);
                    }}
                    className="md-state-layer flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs text-on-surface hover:bg-secondary-container/60"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{item.nodeName}</span>
                      <span className="ml-1.5 text-[11px] text-on-surface-variant">{item.subjectName}</span>
                    </span>
                    {linkingNodeId === item.nodeId ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <span className="shrink-0 text-primary">关联</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}

export default PracticeResultPanel;
