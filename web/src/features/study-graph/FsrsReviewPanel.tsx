import { useId, useState } from 'react';
import {
  Check,
  ClipboardCheck,
  Edit3,
  MessageSquare,
  Trash2,
  X,
} from 'lucide-react';
import { Button, Input, Label, Switch, Textarea } from '../../components/ui';
import { cn } from '../../lib/utils';
import { EbbinghausMiniChart } from './EbbinghausMiniChart';
import { NodeConnectionsSection } from './NodeConnectionsSection';
import { predictNextReviewInterval } from './layout';
import type {
  EditingGraphNode,
  FsrsAskTutorPayload,
  NamedStudyGraphEdge,
  ReviewQuality,
  StudyGraphNode,
} from './types';

export { EbbinghausMiniChart };

export interface FsrsReviewPanelProps {
  subjectName: string;
  activeSubjectId: number | null;
  allNodes?: StudyGraphNode[];
  selectedNode: StudyGraphNode | null;
  selectedNodeEdges?: NamedStudyGraphEdge[];
  autoNextDue?: boolean;
  onAutoNextDueChange?: (checked: boolean) => void;
  onAskTutor?: (payload: FsrsAskTutorPayload) => void;
  onPracticeLinked?: (node: StudyGraphNode) => void;
  onSaveNodeEdit?: (editingNode: EditingGraphNode) => Promise<boolean> | boolean | void;
  onRequestDeleteNode?: (node: StudyGraphNode) => void;
  onClose?: () => void;
  embeddedInSheet?: boolean;
  onReviewNode?: (quality: ReviewQuality) => Promise<void> | void;
  onAddEdge?: (fromId: number, toId: number, relation: string) => Promise<boolean> | boolean | void;
  onDeleteEdge?: (edgeId: number) => Promise<void> | void;
  onToggleLinkQuestion?: (questionId: number, currentlyLinked: boolean) => Promise<void> | void;
}

