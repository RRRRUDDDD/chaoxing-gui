import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Eye,
  Search,
} from 'lucide-react';
import { Badge, Button, Input, Progress } from '../../components/ui';
import { useKeyboardShortcut } from '../../hooks';
import { cn } from '../../lib/utils';
import { EbbinghausMiniChart } from './FsrsReviewPanel';
import {
  MASTERY_STYLES,
  buildNodeOutlineTree,
  predictNextReviewInterval,
} from './layout';
import type { ReviewQuality, StudyGraphNode } from './types';

export interface GraphOutlineReviewProps {
  nodes?: readonly StudyGraphNode[];
  selectedNodeId?: number | null;
  focusMode?: boolean;
  onEnterFocus?: () => void;
  onExitFocus?: () => void;
  onSelectNode?: (nodeId: number) => void;
  onReviewNode?: (nodeId: number, quality: ReviewQuality) => Promise<void> | void;
  onPracticeLinked?: (node: StudyGraphNode) => void;
}

export function GraphOutlineReview({
  nodes = [],
  selectedNodeId = null,
  focusMode = false,
  onEnterFocus,
  onExitFocus,
  onSelectNode,
  onReviewNode,
  onPracticeLinked,
}: GraphOutlineReviewProps) {
  const [search, setSearch] = useState('');
  const [cardIndex, setCardIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);

  const dueQueue = useMemo(
    () => [...nodes].sort((a, b) => (a.retention ?? 0) - (b.retention ?? 0)),
    [nodes],
  );

  const urgentCount = useMemo(
    () => nodes.filter((n) => (n.retention ?? 0) < 0.7).length,
    [nodes],
  );

  const outlineTree = useMemo(() => {
    const flat = buildNodeOutlineTree(nodes);
    const q = search.trim().toLowerCase();
    if (!q) return flat;
    return flat.filter(
      (n) => n.name.toLowerCase().includes(q) || (n.summary || '').toLowerCase().includes(q),
    );
  }, [nodes, search]);

  const safeCardIndex = dueQueue.length > 0 ? Math.min(cardIndex, dueQueue.length - 1) : 0;
  const currentCard = dueQueue[safeCardIndex] || null;

  const handleCardReview = async (quality: ReviewQuality) => {
    if (!currentCard) return;
    await onReviewNode?.(currentCard.id, quality);
    setRevealed(false);
    if (dueQueue.length > 1) {
      setCardIndex((prev) => (prev + 1) % dueQueue.length);
    }
  };

  useKeyboardShortcut(' ', () => setRevealed((v) => !v), {
    enabled: Boolean(focusMode && currentCard),
  });
  useKeyboardShortcut('1', () => void handleCardReview('poor'), {
    enabled: Boolean(focusMode && currentCard),
  });
  useKeyboardShortcut('2', () => void handleCardReview('fair'), {
    enabled: Boolean(focusMode && currentCard),
  });
  useKeyboardShortcut('3', () => void handleCardReview('good'), {
    enabled: Boolean(focusMode && currentCard),
  });

  if (focusMode) {
    if (!currentCard) {
      return (
        <div className="flex flex-col items-center justify-center rounded-[16px] bg-app-card-tonal px-6 py-14 text-center">
          <CheckCircle2 className="mb-3 h-10 w-10 text-tertiary" aria-hidden="true" />
          <p className="text-sm font-semibold text-on-surface">暂无可复习知识点</p>
          <Button type="button" size="sm" variant="tonal" className="mt-4" onClick={onExitFocus}>
            返回大纲
          </Button>
        </div>
      );
    }

    const poorInt = predictNextReviewInterval(currentCard.forgettingStage, 'poor');
    const fairInt = predictNextReviewInterval(currentCard.forgettingStage, 'fair');
    const goodInt = predictNextReviewInterval(currentCard.forgettingStage, 'good');
    const pct = Math.round((currentCard.retention || 0) * 100);
    const linkedCount = currentCard.questions?.length || 0;

    return (
      <div className="mx-auto max-w-xl space-y-4">
        <div className="flex items-center justify-between gap-2 text-xs">
          <Button type="button" size="sm" variant="text" onClick={onExitFocus}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            退出翻卡
          </Button>
          <span className="font-semibold text-on-surface tnum">
            到期翻卡 · 第 {safeCardIndex + 1} / {dueQueue.length} 项
          </span>
          <span className="hidden text-on-surface-variant sm:inline">快捷键 1 / 2 / 3</span>
        </div>

        <Progress
          value={Math.round(((safeCardIndex + 1) / dueQueue.length) * 100)}
          ariaLabel="翻卡复习进度"
          size="sm"
        />

        <div className="space-y-5 rounded-[16px] bg-app-card-tonal p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge variant={pct < 70 ? 'warning' : 'success'}>留存 {pct}%</Badge>
            {linkedCount > 0 && (
              <Badge variant="neutral">已关联 {linkedCount} 道题</Badge>
            )}
          </div>

          <div className="space-y-2 py-2 text-center">
            <h3 className="text-xl font-semibold text-on-surface">{currentCard.name}</h3>
            {!revealed && (
              <p className="text-xs text-on-surface-variant">先在脑中回想核心概念与常见考法，再展开核对</p>
            )}
          </div>

          {!revealed ? (
            <Button
              type="button"
              variant="tonal"
              className="w-full"
              onClick={() => setRevealed(true)}
            >
              <Eye className="h-4 w-4" aria-hidden="true" />
              展开核心笔记与遗忘曲线
            </Button>
          ) : (
            <div className="space-y-4 rounded-[12px] bg-app-canvas p-4">
              <p className="selectable-content text-sm leading-relaxed text-on-surface">
                {currentCard.summary || '暂无笔记，可在大纲或图谱中点击编辑补充。'}
              </p>
              <EbbinghausMiniChart
                stage={currentCard.forgettingStage}
                retention={currentCard.retention}
                nextReviewDue={currentCard.nextReviewDue}
              />
              {linkedCount > 0 && onPracticeLinked && (
                <Button
                  type="button"
                  size="sm"
                  variant="outlined"
                  className="w-full"
                  onClick={() => onPracticeLinked(currentCard)}
                >
                  <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  专练关联题（{linkedCount} 道）
                </Button>
              )}
            </div>
          )}

          <div className="grid grid-cols-3 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => void handleCardReview('poor')}
              className="md-state-layer flex min-h-[56px] flex-col items-center justify-center rounded-[16px] bg-error-container px-2 py-2.5 text-on-error-container"
            >
              <span className="text-sm font-semibold">不会</span>
              <span className="mt-0.5 text-[11px] opacity-85 tnum">{poorInt}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCardReview('fair')}
              className="md-state-layer flex min-h-[56px] flex-col items-center justify-center rounded-[16px] bg-warning-container px-2 py-2.5 text-on-warning-container"
            >
              <span className="text-sm font-semibold">模糊</span>
              <span className="mt-0.5 text-[11px] opacity-85 tnum">{fairInt}</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCardReview('good')}
              className="md-state-layer flex min-h-[56px] flex-col items-center justify-center rounded-[16px] bg-tertiary-container px-2 py-2.5 text-on-tertiary-container"
            >
              <span className="text-sm font-semibold">熟练</span>
              <span className="mt-0.5 text-[11px] opacity-85 tnum">{goodInt}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3.5">
      {nodes.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] bg-primary-container/45 px-4 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] bg-primary text-on-primary">
              <BookOpen className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold text-on-primary-container tnum">
                {urgentCount > 0 ? `${urgentCount} 个知识点留存低于 70% 待复习` : `共 ${nodes.length} 个知识点保持良好`}
              </p>
              <p className="text-xs text-on-surface-variant">按艾宾浩斯留存率从低到高依次翻卡打卡</p>
            </div>
          </div>
          <Button type="button" size="sm" variant="filled" onClick={() => { setCardIndex(0); setRevealed(false); onEnterFocus?.(); }}>
            开始翻卡复习
          </Button>
        </div>
      )}

      <div className="relative">
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
        <Input
          variant="pill"
          aria-label="搜索知识点大纲"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索知识点名称或笔记..."
          className="h-9 pl-10 text-xs"
        />
      </div>

      <div className="space-y-1.5 pr-0.5 lg:max-h-[460px] lg:overflow-y-auto">
        {outlineTree.length === 0 ? (
          <p className="py-12 text-center text-xs text-on-surface-variant">暂无匹配的知识点</p>
        ) : (
          outlineTree.map((node) => {
            const mastery = Math.max(0, Math.min(3, Number(node.mastery) || 0));
            const style = MASTERY_STYLES[mastery] || MASTERY_STYLES[0];
            const pct = Math.round((node.retention || 0) * 100);
            const active = selectedNodeId === node.id;

            return (
              <button
                key={node.id}
                type="button"
                onClick={() => onSelectNode?.(node.id)}
                style={{ paddingLeft: `${14 + Math.min(node.depth, 4) * 14}px` }}
                className={cn(
                  'md-state-layer flex w-full items-center justify-between gap-3 rounded-[14px] py-3 pr-3.5 text-left text-xs transition-colors',
                  active
                    ? 'bg-secondary-container text-on-secondary-container'
                    : 'bg-app-card-tonal text-on-surface hover:bg-surface-container-high',
                )}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <span
                    className="h-7 w-1 shrink-0 rounded-full"
                    style={{ backgroundColor: style.accent }}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-semibold">{node.name}</span>
                      <Badge variant={style.badgeVariant} size="sm">{style.label}</Badge>
                    </div>
                    {node.summary && (
                      <p className="mt-0.5 truncate text-[11px] opacity-80">{node.summary}</p>
                    )}
                  </div>
                </div>
                <div className="shrink-0 text-right tnum">
                  <p className={cn('font-semibold', pct < 70 ? 'text-warning' : 'text-on-surface')}>
                    {pct}%
                  </p>
                  <p className="text-[10px] opacity-75">阶段 {node.forgettingStage}/6</p>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export default GraphOutlineReview;
