import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useInRouterContext, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { ClipboardCheck, Grid2x2, History, Loader2, RefreshCw, SearchCheck } from 'lucide-react';
import {
  Button,
  EmptyState,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ResponsiveSheet,
  SegmentedButton,
  Select,
} from '../../components/ui';
import { useIsMobileSheet, useKeyboardShortcut } from '../../hooks';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { PracticeHistorySheet } from './PracticeHistorySheet';
import { AnswerCardMatrix, PracticeMobileBar } from './PracticeMobileBar';
import { PracticeQuestionCard } from './PracticeQuestionCard';
import {
  PRACTICE_MODES,
  QUESTION_TYPE_OPTIONS,
  stripOptionPrefix,
  type PracticeAskTutorPayload,
  type PracticeIntent,
  type PracticeToastType,
  type PracticeWorkspaceStats,
} from './practiceHelpers';
import { usePracticeState } from './usePracticeState';

interface RouterBridgeProps {
  navRef: MutableRefObject<NavigateFunction | null>;
  onRouteState: (state: unknown) => void;
}

function RouterBridge({ navRef, onRouteState }: RouterBridgeProps) {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    navRef.current = navigate;
    return () => { navRef.current = null; };
  }, [navigate, navRef]);
  useEffect(() => {
    if (location.state) onRouteState(location.state);
  }, [location.state, onRouteState]);
  return null;
}

export interface PracticeAskTutorOptions {
  contextBadge: string;
  contextTitle: string;
  autoSend: boolean;
  prompt: string;
}

export interface PracticePageProps {
  embedded?: boolean;
  workspaceStats?: PracticeWorkspaceStats;
  onSwitchTab?: (tab: string, state?: Record<string, unknown>) => void;
  isActive?: boolean;
  intent?: PracticeIntent;
  onStatsChanged?: () => void;
  onNavigate?: (tab: string, state?: Record<string, unknown>) => void;
  onAskTutor?: (options: PracticeAskTutorOptions) => void;
  onToast?: (message: string, type?: PracticeToastType) => void;
}

