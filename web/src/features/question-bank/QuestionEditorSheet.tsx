import { useId, type FormEvent } from 'react';
import { CheckCircle2 } from 'lucide-react';
import {
  Button,
  Input,
  Label,
  ResponsiveSheet,
  SegmentedButton,
  Select,
  Switch,
  Textarea,
} from '../../components/ui';
import {
  DIFFICULTY_OPTIONS,
  IMPORTANCE_OPTIONS,
  QUESTION_TYPE_OPTIONS,
  type QuestionEditorDraft,
  type QuestionFolder,
} from './questionBankConstants';

export interface QuestionEditorSheetProps {
  editing: QuestionEditorDraft | null;
  folders?: QuestionFolder[];
  saving?: boolean;
  onChange?: (draft: QuestionEditorDraft) => void;
  onClose?: () => void;
  onSave?: (draft: QuestionEditorDraft) => void | Promise<void>;
}

export function QuestionEditorSheet({
  editing,
  folders = [],
  saving = false,
  onChange,
  onClose,
  onSave,
}: QuestionEditorSheetProps) {
  const folderFieldId = useId();
  const typeFieldId = useId();
  const masteryFieldId = useId();
  const questionFieldId = useId();
  const optionsFieldId = useId();
  const answerFieldId = useId();
  const explanationFieldId = useId();
  const pendingFieldId = useId();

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
      title={editing?.id ? '编辑题目' : '新增题目'}
      description="多选题或多个填空答案请使用 ### 分隔"
      desktopVariant="dialog"
      desktopSize="lg"
      snapPoints={[0.92]}
    >
      {editing && (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={folderFieldId}>所属目录</Label>
              <Select
                id={folderFieldId}
                value={editing.folderId}
                onChange={(e) => onChange?.({ ...editing, folderId: Number(e.target.value) })}
              >
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={typeFieldId}>题型</Label>
              <Select
                id={typeFieldId}
                value={editing.questionType}
                onChange={(e) => onChange?.({ ...editing, questionType: e.target.value })}
              >
                {QUESTION_TYPE_OPTIONS.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={masteryFieldId}>掌握程度</Label>
              <Select
                id={masteryFieldId}
                value={String(editing.mastery ?? 0)}
                onChange={(e) => onChange?.({ ...editing, mastery: Number(e.target.value) })}
              >
                <option value="0">0 · 未学习</option>
                <option value="1">1 · 生疏</option>
                <option value="2">2 · 熟悉</option>
                <option value="3">3 · 已掌握</option>
              </Select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-on-surface-variant">难度等级（1~3）</span>
              <SegmentedButton
                ariaLabel="题目难度"
                size="sm"
                fullWidth
                showCheckIcon={false}
                options={DIFFICULTY_OPTIONS}
                value={Number(editing.difficulty ?? 0)}
                onChange={(val) => onChange?.({ ...editing, difficulty: Number(val) })}
              />
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-on-surface-variant">重要度（1~3）</span>
              <SegmentedButton
                ariaLabel="题目重要度"
                size="sm"
                fullWidth
                showCheckIcon={false}
                options={IMPORTANCE_OPTIONS}
                value={Number(editing.importance ?? 0)}
                onChange={(val) => onChange?.({ ...editing, importance: Number(val) })}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={questionFieldId}>题干</Label>
            <Textarea
              id={questionFieldId}
              rows={3}
              required
              placeholder="输入题目题干..."
              value={editing.question}
              onChange={(e) => onChange?.({ ...editing, question: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={optionsFieldId}>选项（每行一个，选择题填写）</Label>
            <Textarea
              id={optionsFieldId}
              rows={3}
              placeholder={'A. 选项一\nB. 选项二'}
              value={editing.options ?? ''}
              onChange={(e) => onChange?.({ ...editing, options: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={answerFieldId}>标准答案</Label>
            <Input
              id={answerFieldId}
              required
              placeholder="输入标准答案..."
              value={editing.answer}
              onChange={(e) => onChange?.({ ...editing, answer: e.target.value })}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={explanationFieldId}>题目解析（选填）</Label>
            <Textarea
              id={explanationFieldId}
              rows={2}
              placeholder="记录解题思路或考点提示..."
              value={editing.explanation ?? ''}
              onChange={(e) => onChange?.({ ...editing, explanation: e.target.value })}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-outline-variant/60 pt-4">
            <div className="flex items-center gap-3">
              <Switch
                id={pendingFieldId}
                size="sm"
                checked={Boolean(editing.isPendingCorrection)}
                onCheckedChange={(checked) => onChange?.({ ...editing, isPendingCorrection: checked })}
              />
              <Label htmlFor={pendingFieldId} className="cursor-pointer">
                <span className="block text-xs font-medium text-on-surface">标记为待修正</span>
                <span className="block text-[11px] font-normal text-on-surface-variant">
                  待修正题目不会命中本地缓存
                </span>
              </Label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="text" size="sm" onClick={onClose}>
                取消
              </Button>
              {editing.id && editing.isPendingCorrection && (
                <Button
                  type="button"
                  size="sm"
                  variant="filled"
                  loading={saving}
                  onClick={() => void onSave?.({ ...editing, isPendingCorrection: false })}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  保存并解除待修正
                </Button>
              )}
              <Button
                type="submit"
                size="sm"
                variant={editing.id && editing.isPendingCorrection ? 'outlined' : 'filled'}
                loading={saving}
              >
                保存题目
              </Button>
            </div>
          </div>
        </form>
      )}
    </ResponsiveSheet>
  );
}

export default QuestionEditorSheet;
