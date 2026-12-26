import { useEffect, useId, useRef, useState } from 'react';
import { useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { ClipboardCheck, Grid2x2, History, Loader2, RefreshCw } from 'lucide-react';
import {
  Button,
  EmptyState,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Progress,
  ResponsiveSheet,
  SegmentedButton,
  Select,
  Switch,
} from '../../components/ui';
import { useIsMobileSheet, useKeyboardShortcut } from '../../hooks';
import { cn } from '../../lib/utils';
import { useUiStore } from '../../stores';
import { PracticeHistorySheet } from './PracticeHistorySheet';
import { AnswerCardMatrix, PracticeMobileBar } from './PracticeMobileBar';
import { PracticeQuestionCard } from './PracticeQuestionCard';
import { PRACTICE_MODES, QUESTION_TYPE_OPTIONS, stripOptionPrefix } from './practiceHelpers';
import { usePracticeState } from './usePracticeState';

function RouterBridge({ navRef, onRouteState }) {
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

export function PracticePage({ isActive = true, intent, onStatsChanged, onNavigate, onAskTutor, onToast }) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);
  const touchStartRef = useRef(null);
  const isMobileSheet = useIsMobileSheet();
  const copilotOpen = useUiStore((s) => s.copilotOpen);
  const openCopilot = useUiStore((s) => s.openCopilot);
  const autoAdvanceId = useId();

  const [historyOpen, setHistoryOpen] = useState(false);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const p = usePracticeState({ intent, onStatsChanged, onToast });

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
  useKeyboardShortcut(['1', '2', '3', '4', '5', '6', 'a', 'b', 'c', 'd', 'f', 't'], (e) => {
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

  const askTutor = (payload) => {
    if (onAskTutor) onAskTutor({ contextBadge: '刷题辅导', contextTitle: payload.label, autoSend: true, prompt: payload.prompt });
    else openCopilot({ sourceChip: { id: payload.id, type: 'question', label: payload.label }, prompt: payload.prompt });
  };

  const progressPct = p.queue.length > 0 ? Math.round((p.sessionScore.answered / p.queue.length) * 100) : 0;

  return (
    <div className="space-y-4 pb-24 md:pb-8">
      {inRouter && <RouterBridge navRef={navRef} onRouteState={p.applyRouteState} />}

      {p.errorMsg && (
        <div role="alert" className="flex items-center justify-between rounded-[16px] bg-error-container px-4 py-2.5 text-xs text-on-error-container">
          <span>{p.errorMsg}</span>
          <Button type="button" size="sm" variant="text" onClick={() => p.setErrorMsg('')}>关闭</Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] bg-app-canvas px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedButton ariaLabel="刷题模式" size="sm" options={PRACTICE_MODES} value={p.mode} onChange={(v) => { p.setLinkedFilterIds(null); p.setMode(v); }} />
          <Select aria-label="练习目录" value={p.folderId} onChange={(e) => { p.setLinkedFilterIds(null); p.setFolderId(e.target.value); }} className="h-8 w-36 text-xs">
            <option value="-1">全部目录</option>
            {p.folders.map((f) => <option key={f.id} value={f.id}>{f.name} ({f.questionCount})</option>)}
          </Select>
          <Select aria-label="练习题型" value={p.qType} onChange={(e) => p.setQType(e.target.value)} className="h-8 w-28 text-xs">
            <option value="all">全部题型</option>
            {QUESTION_TYPE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </Select>
          <Button type="button" size="sm" variant="outlined" onClick={() => void p.loadQueue()} disabled={p.loading}>
            <RefreshCw className={cn('h-3.5 w-3.5', p.loading && 'animate-spin')} aria-hidden="true" />
            换一批
          </Button>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="hidden rounded-full bg-surface-container-low px-3 py-1 text-on-surface-variant tnum sm:inline-flex">
            累计 {p.history.total} 题 · 正确率 {p.history.accuracy}%
          </span>
          <Button type="button" size="sm" variant="tonal" onClick={() => setHistoryOpen(true)}>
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
        <div className="flex flex-col items-center justify-center gap-2 rounded-[24px] bg-app-canvas py-20 text-xs text-on-surface-variant">
          <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden="true" />
          <span>正在编排练习队列...</span>
        </div>
      ) : !p.current ? (
        <div className="rounded-[24px] bg-app-canvas">
          <EmptyState
            icon={ClipboardCheck}
            title="当前条件下没有可练习的题目"
            description="请先在题库管理添加或导入题目，或切换其他刷题模式与目录。"
            action={(
              <Button size="sm" onClick={() => (navRef.current ? navRef.current('/bank') : onNavigate?.('questions'))}>
                前往题库管理
              </Button>
            )}
          />
        </div>
      ) : (
        <div
          className="mx-auto max-w-[760px] space-y-4"
          onTouchStart={(e) => {
            const touch = e.touches?.[0];
            if (!touch || touch.clientX < 24) return;
            touchStartRef.current = { x: touch.clientX, y: touch.clientY };
          }}
          onTouchEnd={(e) => {
            if (!touchStartRef.current) return;
            const touch = e.changedTouches?.[0];
            if (!touch) return;
            const dx = touch.clientX - touchStartRef.current.x;
            const dy = touch.clientY - touchStartRef.current.y;
            touchStartRef.current = null;
            if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
              if (dx < 0 && p.index + 1 < p.queue.length) p.handleNext();
              else if (dx > 0 && p.index > 0) p.handlePrev();
            }
          }}
        >
          <div className="space-y-2.5 rounded-[20px] bg-app-canvas px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2.5 tnum">
                <span className="font-semibold text-on-surface">第 {p.index + 1} / {p.queue.length} 题</span>
                <span className="font-medium text-tertiary">对 {p.sessionScore.correct}</span>
                <span className="font-medium text-error">错 {p.sessionScore.wrong}</span>
              </div>
              <div className="flex items-center gap-3">
                {isMobileSheet ? (
                  <Button type="button" size="sm" variant="tonal" className="h-7 px-2.5 text-xs" onClick={() => setMatrixOpen(true)}>
                    <Grid2x2 className="h-3.5 w-3.5" aria-hidden="true" />
                    答题卡
                  </Button>
                ) : (
                  <Popover open={matrixOpen} onOpenChange={setMatrixOpen}>
                    <PopoverTrigger asChild>
                      <Button type="button" size="sm" variant="tonal" className="h-7 px-2.5 text-xs">
                        <Grid2x2 className="h-3.5 w-3.5" aria-hidden="true" />
                        答题卡
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-72 space-y-2.5">
                      <p className="text-xs font-semibold text-on-surface">答题卡矩阵（点击跳题）</p>
                      <AnswerCardMatrix queue={p.queue} records={p.records} currentIndex={p.index} onSelect={(i) => { setMatrixOpen(false); p.goToIndex(i); }} />
                    </PopoverContent>
                  </Popover>
                )}
                <div className="hidden items-center gap-2 sm:flex">
                  <Switch id={autoAdvanceId} size="sm" checked={p.autoAdvance} onCheckedChange={p.setAutoAdvance} />
                  <Label htmlFor={autoAdvanceId} className="cursor-pointer text-xs font-normal text-on-surface-variant">
                    答对自动下一题
                  </Label>
                </div>
              </div>
            </div>
            <Progress value={progressPct} ariaLabel="本轮练习进度" size="sm" />
          </div>

          <PracticeQuestionCard
            question={p.current}
            record={p.currentRec}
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
              p.cancelAutoAdvance();
              askTutor({
                id: `practice-q-${p.current.id}`,
                label: `刷题 · ${p.current.question.slice(0, 16)}`,
                prompt: `我在刷题时遇到这道题，请帮我讲透知识点与易错点：\n题目：${p.current.question}${p.current.options ? `\n选项：\n${p.current.options}` : ''}${p.currentRec.submitted ? `\n我的作答：${p.currentUserAnswer}\n参考答案：${p.currentRec.submitted.correctAnswer}` : ''}`,
              });
            }}
            onToggleCorrection={() => {
              p.cancelAutoAdvance();
              p.setFixAnswer(p.currentRec.submitted?.correctAnswer || p.current.answer || '');
              p.setFixExplanation(p.current.explanation || '');
              p.setShowCorrection((v) => !v);
            }}
            onFixAnswerChange={p.setFixAnswer}
            onFixExplanationChange={p.setFixExplanation}
            onSaveFix={p.handleSaveFix}
            onMarkPendingOnly={p.handleMarkPendingOnly}
            onOpenGraphNode={(node) => {
              if (navRef.current) navRef.current('/graph', { state: { subjectId: node.subjectId, nodeId: node.nodeId } });
              else onNavigate?.('study', { subjectId: node.subjectId, nodeId: node.nodeId });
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
          onAskTutor={() => askTutor({
            id: `practice-q-${p.current.id}`,
            label: `刷题 · ${p.current.question.slice(0, 16)}`,
            prompt: `请讲解这道题：\n题目：${p.current.question}\n参考答案：${p.currentRec.submitted?.correctAnswer || p.current.answer}`,
          })}
          onOpenCorrection={() => {
            p.setFixAnswer(p.current.answer || '');
            p.setFixExplanation(p.current.explanation || '');
            p.setShowCorrection((v) => !v);
          }}
        />
      )}

      {isMobileSheet && (
        <ResponsiveSheet open={matrixOpen} onOpenChange={setMatrixOpen} title="答题卡矩阵" snapPoints={[0.55]}>
          <AnswerCardMatrix queue={p.queue} records={p.records} currentIndex={p.index} onSelect={(i) => { setMatrixOpen(false); p.goToIndex(i); }} />
        </ResponsiveSheet>
      )}

      <PracticeHistorySheet open={historyOpen} onOpenChange={setHistoryOpen} history={p.history} onAskTutor={askTutor} />
    </div>
  );
}

export default PracticePage;