export function FsrsReviewPanel({
  subjectName,
  activeSubjectId,
  allNodes = [],
  selectedNode,
  selectedNodeEdges = [],
  autoNextDue = true,
  onAutoNextDueChange,
  onAskTutor,
  onPracticeLinked,
  onSaveNodeEdit,
  onRequestDeleteNode,
  onClose,
  embeddedInSheet = false,
  onReviewNode,
  onAddEdge,
  onDeleteEdge,
  onToggleLinkQuestion,
}: FsrsReviewPanelProps) {
  const [editingNode, setEditingNode] = useState<EditingGraphNode | null>(null);
  const autoNextId = useId();

  if (!selectedNode) return null;

  const poorInterval = predictNextReviewInterval(selectedNode.forgettingStage, 'poor');
  const fairInterval = predictNextReviewInterval(selectedNode.forgettingStage, 'fair');
  const goodInterval = predictNextReviewInterval(selectedNode.forgettingStage, 'good');
  const linkedCount = selectedNode.questions?.length || 0;

  return (
    <div className="flex flex-col space-y-3.5 rounded-[16px] bg-app-card-tonal p-4">
      <div className="flex items-start justify-between gap-2">
        {editingNode ? (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!editingNode.name.trim()) return;
              const ok = await onSaveNodeEdit?.(editingNode);
              if (ok) setEditingNode(null);
            }}
            className="w-full space-y-2"
          >
            <Input
              aria-label="编辑知识点名称"
              value={editingNode.name}
              onChange={(e) => setEditingNode({ ...editingNode, name: e.target.value })}
              className="h-9 text-xs font-medium"
              required
            />
            <Textarea
              aria-label="编辑知识点笔记"
              rows={2}
              value={editingNode.summary}
              onChange={(e) => setEditingNode({ ...editingNode, summary: e.target.value })}
              placeholder="知识点核心概括..."
              className="text-xs"
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="sm" variant="text" onClick={() => setEditingNode(null)}>取消</Button>
              <Button type="submit" size="sm" variant="filled">
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                保存
              </Button>
            </div>
          </form>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              {!embeddedInSheet && (
                <h3 className="text-[15px] font-semibold text-on-surface">{selectedNode.name}</h3>
              )}
              <p className={cn('selectable-content text-xs leading-relaxed text-on-surface-variant', !embeddedInSheet && 'mt-1')}>
                {selectedNode.summary || '暂无笔记，可点击编辑补充核心考点与易错点。'}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="问 AI 助手"
                title="问助手"
                onClick={() => onAskTutor?.({
                  id: `graph-node-${selectedNode.id}`,
                  type: 'graph',
                  label: `${subjectName} · ${selectedNode.name}`,
                  subjectId: activeSubjectId,
                  prompt: `请帮我复习学科「${subjectName}」的知识点「${selectedNode.name}」${selectedNode.summary ? `（当前笔记：${selectedNode.summary}）` : ''}，梳理核心考点与易混点，并给出一道自测题。`,
                })}
              >
                <MessageSquare className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="编辑节点"
                title="编辑节点"
                onClick={() => setEditingNode({ id: selectedNode.id, name: selectedNode.name, summary: selectedNode.summary || '', parentId: selectedNode.parentId })}
              >
                <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="删除节点"
                title="删除节点"
                className="hover:text-error"
                onClick={() => onRequestDeleteNode?.(selectedNode)}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
              {onClose && !embeddedInSheet && (
                <Button type="button" size="icon-sm" variant="ghost" aria-label="关闭节点面板" onClick={onClose}>
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          </>
        )}
      </div>

      {linkedCount > 0 && onPracticeLinked && (
        <Button type="button" size="sm" variant="tonal" className="w-full justify-center" onClick={() => onPracticeLinked(selectedNode)}>
          <ClipboardCheck className="h-4 w-4" aria-hidden="true" />
          专练关联题（{linkedCount} 道）
        </Button>
      )}

      <div className="space-y-3 rounded-[12px] bg-app-canvas p-3.5">
        <EbbinghausMiniChart
          stage={selectedNode.forgettingStage}
          retention={selectedNode.retention}
          nextReviewDue={selectedNode.nextReviewDue}
        />

        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={() => void onReviewNode?.('poor')}
            className="md-state-layer flex flex-col items-center rounded-[12px] bg-error-container px-2 py-2 text-on-error-container"
          >
            <span className="text-xs font-semibold">不会</span>
            <span className="mt-0.5 text-[10px] opacity-85 tnum">{poorInterval}</span>
          </button>
          <button
            type="button"
            onClick={() => void onReviewNode?.('fair')}
            className="md-state-layer flex flex-col items-center rounded-[12px] bg-warning-container px-2 py-2 text-on-warning-container"
          >
            <span className="text-xs font-semibold">模糊</span>
            <span className="mt-0.5 text-[10px] opacity-85 tnum">{fairInterval}</span>
          </button>
          <button
            type="button"
            onClick={() => void onReviewNode?.('good')}
            className="md-state-layer flex flex-col items-center rounded-[12px] bg-tertiary-container px-2 py-2 text-on-tertiary-container"
          >
            <span className="text-xs font-semibold">熟练</span>
            <span className="mt-0.5 text-[10px] opacity-85 tnum">{goodInterval}</span>
          </button>
        </div>

        {allNodes.length > 1 && (
          <div className="flex items-center gap-2.5 border-t border-outline-variant/50 pt-2.5">
            <Switch id={autoNextId} size="sm" checked={autoNextDue} onCheckedChange={onAutoNextDueChange} />
            <Label htmlFor={autoNextId} className="cursor-pointer text-xs font-normal text-on-surface-variant">
              打卡后自动跳下一到期节点
            </Label>
          </div>
        )}
      </div>

      <NodeConnectionsSection
        selectedNode={selectedNode}
        allNodes={allNodes}
        selectedNodeEdges={selectedNodeEdges}
        onAddEdge={onAddEdge}
        onDeleteEdge={onDeleteEdge}
        onToggleLinkQuestion={onToggleLinkQuestion}
      />
    </div>
  );
}

export default FsrsReviewPanel;
