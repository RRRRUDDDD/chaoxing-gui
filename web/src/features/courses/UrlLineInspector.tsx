import { Trash2 } from 'lucide-react';
import { Button } from '../../components/ui';
import { MAX_TOOL_URLS, type UrlLineAnalysis } from './courseToolHelpers';

export interface UrlLineInspectorProps {
  analysis: UrlLineAnalysis;
  errorText: string;
  emptyHint: string;
  onClean: () => void;
  disabled?: boolean;
  hintId: string;
}

export function UrlLineInspector({
  analysis,
  errorText,
  emptyHint,
  onClean,
  disabled = false,
  hintId,
}: UrlLineInspectorProps) {
  const hasInput = analysis.totalNonEmpty > 0;
  const canClean = hasInput && analysis.hasIssues;

  return (
    <div className="space-y-2">
      {hasInput && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-surface-container-high px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tnum">
            <span className="font-medium text-on-surface">
              有效 {analysis.validUrls.length} / {MAX_TOOL_URLS} 条
            </span>
            {analysis.invalidLines.length > 0 && (
              <span className="font-medium text-error">
                无效 {analysis.invalidLines.length} 行（第 {analysis.invalidLines.map((i) => i.lineNumber).join('、')} 行）
              </span>
            )}
            {analysis.duplicateLines.length > 0 && (
              <span className="text-on-surface-variant">
                重复 {analysis.duplicateLines.length} 行（第 {analysis.duplicateLines.map((i) => i.lineNumber).join('、')} 行）
              </span>
            )}
          </div>
          {canClean && (
            <Button
              type="button"
              variant="text"
              size="sm"
              disabled={disabled}
              onClick={onClean}
              className="h-7 px-2 text-xs"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>移除无效行与去重</span>
            </Button>
          )}
        </div>
      )}
      <p
        id={hintId}
        role={hasInput && errorText ? 'alert' : undefined}
        className={`text-xs leading-relaxed ${
          hasInput && errorText ? 'text-error' : 'text-on-surface-variant'
        }`}
      >
        {(hasInput && errorText) || emptyHint}
      </p>
    </div>
  );
}

export default UrlLineInspector;
