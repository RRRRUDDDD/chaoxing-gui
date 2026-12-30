import { useMemo, useState } from 'react';
import {
  AlertTriangle, Bug, Check, Copy, ExternalLink, ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { buildGitHubIssueUrl, diagnosticsApi } from '../../api/diagnosticsApi';
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
} from '../../components/ui';
import { useClipboard } from '../../hooks/useClipboard';
import { SettingCardFooter, SettingCardHeader } from './components';

type DiagnosticIntent = 'copy' | 'issue';

interface DiagnosticReportData {
  title: string;
  markdown: string;
  environment?: {
    version?: string;
    os?: string;
    python?: string;
  };
  config_summary?: Record<string, unknown>;
  recent_problems?: string[];
  has_log_file?: boolean;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err) return err;
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * Cross-platform Sanitized Diagnostics & GitHub Feedback Card.
 * Rendered inside `DesktopSection` on Tauri desktop and inside `PreferencesSection`
 * on Android APK / mobile / browser runtimes so users on every platform can
 * inspect, copy, or file sanitized diagnostic reports.
 */
export function DiagnosticsCard() {
  const [diagLoadingMode, setDiagLoadingMode] = useState<DiagnosticIntent | null>(null);
  const [diagError, setDiagError] = useState('');
  const [diagReport, setDiagReport] = useState<DiagnosticReportData | null>(null);
  const [diagPreviewOpen, setDiagPreviewOpen] = useState(false);
  const [diagIntent, setDiagIntent] = useState<DiagnosticIntent>('copy');
  const {
    copied: diagCopied,
    copy: copyDiagText,
    fallbackText: diagFallbackText,
    clearFallback: clearDiagFallback,
  } = useClipboard({ timeout: 2000 });

  const handleOpenDiagnostics = async (intent: DiagnosticIntent) => {
    if (diagLoadingMode) return;
    setDiagLoadingMode(intent);
    setDiagIntent(intent);
    setDiagError('');
    clearDiagFallback();
    try {
      const report = (await diagnosticsApi.getReport({ includeLogs: true })) as DiagnosticReportData;
      setDiagReport(report);
      setDiagPreviewOpen(true);
    } catch (err) {
      const msg = getErrorMessage(err, '获取脱敏诊断报告失败');
      setDiagError(msg);
      toast.error(msg);
    } finally {
      setDiagLoadingMode(null);
    }
  };

  const handleCopyDiagnosticReport = async () => {
    if (!diagReport?.markdown) return;
    const ok = await copyDiagText(diagReport.markdown);
    if (ok) {
      toast.success('脱敏诊断报告已复制到剪贴板');
    } else {
      toast.error('剪贴板不可用，请在下方手动复制报告内容');
    }
  };

  const issueLinkInfo = useMemo(() => {
    if (!diagReport) return null;
    return buildGitHubIssueUrl({
      title: diagReport.title,
      body: diagReport.markdown,
    });
  }, [diagReport]);

  return (
    <>
      <Card
        variant="tonal"
        className="space-y-4 rounded-[16px] p-4 sm:p-5"
        data-testid="diagnostics-card"
      >
        <SettingCardHeader
          icon={Bug}
          tone="secondary"
          title="脱敏诊断与问题反馈"
          badge={<Badge variant="outlined" size="sm">自动脱敏</Badge>}
          description="一键生成不含账号密码、Cookie、API Key 与代理凭据的诊断摘要，方便定位问题或提交 GitHub Issue"
        />

        <div className="flex items-start gap-2.5 rounded-[12px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-xs leading-relaxed text-on-surface-variant">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-tertiary" aria-hidden="true" />
          <span>
            诊断报告仅收集应用版本、系统环境、非敏感配置摘要及最近警告/错误日志，自动排除账号密码、Cookie、API Key 与代理凭据。
          </span>
        </div>

        {diagError && (
          <p role="alert" className="text-xs text-error" data-testid="diagnostics-error">
            获取诊断报告失败：{diagError}
          </p>
        )}

        <SettingCardFooter
          meta="报告仅在本机生成预览，不会自动上传任何数据"
          actions={(
            <>
              <Button
                type="button"
                variant="tonal"
                size="sm"
                loading={diagLoadingMode === 'copy'}
                disabled={Boolean(diagLoadingMode && diagLoadingMode !== 'copy')}
                onClick={() => void handleOpenDiagnostics('copy')}
              >
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>复制脱敏诊断报告</span>
              </Button>
              <Button
                type="button"
                variant="outlined"
                size="sm"
                loading={diagLoadingMode === 'issue'}
                disabled={Boolean(diagLoadingMode && diagLoadingMode !== 'issue')}
                onClick={() => void handleOpenDiagnostics('issue')}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                <span>前往 GitHub 反馈</span>
              </Button>
            </>
          )}
        />
      </Card>

      <Dialog open={diagPreviewOpen} onOpenChange={setDiagPreviewOpen}>
        <DialogContent
          className="max-w-2xl"
          data-testid="diagnostics-preview-dialog"
        >
          <DialogHeader>
            <DialogTitle>脱敏诊断报告预览</DialogTitle>
            <DialogDescription>
              已自动脱敏：报告中不包含账号密码、Cookie、API Key、代理凭据与推送地址。请确认内容无误后再复制或前往 GitHub 提交反馈。
            </DialogDescription>
          </DialogHeader>

          {diagReport?.environment && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
              {diagReport.environment.version && (
                <Badge size="sm" variant="neutral">版本 v{diagReport.environment.version}</Badge>
              )}
              {diagReport.environment.os && (
                <Badge size="sm" variant="neutral">{diagReport.environment.os}</Badge>
              )}
              {diagReport.environment.python && (
                <Badge size="sm" variant="neutral">Python {diagReport.environment.python}</Badge>
              )}
            </div>
          )}

          {issueLinkInfo?.truncated && (
            <div
              role="status"
              data-testid="diagnostics-truncation-notice"
              className="flex items-start gap-2 rounded-[12px] border border-warning/40 bg-warning-container/60 px-3.5 py-2.5 text-xs leading-relaxed text-on-warning-container"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                诊断报告较长，直接打开 GitHub 链接时日志正文已自动截断。建议先点击下方“一键复制报告”，再粘贴完整内容到 GitHub Issue 中。
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="diagnostics-report-preview">报告内容（只读预览）</Label>
            <textarea
              id="diagnostics-report-preview"
              data-testid="diagnostics-report-preview"
              readOnly
              rows={12}
              value={diagReport?.markdown || ''}
              onFocus={(e) => e.target.select()}
              className="selectable-content max-h-[45dvh] w-full resize-none overflow-auto rounded-[14px] border border-outline-variant/60 bg-app-canvas p-3 font-mono text-base leading-relaxed text-on-surface focus:border-primary focus:outline-none [@media(pointer:fine)]:text-xs"
            />
          </div>

          {diagFallbackText !== null && (
            <p role="status" className="text-xs text-on-surface-variant">
              当前环境限制了自动剪贴板写入，请在上方预览框中全选并手动复制。
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="text"
              size="sm"
              onClick={() => setDiagPreviewOpen(false)}
            >
              关闭
            </Button>
            <Button
              type="button"
              variant={diagIntent === 'copy' || issueLinkInfo?.truncated ? 'filled' : 'tonal'}
              size="sm"
              onClick={() => void handleCopyDiagnosticReport()}
            >
              {diagCopied ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{diagCopied ? '已复制' : '一键复制报告'}</span>
            </Button>
            {issueLinkInfo?.url && (
              <Button
                asChild
                variant={diagIntent === 'issue' && !issueLinkInfo.truncated ? 'filled' : 'outlined'}
                size="sm"
              >
                <a
                  href={issueLinkInfo.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="diagnostics-github-issue-link"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>打开 GitHub Issue</span>
                </a>
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export default DiagnosticsCard;
