import { useId, type FormEvent } from 'react';
import { Button, Input, Label, ResponsiveSheet, Select, Switch, Textarea } from '../../components/ui';
import type { QuestionFolder, QuestionFormDraft, QuestionType } from './types';

const QUESTION_TYPE_OPTIONS: ReadonlyArray<{ value: QuestionType; label: string }> = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judgement', label: '判断题' },
  { value: 'completion', label: '填空题' },
  { value: 'short', label: '简答题' },
];

export interface SaveQuestionSheetProps {
  editing: QuestionFormDraft | null;
  folders?: QuestionFolder[];
  saving?: boolean;
  onChange: (next: QuestionFormDraft) => void;
  onClose?: () => void;
  onSave?: (draft: QuestionFormDraft) => Promise<void> | void;
}

/**
 * MD3 ResponsiveSheet for saving an AI Q&A pair directly into the local question bank.
 */
export function SaveQuestionSheet({
  editing,
  folders = [{ id: 0, name: '默认文件夹' }],
  saving = false,
  onChange,
  onClose,
  onSave,
}: SaveQuestionSheetProps) {
  const folderId = useId();
  const typeId = useId();
  const masteryId = useId();
  const stemId = useId();
  const optionsId = useId();
  const answerId = useId();
  const expId = useId();
  const pendingId = useId();

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editing) return;
    void onSave?.(editing);
  };

  return (
    <ResponsiveSheet
      open={Boolean(editing)}
      onOpenChange={(open) => {
        if (!open) onClose?.();
      }}
      title={editing?.id ? '编辑题目' : '结构化存入本地题库'}
      description="多选题或多个填空答案请使用 ### 分隔"
      desktopVariant="dialog"
      desktopSize="lg"
      zIndexClass="z-50"
      footer={editing ? (
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="text" size="sm" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="tutor-save-question-form"
            variant="filled"
            size="sm"
            loading={saving}
            disabled={!editing.question?.trim() || !editing.answer?.trim()}
          >
            保存到题库
          </Button>
        </div>
      ) : null}
    >
      {editing && (
        <form id="tutor-save-question-form" onSubmit={handleSubmit} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={folderId}>所属目录</Label>
              <Select
                id={folderId}
                value={editing.folderId}
                onChange={(e) => onChange({ ...editing, folderId: Number(e.target.value) })}
              >
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={typeId}>题型</Label>
              <Select
                id={typeId}
                value={editing.questionType}
                onChange={(e) => onChange({ ...editing, questionType: e.target.value as QuestionType })}
              >
                {QUESTION_TYPE_OPTIONS.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={masteryId}>掌握程度</Label>
              <Select
                id={masteryId}
                value={String(editing.mastery ?? 0)}
                onChange={(e) => onChange({ ...editing, mastery: Number(e.target.value) })}
              >
                <option value="0">0 · 未学习</option>
                <option value="1">1 · 生疏</option>
                <option value="2">2 · 熟悉</option>
                <option value="3">3 · 已掌握</option>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={stemId}>题干</Label>
            <Textarea
              id={stemId}
              rows={3}
              required
              placeholder="输入题目题干..."
              value={editing.question}
              onChange={(e) => onChange({ ...editing, question: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={optionsId}>选项（每行一个，选择题填写）</Label>
            <Textarea
              id={optionsId}
              rows={3}
              placeholder={'A. 选项一\nB. 选项二'}
              value={editing.options}
              onChange={(e) => onChange({ ...editing, options: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={answerId}>标准答案</Label>
            <Input
              id={answerId}
              required
              placeholder="输入标准答案..."
              value={editing.answer}
              onChange={(e) => onChange({ ...editing, answer: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={expId}>题目解析（选填）</Label>
            <Textarea
              id={expId}
              rows={2}
              placeholder="记录解题思路或考点..."
              value={editing.explanation}
              onChange={(e) => onChange({ ...editing, explanation: e.target.value })}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-[14px] bg-app-card-tonal px-3.5 py-2.5">
            <label htmlFor={pendingId} className="cursor-pointer text-xs">
              <span className="font-medium text-on-surface">标记为待修正</span>
              <span className="block text-[11px] text-on-surface-variant">待修正题目不会命中本地缓存</span>
            </label>
            <Switch
              id={pendingId}
              size="sm"
              checked={Boolean(editing.isPendingCorrection)}
              onCheckedChange={(checked) => onChange({ ...editing, isPendingCorrection: Boolean(checked) })}
            />
          </div>
        </form>
      )}
    </ResponsiveSheet>
  );
}

export default SaveQuestionSheet;
