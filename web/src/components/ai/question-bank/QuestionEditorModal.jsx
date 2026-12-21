import Button from '../../ui/Button';
import Input from '../../ui/Input';
import Label from '../../ui/Label';
import Select from '../../ui/Select';
import { ModalDialog, QUESTION_TYPE_OPTIONS, ToggleSwitch } from '../aiShared';
import { CheckCircle2 } from 'lucide-react';

export const emptyQuestionForm = (folderId = 0) => ({
  id: null,
  question: '',
  options: '',
  questionType: 'single',
  answer: '',
  explanation: '',
  folderId,
  isAi: false,
  isPendingCorrection: false,
  difficulty: 0,
  importance: 0,
  mastery: 0,
});

export default function QuestionEditorModal({
  editing,
  folders,
  saving,
  onChange,
  onClose,
  onSave,
}) {
  const handleSubmit = (e) => {
    e.preventDefault();
    void onSave(editing);
  };

  return (
    <ModalDialog
      open={Boolean(editing)}
      onClose={onClose}
      title={editing?.id ? '编辑题目' : '新增题目'}
      subtitle="多选题或多个填空答案请使用 ### 分隔"
    >
      {editing && (
        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label>所属文件夹</Label>
              <Select
                value={editing.folderId}
                onChange={(e) => onChange({ ...editing, folderId: Number(e.target.value) })}
                className="h-9 text-xs"
              >
                {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </Select>
            </div>
            <div className="space-y-1">
              <Label>题型</Label>
              <Select
                value={editing.questionType}
                onChange={(e) => onChange({ ...editing, questionType: e.target.value })}
                className="h-9 text-xs"
              >
                {QUESTION_TYPE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </Select>
            </div>
            <div className="space-y-1">
              <Label>掌握程度</Label>
              <Select
                value={String(editing.mastery ?? 0)}
                onChange={(e) => onChange({ ...editing, mastery: Number(e.target.value) })}
                className="h-9 text-xs"
              >
                <option value="0">0 · 未学习</option>
                <option value="1">1 · 生疏</option>
                <option value="2">2 · 熟悉</option>
                <option value="3">3 · 已掌握</option>
              </Select>
            </div>
          </div>

          <div className="space-y-1">
            <Label>题干</Label>
            <textarea
              rows={3}
              required
              placeholder="输入题目题干..."
              value={editing.question}
              onChange={(e) => onChange({ ...editing, question: e.target.value })}
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
            />
          </div>

          <div className="space-y-1">
            <Label>选项（每行一个，选择题填写）</Label>
            <textarea
              rows={3}
              placeholder={'A. 选项一\nB. 选项二'}
              value={editing.options}
              onChange={(e) => onChange({ ...editing, options: e.target.value })}
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-xs text-ink placeholder:text-faint focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
            />
          </div>

          <div className="space-y-1">
            <Label>标准答案</Label>
            <Input
              required
              placeholder="输入标准答案..."
              value={editing.answer}
              onChange={(e) => onChange({ ...editing, answer: e.target.value })}
            />
          </div>

          <div className="space-y-1">
            <Label>题目解析（选填）</Label>
            <textarea
              rows={2}
              placeholder="记录解题思路或考点提示..."
              value={editing.explanation}
              onChange={(e) => onChange({ ...editing, explanation: e.target.value })}
              className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-xs text-ink placeholder:text-faint focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/15"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
            <ToggleSwitch
              id="edit-q-pending"
              checked={Boolean(editing.isPendingCorrection)}
              onChange={(v) => onChange({ ...editing, isPendingCorrection: v })}
              label="标记为待修正"
              description="待修正题目不会命中本地缓存"
            />
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={onClose}>取消</Button>
              {editing.id && editing.isPendingCorrection && (
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => void onSave({ ...editing, isPendingCorrection: false })}
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  保存并解除待修正
                </Button>
              )}
              <Button type="submit" size="sm" variant={editing.id && editing.isPendingCorrection ? 'outline' : 'default'} disabled={saving}>
                {saving ? '保存中...' : '保存题目'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
