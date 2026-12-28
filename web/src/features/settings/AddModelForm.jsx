import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, Input, Label, Switch } from '../../components/ui';

/**
 * Inline form to append a custom model under a provider.
 */
export function AddModelForm({ platform, onAddModel }) {
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelVision, setNewModelVision] = useState(false);
  const [newModelThinking, setNewModelThinking] = useState(false);
  const [addError, setAddError] = useState('');

  const handleSubmit = (event) => {
    event.preventDefault();
    const rawId = newModelId.trim();
    if (!rawId) return;
    const uniqueId = `${platform.id}/${rawId}`;
    if ((platform.models || []).some((m) => m.id === uniqueId)) {
      setAddError('该模型 ID 已存在于当前供应商');
      return;
    }
    onAddModel({
      rawModelId: rawId,
      displayName: newModelName.trim(),
      hasVision: newModelVision,
      enableThinking: newModelThinking,
    });
    setNewModelId('');
    setNewModelName('');
    setNewModelVision(false);
    setNewModelThinking(false);
    setAddError('');
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-2.5 rounded-[14px] border border-dashed border-outline-variant bg-surface-container/60 p-3.5"
    >
      <p className="text-xs font-medium text-on-surface">向 {platform.displayName} 添加新模型</p>
      <div className="grid gap-2 sm:grid-cols-12">
        <Input
          aria-label="新模型 ID"
          placeholder="模型 ID（如 deepseek-flash）"
          value={newModelId}
          onChange={(e) => {
            setNewModelId(e.target.value);
            if (addError) setAddError('');
          }}
          className="h-9 text-xs sm:col-span-5"
        />
        <Input
          aria-label="新模型显示名称"
          placeholder="显示名称（选填）"
          value={newModelName}
          onChange={(e) => setNewModelName(e.target.value)}
          className="h-9 text-xs sm:col-span-4"
        />
        <Button
          type="submit"
          size="sm"
          variant="tonal"
          disabled={!newModelId.trim()}
          className="h-9 sm:col-span-3"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>添加模型</span>
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-5 pt-0.5">
        <div className="flex items-center gap-2">
          <Switch
            id={`add-model-vision-${platform.id}`}
            size="sm"
            checked={newModelVision}
            onCheckedChange={(checked) => setNewModelVision(Boolean(checked))}
          />
          <Label htmlFor={`add-model-vision-${platform.id}`} className="cursor-pointer text-xs">
            支持视觉图片题
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={`add-model-thinking-${platform.id}`}
            size="sm"
            checked={newModelThinking}
            onCheckedChange={(checked) => setNewModelThinking(Boolean(checked))}
          />
          <Label htmlFor={`add-model-thinking-${platform.id}`} className="cursor-pointer text-xs">
            支持深度思考
          </Label>
        </div>
      </div>
      {addError && <p role="alert" className="text-xs text-error">{addError}</p>}
    </form>
  );
}

export default AddModelForm;
