import { AlertCircle, RotateCcw, Save } from 'lucide-react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/utils';
import type { SaveDomainErrors } from './useSettingsDraft';

export interface UnsavedChangesBarProps {
  visible: boolean;
  totalDirtyCount: number;
  chaoxingDirty: boolean;
  aiDirty: boolean;
  saving: boolean;
  saveErrors?: SaveDomainErrors | null;
  hasInvalidFields?: boolean;
  onReset: () => void;
  onSave: () => void;
  onRetry: () => void;
  className?: string;
}

/**
 * Unified MD3 floating save bar for `/settings/*`:
 * - Displays total changed count across Chaoxing & AI domains
 * - Surfaces partial-failure alerts while preserving failed-domain draft & dirty state
 * - Supports Reset, Save All (Ctrl+S), and Retry Failed
 */
export function UnsavedChangesBar({
  visible,
  totalDirtyCount,
  chaoxingDirty,
  aiDirty,
  saving,
  saveErrors,
  hasInvalidFields = false,
  onReset,
  onSave,
  onRetry,
  className,
}: UnsavedChangesBarProps) {
  const hasErrors = Boolean(saveErrors?.chaoxing || saveErrors?.ai);
  if (!visible && !hasErrors) return null;

  const domainTags: string[] = [];
  if (chaoxingDirty) domainTags.push('学习通配置');
  if (aiDirty) domainTags.push('AI 与模型配置');

  return (
    <div
      data-testid="unsaved-changes-bar"
      className={cn(
        'fixed inset-x-3 bottom-[calc(var(--app-bottom-dock-offset,76px)+10px)] z-30 mx-auto max-w-3xl min-[600px]:inset-x-6 min-[600px]:bottom-5',
        className,
      )}
    >
      <div className="rounded-[20px] border border-outline-variant bg-surface-container-high px-4 py-3 text-on-surface shadow-md-3">
        {hasErrors && saveErrors && (
          <div
            role="alert"
            className="mb-2.5 flex items-start gap-2 rounded-[12px] bg-error-container px-3 py-2 text-xs text-on-error-container"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              {saveErrors.chaoxing && (
                <p>学习通设置保存失败：{saveErrors.chaoxing}</p>
              )}
              {saveErrors.ai && (
                <p>AI 配置保存失败：{saveErrors.ai}</p>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-on-surface tnum">
              {totalDirtyCount > 0 ? `有 ${totalDirtyCount} 项未保存修改` : '存在未完成保存的配置项'}
            </p>
            <p className="text-xs text-on-surface-variant">
              {hasInvalidFields
                ? '请先修正标红的参数后再保存'
                : domainTags.length > 0
                  ? `涉及：${domainTags.join('、')}`
                  : '可点击重试完成保存'}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="text"
              size="sm"
              disabled={saving}
              onClick={onReset}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>还原</span>
            </Button>

            {hasErrors ? (
              <Button
                type="button"
                variant="filled"
                size="sm"
                loading={saving}
                disabled={hasInvalidFields}
                onClick={onRetry}
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重试失败项</span>
              </Button>
            ) : (
              <Button
                type="button"
                variant="filled"
                size="sm"
                loading={saving}
                disabled={hasInvalidFields || totalDirtyCount <= 0}
                onClick={onSave}
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>保存全部设置 (Ctrl+S)</span>
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default UnsavedChangesBar;
