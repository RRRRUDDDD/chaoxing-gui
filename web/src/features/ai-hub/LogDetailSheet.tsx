import { useState } from 'react';
import { MessageSquare, RotateCcw } from 'lucide-react';
import { Badge, Button, CopyButton, ResponsiveSheet, SegmentedButton } from '../../components/ui';

export interface AiQueryLog {
  logId: number | string;
  timestamp?: string;
  status: number;
  responseTime: number;
  path?: string;
  localSearch?: string | boolean | null;
  modelName?: string | null;
  requestBody?: string;
  responseBody?: string;
  reasoning?: string;
}

export interface LogDetailSheetProps {
  log: AiQueryLog | null;
  onClose?: () => void;
  onRefill?: (log: AiQueryLog) => void;
  onAskCopilot?: (log: AiQueryLog) => void;
}

interface ParsedLogRequest {
  title?: string;
  question?: string;
  options?: string;
  type?: string;
}

interface ParsedLogResponse {
  answer?: string;
  error?: string;
}

function safeParseJson<T extends object>(raw: string | undefined): Partial<T> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function prettyJson(raw: string | undefined): string {
  try {
    return JSON.stringify(JSON.parse(raw || ''), null, 2);
  } catch {
    return String(raw || '');
  }
}

/**
 * ResponsiveSheet inspector for a query log entry:
 * - SegmentedButton switching Readable Comparison | Raw JSON
 * - Explicit CopyButtons + Refill Retest & One-Click Ask Copilot actions
 */
export function LogDetailSheet({ log, onClose, onRefill, onAskCopilot }: LogDetailSheetProps) {
  const [detailView, setDetailView] = useState<'readable' | 'json'>('readable');

  const reqObj = log ? safeParseJson<ParsedLogRequest>(log.requestBody) : {};
  const resObj = log ? safeParseJson<ParsedLogResponse>(log.responseBody) : {};

  return (
    <ResponsiveSheet
      open={Boolean(log)}
      onOpenChange={(open) => {
        if (!open) {
          setDetailView('readable');
          onClose?.();
        }
      }}
      title={log ? `查题日志 #${log.logId}` : '日志详情'}
      description={log ? `${log.timestamp || ''} · ${log.responseTime}ms` : ''}
      desktopVariant="side"
      desktopSize="lg"
      contentClassName="h-[var(--vkb-viewport-height,92dvh)] max-h-[var(--vkb-viewport-height,92dvh)] md:h-auto md:max-h-[calc(100dvh-1.5rem)]"
      footer={log ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outlined" size="sm" onClick={() => onRefill?.(log)}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>回填重测</span>
          </Button>
          <Button type="button" variant="filled" size="sm" onClick={() => onAskCopilot?.(log)}>
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            <span>一键追问助手</span>
          </Button>
        </div>
      ) : null}
    >
      {log && (
        <div className="space-y-4">
          <SegmentedButton
            ariaLabel="日志查看模式"
            size="sm"
            fullWidth
            value={detailView}
            onChange={(val) => setDetailView(val === 'json' ? 'json' : 'readable')}
            options={[
              { value: 'readable', label: '可读对比' },
              { value: 'json', label: '原始 JSON' },
            ]}
          />

          {detailView === 'readable' ? (
            <div className="space-y-3 text-sm">
              <div className="space-y-1.5 rounded-[12px] bg-app-canvas p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-on-surface-variant">题目信息</span>
                  <Badge variant={log.status < 400 ? 'success' : 'error'} size="sm" className="tnum">
                    HTTP {log.status} · {log.responseTime}ms
                  </Badge>
                </div>
                <p className="select-text font-medium text-on-surface">
                  {reqObj.title || reqObj.question || '（无题干）'}
                </p>
                {reqObj.options && (
                  <pre className="select-text whitespace-pre-wrap pt-1 font-sans text-xs text-on-surface-variant">
                    {reqObj.options}
                  </pre>
                )}
              </div>

              <div className="space-y-1.5 rounded-[12px] bg-app-canvas p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-on-surface-variant">
                    返回结果 · {log.localSearch ? '本地命中' : (log.modelName || 'AI')}
                  </span>
                  {resObj.answer && <CopyButton text={resObj.answer} label="复制答案" size="xs" />}
                </div>
                <p className="select-text whitespace-pre-wrap font-semibold text-on-surface">
                  {resObj.answer || resObj.error || '（无内容）'}
                </p>
              </div>

              {log.reasoning && (
                <div className="space-y-1.5 rounded-[12px] bg-app-canvas p-4">
                  <span className="text-xs font-medium text-on-surface-variant">推理过程</span>
                  <pre className="select-text whitespace-pre-wrap font-sans text-xs leading-relaxed text-on-surface-variant">
                    {log.reasoning}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-on-surface-variant">请求体 (Request)</span>
                  <CopyButton text={prettyJson(log.requestBody)} label="复制" size="xs" />
                </div>
                <pre className="select-text max-h-56 overflow-auto rounded-[12px] bg-app-canvas p-3 font-mono text-on-surface">
                  {prettyJson(log.requestBody)}
                </pre>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-on-surface-variant">响应体 (Response)</span>
                  <CopyButton text={prettyJson(log.responseBody)} label="复制" size="xs" />
                </div>
                <pre className="select-text max-h-64 overflow-auto rounded-[12px] bg-app-canvas p-3 font-mono text-on-surface">
                  {prettyJson(log.responseBody)}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}
    </ResponsiveSheet>
  );
}

export default LogDetailSheet;
