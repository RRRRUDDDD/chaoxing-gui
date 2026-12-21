import { useState, useEffect, useMemo } from 'react';
import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import { aiApi } from '../../../api/aiApi';
import { ToggleSwitch } from '../aiShared';
import {
  Check, Edit3, GitBranch, Link2, MessageSquare, Search, Trash2, Unlink, X,
} from 'lucide-react';

export default function FsrsReviewPanel({
  subjectName,
  activeSubjectId,
  allNodes,
  selectedNode,
  selectedNodeEdges,
  autoNextDue,
  onAutoNextDueChange,
  onAskTutor,
  onSaveNodeEdit,
  onRequestDeleteNode,
  onClose,
  onReviewNode,
  onAddEdge,
  onDeleteEdge,
  onToggleLinkQuestion,
}) {
  const [editingNode, setEditingNode] = useState(null);
  const [edgeTarget, setEdgeTarget] = useState('');
  const [edgeRelation, setEdgeRelation] = useState('关联');
  const [showLinkPicker, setShowLinkPicker] = useState(false);
  const [linkQuery, setLinkQuery] = useState('');
  const [linkCandidates, setLinkCandidates] = useState([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);

  // Search local questions when linker picker is open
  useEffect(() => {
    if (!showLinkPicker) return undefined;
    let cancelled = false;
    const t = setTimeout(() => {
      setLoadingCandidates(true);
      aiApi.listQuestions({ keyword: linkQuery.trim(), page: 1, pageSize: 12 })
        .then((res) => { if (!cancelled) setLinkCandidates(res.items || []); })
        .catch(() => {})
        .finally(() => { if (!cancelled) setLoadingCandidates(false); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [showLinkPicker, linkQuery]);

  const linkedQuestionIds = useMemo(
    () => new Set((selectedNode?.questions || []).map((q) => q.id)),
    [selectedNode]
  );

  if (!selectedNode) return null;

  const handleSubmitEdit = async (e) => {
    e.preventDefault();
    if (!editingNode || !editingNode.name.trim()) return;
    const ok = await onSaveNodeEdit(editingNode);
    if (ok) setEditingNode(null);
  };

  const handleSubmitEdge = async () => {
    if (!edgeTarget) return;
    const ok = await onAddEdge(selectedNode.id, Number(edgeTarget), edgeRelation.trim() || '关联');
    if (ok) setEdgeTarget('');
  };

  return (
    <div className="flex flex-col space-y-3.5 rounded-xl border border-line bg-canvas/50 p-4 xl:col-span-5">
      <div className="flex items-start justify-between gap-2">
        {editingNode ? (
          <form onSubmit={handleSubmitEdit} className="w-full space-y-2">
            <Input
              value={editingNode.name}
              onChange={(e) => setEditingNode({ ...editingNode, name: e.target.value })}
              className="h-8 text-xs font-medium"
              required
            />
            <textarea
              rows={2}
              value={editingNode.summary}
              onChange={(e) => setEditingNode({ ...editingNode, summary: e.target.value })}
              placeholder="知识点核心概括..."
              className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="sm" variant="outline" onClick={() => setEditingNode(null)}>取消</Button>
              <Button type="submit" size="sm"><Check className="h-3.5 w-3.5" />保存</Button>
            </div>
          </form>
        ) : (
          <>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-ink">{selectedNode.name}</h3>
              <p className="mt-1 text-xs leading-relaxed text-body">
                {selectedNode.summary || '暂无概括，可点击右侧编辑补充核心笔记。'}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() =>
                  onAskTutor?.({
                    contextBadge: `知识点 · ${subjectName}`,
                    contextTitle: selectedNode.name,
                    subjectId: activeSubjectId,
                    autoSend: true,
                    prompt: `请用通俗易懂的方式帮我复习学科「${subjectName}」的知识点「${selectedNode.name}」${selectedNode.summary ? `（当前笔记：${selectedNode.summary}）` : ''}，总结核心考点、易混概念，并给出一道自测例题。`,
                  })
                }
                title="用快捷 AI 助教讲解该知识点"
                className="rounded-lg p-1.5 text-brand hover:bg-brand-soft"
              >
                <MessageSquare className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setEditingNode({ id: selectedNode.id, name: selectedNode.name, summary: selectedNode.summary || '', parentId: selectedNode.parentId })}
                title="编辑知识点"
                className="rounded-lg p-1.5 text-faint transition-colors hover:bg-surface hover:text-brand"
              >
                <Edit3 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onRequestDeleteNode(selectedNode)}
                title="删除节点"
                className="rounded-lg p-1.5 text-faint transition-colors hover:bg-surface hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onClose}
                title="关闭详情面板"
                className="rounded-lg p-1.5 text-faint transition-colors hover:bg-surface hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        )}
      </div>

      {/* 遗忘曲线连贯打卡 */}
      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3.5">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-ink tnum">
            记忆留存 {Math.round((selectedNode.retention || 0) * 100)}%
          </span>
          <span className="text-[11px] text-faint tnum">
            阶段 {selectedNode.forgettingStage}/6
            {selectedNode.nextReviewDue ? ` · 下次 ${selectedNode.nextReviewDue.slice(0, 10)}` : ''}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-soft">
          <div
            className="h-full rounded-full bg-brand transition-all"
            style={{ width: `${Math.max(4, Math.round((selectedNode.retention || 0) * 100))}%` }}
          />
        </div>
        <div className="grid grid-cols-3 gap-1.5 pt-1">
          <Button size="sm" variant="outline" onClick={() => void onReviewNode('poor')} className="text-xs">
            不会
          </Button>
          <Button size="sm" variant="outline" onClick={() => void onReviewNode('fair')} className="text-xs">
            有印象
          </Button>
          <Button size="sm" onClick={() => void onReviewNode('good')} className="text-xs">
            熟练掌握
          </Button>
        </div>
        {allNodes.length > 1 && (
          <div className="border-t border-line/70 pt-2">
            <ToggleSwitch
              id="study-auto-next-due"
              checked={autoNextDue}
              onChange={onAutoNextDueChange}
              label="打卡后自动跳下一个待复习节点"
            />
          </div>
        )}
      </div>

      {/* 关系连边管理 */}
      <div className="space-y-2.5 rounded-xl border border-line bg-surface p-3.5 text-xs">
        <p className="flex items-center gap-1.5 font-semibold text-ink">
          <GitBranch className="h-3.5 w-3.5 text-brand" />
          知识关联（{selectedNodeEdges.length}）
        </p>
        {selectedNodeEdges.length > 0 && (
          <div className="space-y-1">
            {selectedNodeEdges.map((edge) => (
              <div key={edge.id} className="flex items-center justify-between rounded-lg bg-canvas px-2.5 py-1.5">
                <span className="truncate text-body">
                  {edge.fromName} <span className="text-brand">→ {edge.relation || '关联'} →</span> {edge.toName}
                </span>
                <button
                  type="button"
                  onClick={() => void onDeleteEdge(edge.id)}
                  title="移除连边"
                  className="ml-2 shrink-0 text-faint hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-12 gap-1.5">
          <Select value={edgeTarget} onChange={(e) => setEdgeTarget(e.target.value)} className="col-span-6 h-8 text-xs">
            <option value="">连接到节点...</option>
            {allNodes.filter((n) => n.id !== selectedNode.id).map((n) => (
              <option key={n.id} value={n.id}>{n.name}</option>
            ))}
          </Select>
          <Input
            value={edgeRelation}
            onChange={(e) => setEdgeRelation(e.target.value)}
            placeholder="关系"
            className="col-span-3 h-8 text-xs"
          />
          <Button size="sm" variant="outline" className="col-span-3 h-8" onClick={handleSubmitEdge} disabled={!edgeTarget}>
            连接
          </Button>
        </div>
      </div>

      {/* 关联题库题目（支持原地搜索关联与解除） */}
      <div className="space-y-2 rounded-xl border border-line bg-surface p-3.5 text-xs">
        <div className="flex items-center justify-between">
          <p className="flex items-center gap-1.5 font-semibold text-ink">
            <Link2 className="h-3.5 w-3.5 text-brand" />
            关联题库题目（{selectedNode.questions?.length || 0}）
          </p>
          <button
            type="button"
            onClick={() => setShowLinkPicker((v) => !v)}
            className="text-[11px] font-medium text-brand hover:underline"
          >
            {showLinkPicker ? '收起选词' : '+ 关联题目'}
          </button>
        </div>

        {showLinkPicker && (
          <div className="space-y-2 rounded-lg border border-line bg-canvas p-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <Input
                value={linkQuery}
                onChange={(e) => setLinkQuery(e.target.value)}
                placeholder="搜索本地题库并一键关联..."
                className="h-8 bg-surface pl-7 text-xs"
              />
            </div>
            {loadingCandidates ? (
              <p className="py-2 text-center text-[11px] text-faint">搜索中...</p>
            ) : linkCandidates.length === 0 ? (
              <p className="py-2 text-center text-[11px] text-faint">暂无匹配题目</p>
            ) : (
              <div className="max-h-36 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-surface">
                {linkCandidates.map((q) => {
                  const linked = linkedQuestionIds.has(q.id);
                  return (
                    <div key={q.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                      <span className="truncate text-[11px] text-ink">{q.question}</span>
                      <button
                        type="button"
                        onClick={() => void onToggleLinkQuestion(q.id, linked)}
                        className={`shrink-0 rounded px-2 py-0.5 text-[10px] font-medium transition ${
                          linked
                            ? 'bg-success/10 text-success-ink hover:bg-danger/10 hover:text-danger'
                            : 'bg-brand-soft text-brand hover:bg-brand hover:text-white'
                        }`}
                      >
                        {linked ? '已关联' : '关联'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {selectedNode.questions?.length > 0 ? (
          <div className="max-h-40 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-canvas/40">
            {selectedNode.questions.map((q) => (
              <div key={q.id} className="flex items-start justify-between gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink">{q.question}</p>
                  <p className="mt-0.5 text-success-ink">答：{q.answer}</p>
                </div>
                <button
                  type="button"
                  onClick={() => void onToggleLinkQuestion(q.id, true)}
                  title="取消关联此题"
                  className="shrink-0 rounded p-1 text-faint transition-colors hover:bg-surface hover:text-danger"
                >
                  <Unlink className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        ) : !showLinkPicker && (
          <p className="text-[11px] text-faint">暂未关联题目，点击右上角「+ 关联题目」可绑定本地原题。</p>
        )}
      </div>
    </div>
  );
}
