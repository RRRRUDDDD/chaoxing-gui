import { useMemo } from 'react';
import { AlertCircle, CheckCircle2, Link2, ShieldAlert } from 'lucide-react';
import ExternalLink from '../../components/ExternalLink';
import { Badge, Label, Textarea } from '../../components/ui';
import { desktopBridge } from '../../lib/desktopBridge';
import { CollapsibleRow, SettingToggleRow, type CollapsibleSummaryTone } from './components';
import { CourseSubmitPolicyCard } from './CourseSubmitPolicyCard';
import {
  validateOcsConfigInput,
  type OcsValidationResult,
  type TikuConfig,
} from './settingsHelpers';

export interface ExternalOcsAccordionProps {
  tiku: TikuConfig;
  priority?: string;
  ocsValidation?: OcsValidationResult;
  onUpdateTiku: (field: string, value: unknown) => void;
}

function summarizeOcsConfig(
  rawText: string,
  validation: OcsValidationResult,
): { label: string; tone: CollapsibleSummaryTone } {
  if (validation.status === 'empty') {
    return { label: '未配置', tone: 'neutral' };
  }
  if (validation.status === 'url') {
    return { label: '订阅链接', tone: 'primary' };
  }
  if (validation.status === 'error') {
    return { label: 'JSON 格式错误', tone: 'error' };
  }
  try {
    const parsed: unknown = JSON.parse(String(rawText || '').trim());
    if (Array.isArray(parsed)) {
      return { label: `已配置 ${parsed.length} 条题库规则`, tone: 'success' };
    }
  } catch {
    // Fallback below if validation passed for non-array JSON
  }
  return { label: '已配置 JSON 规则', tone: 'success' };
}

/**
 * Progressive-disclosure accordion for External OCS Question Bank cooperation,
 * embedded inside Card 1 (`dual-bank-card`) on `/settings/engine`.
 */
export function ExternalOcsAccordion({
  tiku,
  priority = 'local_ocs_ai',
  ocsValidation: providedValidation,
  onUpdateTiku,
}: ExternalOcsAccordionProps) {
  const rawConfig = tiku.config || '';
  const verifySsl = tiku.verify_ssl !== false;

  const computedValidation = useMemo(
    () => validateOcsConfigInput(rawConfig),
    [rawConfig],
  );
  const ocsValidation = providedValidation || computedValidation;

  const summaryMeta = useMemo(
    () => summarizeOcsConfig(rawConfig, ocsValidation),
    [rawConfig, ocsValidation],
  );

  const shouldDefaultOpen = Boolean(String(rawConfig).trim())
    || ocsValidation.status === 'error'
    || priority === 'ocs_only';

  const summaryNode = !verifySsl ? (
    <span className="inline-flex items-center gap-1.5">
      <span>{summaryMeta.label}</span>
      <Badge variant="warning" size="sm">未校验 SSL</Badge>
    </span>
  ) : summaryMeta.label;

  return (
    <CollapsibleRow
      title="外部 OCS 题库协同 (可选)"
      summary={summaryNode}
      summaryTone={summaryMeta.tone}
      defaultOpen={shouldDefaultOpen}
      testId="external-ocs-accordion"
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor="engine-ocs-config">外部 OCS 题库配置（JSON 数组或订阅链接）</Label>
          <ExternalLink
            href="https://docs.ocsjs.com/docs/work"
            openDesktop={desktopBridge.openOcsDocs}
            className="text-xs font-medium text-primary hover:underline"
          >
            查看 OCS 题库格式文档
          </ExternalLink>
        </div>

        <Textarea
          id="engine-ocs-config"
          rows={6}
          spellCheck={false}
          invalid={ocsValidation.status === 'error'}
          value={rawConfig}
          onChange={(e) => onUpdateTiku('config', e.target.value)}
          placeholder={'[\n  {\n    "name": "示例题库",\n    "url": "https://example.com/search",\n    "method": "get",\n    "data": { "question": "${title}" }\n  }\n]'}
          className="bg-app-canvas font-mono text-xs"
        />

        <p
          role={ocsValidation.status === 'error' ? 'alert' : 'status'}
          data-testid="ocs-validation-hint"
          className={`flex items-center gap-1.5 text-xs ${
            ocsValidation.status === 'error'
              ? 'font-medium text-error'
              : ocsValidation.status === 'valid' || ocsValidation.status === 'url'
                ? 'text-tertiary'
                : 'text-on-surface-variant'
          }`}
        >
          {ocsValidation.status === 'error' && <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          {ocsValidation.status === 'valid' && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          {ocsValidation.status === 'url' && <Link2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          <span>{ocsValidation.message}</span>
        </p>
      </div>

      <div className="rounded-[12px] border border-outline-variant/50 bg-app-canvas px-3.5 py-1">
        <SettingToggleRow
          id="engine-verify-ssl"
          size="sm"
          title="校验外部题库 HTTPS 证书"
          description="验证第三方题库接口证书合法性，降低请求被劫持风险"
          checked={verifySsl}
          onCheckedChange={(checked) => onUpdateTiku('verify_ssl', Boolean(checked))}
        />
        {!verifySsl && (
          <p
            role="alert"
            className="mb-2.5 flex items-start gap-1.5 rounded-[10px] bg-error-container px-3 py-2 text-xs text-on-error-container"
          >
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>已关闭证书校验：题库请求可能被窃听或篡改，仅在确认地址可信时使用。</span>
          </p>
        )}
      </div>
    </CollapsibleRow>
  );
}

// Backwards-compatible alias for Card 2 (now cleanly separated in CourseSubmitPolicyCard.tsx)
export { CourseSubmitPolicyCard as ExternalOcsSubmitCard };
export default CourseSubmitPolicyCard;
