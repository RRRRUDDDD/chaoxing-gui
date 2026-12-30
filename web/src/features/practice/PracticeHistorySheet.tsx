import { useMemo, useState } from 'react';
import { History, MessageSquare } from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  ResponsiveSheet,
  SegmentedButton,
} from '../../components/ui';
import type { PracticeAskTutorPayload, PracticeHistoryData } from './practiceHelpers';

type HistoryFilterValue = 'all' | 'wrong';

const HISTORY_FILTERS: Array<{ value: HistoryFilterValue; label: string }> = [
  { value: 'all', label: '全部记录' },
  { value: 'wrong', label: '仅看错题' },
];

export interface PracticeHistorySheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  history?: PracticeHistoryData;
  onAskTutor?: (payload: PracticeAskTutorPayload) => void;
}

export function PracticeHistorySheet({
  open,
  onOpenChange,
  history = { total: 0, correct: 0, accuracy: 0, items: [] },
  onAskTutor,
}: PracticeHistorySheetProps) {
  const [filter, setFilter] = useState<HistoryFilterValue>('all');

  const items = useMemo(() => {
    const list = Array.isArray(history?.items) ? history.items : [];
    if (filter === 'wrong') return list.filter((item) => !item.isCorrect);
    return list;
  }, [history, filter]);

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={onOpenChange}
      title="练习历史记录"
      description={`累计作答 ${history?.total ?? 0} 题 · 正确率 ${history?.accuracy ?? 0}%`}
      desktopVariant="side"
      desktopSize="md"
      snapPoints={[0.72, 0.94]}
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <SegmentedButton
            ariaLabel="筛选练习记录"
            size="sm"
            options={HISTORY_FILTERS}
            value={filter}
            onChange={(value) => setFilter(value as HistoryFilterValue)}
          />
          <span className="text-xs text-on-surface-variant tnum">
            显示 {items.length} 条
          </span>
        </div>

        {items.length === 0 ? (
          <EmptyState
            compact
            icon={History}
            title="暂无符合条件的练习记录"
            description="完成题目作答后，系统会自动记录你的作答与正确率变化。"
          />
        ) : (
          <div className="space-y-2.5">
            {items.map((item) => (
              <div
                key={item.id}
                className="space-y-2 rounded-[16px] bg-app-canvas p-3.5 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <p className="selectable-content flex-1 font-medium leading-relaxed text-on-surface">
                    {item.question}
                  </p>
                  <Badge variant={item.isCorrect ? 'success' : 'error'} size="sm">
                    {item.isCorrect ? '正确' : '错误'}
                  </Badge>
                </div>

                <div className="selectable-content space-y-1 text-on-surface-variant">
                  <p>
                    你的作答：
                    <span className={item.isCorrect ? 'font-medium text-tertiary' : 'font-medium text-error'}>
                      {item.userAnswer || '（空）'}
                    </span>
                  </p>
                  <p>
                    参考答案：
                    <span className="font-medium text-on-surface">{item.correctAnswer}</span>
                  </p>
                </div>

                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="text"
                    className="h-7 px-2 text-xs"
                    onClick={() =>
                      onAskTutor?.({
                        id: `practice-hist-${item.id}`,
                        label: `错题复盘 · ${String(item.question || '').slice(0, 16)}`,
                        prompt: `我在刷题练习中做过这道题，请帮我分析原因并讲透知识点：\n题目：${item.question}\n我的作答：${item.userAnswer}\n参考答案：${item.correctAnswer}`,
                      })
                    }
                  >
                    <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                    问助手
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </ResponsiveSheet>
  );
}

export default PracticeHistorySheet;