export function PracticePage({
  embedded = false,
  workspaceStats,
  onSwitchTab,
  isActive = true,
  intent,
  onStatsChanged,
  onNavigate,
  onAskTutor,
  onToast,
}: PracticePageProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const isMobileSheet = useIsMobileSheet();
  const copilotOpen = useUiStore((s) => s.copilotOpen);
  const openCopilot = useUiStore((s) => s.openCopilot);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const p = usePracticeState({ intent, onStatsChanged, onToast });

  const switchCompanionTab = (tab: string, state?: Record<string, unknown>, legacyTab?: string) => {
    if (onSwitchTab) onSwitchTab(tab, state);
    else if (navRef.current) navRef.current(`/companion/${tab}`, { state });
    else onNavigate?.(legacyTab || tab, state);
  };

  const shortcutsEnabled = Boolean(
    isActive && p.current && !historyOpen && !p.showCorrection && !matrixOpen && !copilotOpen,
  );

  useKeyboardShortcut('ArrowLeft', p.handlePrev, { enabled: shortcutsEnabled && p.index > 0 });
  useKeyboardShortcut('ArrowRight', p.handleNext, { enabled: shortcutsEnabled && p.index + 1 < p.queue.length });
  useKeyboardShortcut('Enter', () => {
    if (p.currentRec.submitted) p.handleNext();
    else if (p.currentUserAnswer) void p.handleSubmit();
  }, { enabled: shortcutsEnabled });
  useKeyboardShortcut('e', () => void p.handleExplain(), { enabled: shortcutsEnabled });
  useKeyboardShortcut(['1', '2', '3', '4', '5', '6', 'a', 'b', 'c', 'd', 'f', 't'], (e: KeyboardEvent) => {
    if (p.currentRec.submitted) return;
    const key = e.key.toLowerCase();
    if (p.isJudgement) {
      if (key === '1' || key === 't') p.updateCurrentRec({ singleAnswer: '正确' });
      else if (key === '2' || key === 'f') p.updateCurrentRec({ singleAnswer: '错误' });
      return;
    }
    if (!p.hasChoices || !p.optionLines.length) return;
    const optIdx = /^[1-6]$/.test(key) ? Number(key) - 1 : /^[a-f]$/.test(key) ? key.charCodeAt(0) - 97 : -1;
    if (optIdx < 0 || optIdx >= p.optionLines.length) return;
    const stripped = stripOptionPrefix(p.optionLines[optIdx]);
    if (p.isMultiple) {
      p.updateCurrentRec((rec) => ({
        ...rec,
        multiAnswers: rec.multiAnswers.includes(stripped)
          ? rec.multiAnswers.filter((x) => x !== stripped)
          : [...rec.multiAnswers, stripped],
      }));
    } else {
      p.updateCurrentRec({ singleAnswer: stripped });
    }
  }, { enabled: shortcutsEnabled && !p.currentRec.submitted && (p.isJudgement || p.hasChoices) });

  const askTutor = (payload: PracticeAskTutorPayload) => {
    if (onAskTutor) onAskTutor({ contextBadge: '刷题辅导', contextTitle: payload.label, autoSend: true, prompt: payload.prompt });
    else openCopilot({ sourceChip: { id: payload.id, type: 'question', label: payload.label }, prompt: payload.prompt });
  };

  const progressPct = p.queue.length > 0 ? Math.round((p.sessionScore.answered / p.queue.length) * 100) : 0;

  return (
    <div className={cn('w-full space-y-4 p-4 pb-36 sm:p-5 min-[600px]:pb-20', embedded ? 'md:pb-6' : 'md:pb-8')}>
      {inRouter && <RouterBridge navRef={navRef} onRouteState={p.applyRouteState} />}

      {p.errorMsg && (
        <div role="alert" className="flex items-center justify-between rounded-[16px] bg-error-container px-4 py-2.5 text-xs text-on-error-container">
          <span>{p.errorMsg}</span>
          <Button type="button" size="sm" variant="text" onClick={() => p.setErrorMsg('')}>关闭</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] bg-app-card-tonal px-3.5 py-2.5">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <div className="no-scrollbar max-w-full overflow-x-auto">
            <SegmentedButton ariaLabel="刷题模式" size="sm" options={PRACTICE_MODES} value={p.mode} onChange={(v) => { p.setLinkedFilterIds(null); p.setMode(String(v)); }} />
          </div>
          <Select aria-label="练习目录" value={p.folderId} onChange={(e) => { p.setLinkedFilterIds(null); p.setFolderId(e.target.value); }} className="h-8 w-36 bg-app-canvas text-base [@media(pointer:fine)]:text-xs">
            <option value="-1">全部目录</option>
            {p.folders.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.questionCount})</option>)}
          </Select>
          <Select aria-label="练习题型" value={p.qType} onChange={(e) => p.setQType(e.target.value)} className="h-8 w-28 bg-app-canvas text-base [@media(pointer:fine)]:text-xs">
            <option value="all">全部题型</option>
            {QUESTION_TYPE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </Select>
          <Button type="button" size="sm" variant="outlined" className="h-8" onClick={() => void p.loadQueue()} disabled={p.loading}>
            <RefreshCw className={cn('h-3.5 w-3.5', p.loading && 'animate-spin')} aria-hidden="true" />
            换一批
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="hidden rounded-full bg-app-canvas px-2.5 py-1 text-on-surface-variant tnum xl:inline-flex">
            累计 {p.history.total} 题 · 正确率 {p.history.accuracy}%
          </span>

          {p.queue.length > 0 && (
            isMobileSheet ? (
              <Button type="button" size="sm" variant="tonal" className="h-8 px-2.5 text-xs" onClick={() => setMatrixOpen(true)}>
                <Grid2x2 className="h-3.5 w-3.5" aria-hidden="true" />
                答题卡
              </Button>
            ) : (
              <Popover open={matrixOpen} onOpenChange={setMatrixOpen}>
                <PopoverTrigger asChild>
                  <Button type="button" size="sm" variant="tonal" className="h-8 px-2.5 text-xs">
                    <Grid2x2 className="h-3.5 w-3.5" aria-hidden="true" />
                    答题卡
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 space-y-2.5">
                  <p className="text-xs font-semibold text-on-surface">答题卡矩阵（点击跳题）</p>
                  <AnswerCardMatrix queue={p.queue} records={p.records} currentIndex={p.index} onSelect={(i) => { setMatrixOpen(false); p.goToIndex(i); }} />
                </PopoverContent>
              </Popover>
            )
          )}

          <Button type="button" size="sm" variant="tonal" className="h-8 px-2.5 text-xs" onClick={() => setHistoryOpen(true)}>
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            练习记录
          </Button>
        </div>
      </div>

      {p.linkedNodeTitle && p.linkedFilterIds && (
        <div className="flex items-center justify-between rounded-[14px] bg-primary-container/45 px-4 py-2 text-xs text-on-primary-container">
          <span>当前正在专练知识点「{p.linkedNodeTitle}」关联题目</span>
          <Button type="button" size="sm" variant="text" onClick={() => { p.setLinkedFilterIds(null); p.setLinkedNodeTitle(''); }}>
            退出专练
          </Button>
        </div>
      )}

      {p.loading ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-[16px] bg-app-card-tonal py-20 text-xs text-on-surface-variant">
          <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden="true" />
          <span>正在编排练习队列...</span>
        </div>
      ) : !p.current ? (
        <div className="rounded-[16px] bg-app-card-tonal">
          <EmptyState
            icon={ClipboardCheck}
            title="当前条件下没有可练习的题目"
            description={
              (workspaceStats?.totalQuestions ?? 0) > 0
                ? `题库中共有 ${workspaceStats?.totalQuestions} 道题目，可切换目录、题型或刷题模式继续练习。`
                : '请先在题库管理添加或导入题目，或切换其他刷题模式与目录。'
            }
            action={(
              <Button size="sm" onClick={() => switchCompanionTab('bank', undefined, 'questions')}>
                前往题库管理
              </Button>
            )}
            secondaryAction={(
              <Button size="sm" variant="tonal" onClick={() => switchCompanionTab('query', undefined, 'query')}>
                <SearchCheck className="h-3.5 w-3.5" aria-hidden="true" />
                去在线查题
              </Button>
            )}
          />
        </div>
      ) : (
        <div
          className="mx-auto max-w-[780px]"
          onTouchStart={(e) => {
            const touch = e.touches?.[0];
            if (!touch || touch.clientX < 24) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
            let el: HTMLElement | null = target;
            while (el && el !== e.currentTarget) {
              if (el.scrollWidth > el.clientWidth + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowX || '')) {
                return;
              }
              el = el.parentElement;
            }
            touchStartRef.current = { x: touch.clientX, y: touch.clientY };
          }}
          onTouchEnd={(e) => {
            if (!touchStartRef.current) return;
            const touch = e.changedTouches?.[0];
            if (!touch) return;
            const dx = touch.clientX - touchStartRef.current.x;
            const dy = touch.clientY - touchStartRef.current.y;
            touchStartRef.current = null;
            if (window.getSelection?.()?.toString().trim()) return;
            if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
              if (dx < 0 && p.index + 1 < p.queue.length) p.handleNext();
              else if (dx > 0 && p.index > 0) p.handlePrev();
            }
          }}
        >
          <PracticeQuestionCard
            question={p.current}
            record={p.currentRec}
            questionIndex={p.index}
            queueLength={p.queue.length}
            sessionScore={p.sessionScore}
            progressPct={progressPct}
            autoAdvance={p.autoAdvance}
            onAutoAdvanceChange={p.setAutoAdvance}
            optionLines={p.optionLines}
            isJudgement={p.isJudgement}
            isMultiple={p.isMultiple}
            hasChoices={p.hasChoices}
            canPrev={p.index > 0}
            canNext={p.queue.length > 1}
            hasMoreInQueue={p.index + 1 < p.queue.length}
            submitting={p.submitting}
            explaining={p.explaining}
            currentUserAnswer={p.currentUserAnswer}
            showCorrection={p.showCorrection}
            fixAnswer={p.fixAnswer}
            fixExplanation={p.fixExplanation}
            savingFix={p.savingFix}
            linkedNodes={p.currentLinkedNodes}
            allGraphNodes={p.allGraphNodes}
            linkingNodeId={p.linkingNodeId}
            onSelectSingle={(val) => p.updateCurrentRec({ singleAnswer: val })}
            onToggleMulti={(val) => p.updateCurrentRec((rec) => ({
              ...rec,
              multiAnswers: rec.multiAnswers.includes(val) ? rec.multiAnswers.filter((x) => x !== val) : [...rec.multiAnswers, val],
            }))}
            onTextChange={(val) => p.updateCurrentRec({ textAnswer: val })}
            onSubmit={p.handleSubmit}
            onNext={p.handleNext}
            onPrev={p.handlePrev}
            onExplain={p.handleExplain}
            onAskTutor={() => {
              const curr = p.current;
              if (!curr) return;
              p.cancelAutoAdvance();
              askTutor({
                id: `practice-q-${curr.id}`,
                label: `刷题 · ${curr.question.slice(0, 16)}`,
                prompt: `我在刷题时遇到这道题，请帮我讲透知识点与易错点：\n题目：${curr.question}${curr.options ? `\n选项：\n${curr.options}` : ''}${p.currentRec.submitted ? `\n我的作答：${p.currentUserAnswer}\n参考答案：${p.currentRec.submitted.correctAnswer}` : ''}`,
              });
            }}
            onToggleCorrection={() => {
              const curr = p.current;
              if (!curr) return;
              p.cancelAutoAdvance();
              p.setFixAnswer(p.currentRec.submitted?.correctAnswer || curr.answer || '');
              p.setFixExplanation(curr.explanation || '');
              p.setShowCorrection((v) => !v);
            }}
            onFixAnswerChange={p.setFixAnswer}
            onFixExplanationChange={p.setFixExplanation}
            onSaveFix={p.handleSaveFix}
            onMarkPendingOnly={p.handleMarkPendingOnly}
            onOpenGraphNode={(node) => {
              switchCompanionTab('graph', { subjectId: node.subjectId, nodeId: node.nodeId }, 'study');
            }}
            onLinkGraphNode={p.handleLinkNode}
          />
        </div>
      )}

      {p.current && (
        <PracticeMobileBar
          submitted={p.currentRec.submitted}
          submitting={p.submitting}
          explaining={p.explaining}
          canSubmit={Boolean(p.currentUserAnswer)}
          hasMultiple={p.queue.length > 1}
          hasMoreInQueue={p.index + 1 < p.queue.length}
          onSkip={p.handleNext}
          onSubmit={p.handleSubmit}
          onNext={p.handleNext}
          onExplain={p.handleExplain}
          onAskTutor={() => {
            const curr = p.current;
            if (!curr) return;
            p.cancelAutoAdvance();
            askTutor({
              id: `practice-q-${curr.id}`,
              label: `刷题 · ${curr.question.slice(0, 16)}`,
              prompt: `请讲解这道题：\n题目：${curr.question}\n参考答案：${p.currentRec.submitted?.correctAnswer || curr.answer || ''}`,
            });
          }}
          onOpenCorrection={() => {
            const curr = p.current;
            if (!curr) return;
            p.cancelAutoAdvance();
            p.setFixAnswer(p.currentRec.submitted?.correctAnswer || curr.answer || '');
            p.setFixExplanation(curr.explanation || '');
            p.setShowCorrection((v) => !v);
          }}
        />
      )}

      {isMobileSheet && (
        <ResponsiveSheet open={matrixOpen} onOpenChange={setMatrixOpen} title="答题卡矩阵">
          <AnswerCardMatrix queue={p.queue} records={p.records} currentIndex={p.index} onSelect={(i) => { setMatrixOpen(false); p.goToIndex(i); }} />
        </ResponsiveSheet>
      )}

      <PracticeHistorySheet open={historyOpen} onOpenChange={setHistoryOpen} history={p.history} onAskTutor={askTutor} />
    </div>
  );
}

export default PracticePage;
