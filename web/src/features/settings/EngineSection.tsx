import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  BookOpen, Database, Film, Globe, Link2, SlidersHorizontal, Sparkles,
} from 'lucide-react';
import { Badge, Button, Card, Input, Label, Select, Switch } from '../../components/ui';
import { useCapabilities } from '../../lib/capabilities';
import {
  PipelineFlowBar, SettingCardFooter, SettingCardHeader, SettingToggleRow,
  type PipelineStep, type PipelineStepTone,
} from './components';
import { CourseSubmitPolicyCard } from './CourseSubmitPolicyCard';
import { ExternalOcsAccordion } from './ExternalOcsSubmitCard';
import { LocalOcsServerCard } from './LocalOcsServerCard';
import { WebSearchCard } from './WebSearchCard';
import {
  DEFAULT_SEARCH_PROVIDERS,
  PRIORITY_OPTIONS,
  validateOcsConfigInput,
  type AiConfig,
  type AiEngineConfig,
  type AiFolder,
  type AiSearchProvider,
  type ChaoxingSettingsDraft,
  type CooperationPatch,
  type OcsValidationResult,
} from './settingsHelpers';
import type { AiUpdater, ChaoxingUpdater } from './useSettingsDraft';

export interface EngineSectionProps {
  chaoxingDraft: ChaoxingSettingsDraft | null;
  aiDraft: AiConfig | null;
  folders?: AiFolder[];
  searchProviders?: AiSearchProvider[];
  isCompact: boolean;
  onUpdateChaoxing?: (updater: ChaoxingUpdater) => void;
  onUpdateTiku: (field: string, value: unknown) => void;
  onUpdateAi: (updater: AiUpdater) => void;
  onSyncPersistedEngine?: (enginePatch: Partial<AiEngineConfig>) => void;
  onSyncCooperation: (patch: CooperationPatch) => void;
  onFieldValidity?: (field: string, valid: boolean) => void;
}

function countOcsRules(rawText: string | undefined, validation: OcsValidationResult): number | null {
  if (validation.status !== 'valid') return null;
  try {
    const parsed: unknown = JSON.parse(String(rawText || '').trim());
    if (Array.isArray(parsed)) return parsed.length;
  } catch {
    return null;
  }
  return null;
}

/**
 * `/settings/engine` — Lifecycle-driven 3-card layout:
 * 1. `dual-bank-card` — Lookup pipeline (PipelineFlowBar, priority, core params, toggles,
 *    External OCS accordion, Web Search accordion, quick links footer)
 * 2. `ocs-and-submit-card` — Course answer submission & retry policy
 * 3. `local-ocs-server-card` — Local OCS HTTP server
 */
export function EngineSection({
  chaoxingDraft,
  aiDraft,
  folders = [],
  searchProviders = [],
  isCompact,
  onUpdateChaoxing,
  onUpdateTiku,
  onUpdateAi,
  onSyncPersistedEngine,
  onSyncCooperation,
  onFieldValidity,
}: EngineSectionProps) {
  const navigate = useNavigate();
  const { capabilities } = useCapabilities();

  const tiku = chaoxingDraft?.tiku_config || {};
  const parallelMedia = chaoxingDraft?.parallel_media === true;
  const engine = aiDraft?.engine || {};
  const search = aiDraft?.search || {};
  const aiEnabled = engine.enabled === true
    || tiku.ai_enabled === true
    || String(tiku.ai_enabled) === 'true';
  const priority = engine.priority || tiku.ai_priority || 'local_ocs_ai';
  const textModelCount = (aiDraft?.selectedTextModels || []).length;

  const ocsValidation = useMemo(
    () => validateOcsConfigInput(tiku.config || ''),
    [tiku.config],
  );

  const providers = searchProviders.length > 0 ? searchProviders : DEFAULT_SEARCH_PROVIDERS;
  const activeSearchProvider = providers.find((p) => p.id === search.provider) || providers[0];

  const pipelineSteps = useMemo<PipelineStep[]>(() => {
    const ruleCount = countOcsRules(tiku.config, ocsValidation);
    const ocsMeta: { detail: string; tone: PipelineStepTone } = ocsValidation.status === 'error'
      ? { detail: '格式错误', tone: 'error' }
      : ocsValidation.status === 'url'
        ? { detail: '订阅链接', tone: 'primary' }
        : ocsValidation.status === 'valid'
          ? { detail: ruleCount !== null ? `已配置 ${ruleCount} 条` : '已配置', tone: 'primary' }
          : { detail: '未配置', tone: 'muted' };

    const aiMeta: { detail: string; tone: PipelineStepTone } = !aiEnabled
      ? { detail: '未启用', tone: 'muted' }
      : textModelCount > 0
        ? { detail: `${textModelCount} 模型就绪`, tone: 'primary' }
        : { detail: '未配模型', tone: 'warning' };

    const searchPill: PipelineStep | null = aiEnabled && search.enabled
      ? {
          id: 'search',
          label: '联网搜题',
          detail: activeSearchProvider?.name || '已启用',
          icon: Globe,
          tone: 'primary',
        }
      : null;

    if (priority === 'local_ai_ocs') {
      return [
        { id: 'local', label: 'L1 本地题库', detail: '优先命中', icon: Database, tone: 'tertiary' },
        { id: 'ai', label: 'L2 内置 AI', detail: aiMeta.detail, icon: Sparkles, tone: aiMeta.tone },
        ...(searchPill ? [searchPill] : []),
        { id: 'ocs', label: 'L3 外部 OCS', detail: ocsMeta.detail, icon: Link2, tone: ocsMeta.tone },
      ];
    }

    if (priority === 'local_ai_only') {
      return [
        { id: 'local', label: 'L1 本地题库', detail: '优先命中', icon: Database, tone: 'tertiary' },
        { id: 'ai', label: 'L2 内置 AI', detail: aiMeta.detail, icon: Sparkles, tone: aiMeta.tone },
        ...(searchPill ? [searchPill] : []),
        { id: 'ocs-skipped', label: '外部 OCS', detail: '已跳过', icon: Link2, tone: 'muted' },
      ];
    }

    if (priority === 'ocs_only') {
      return [
        { id: 'ocs', label: 'L1 外部 OCS', detail: ocsMeta.detail, icon: Link2, tone: ocsMeta.tone },
        { id: 'local-save', label: 'L2 沉淀本地题库', detail: '自动入库', icon: Database, tone: 'tertiary' },
        { id: 'ai-skipped', label: '内置 AI', detail: '不调用', icon: Sparkles, tone: 'muted' },
      ];
    }

    return [
      { id: 'local', label: 'L1 本地题库', detail: '优先命中', icon: Database, tone: 'tertiary' },
      { id: 'ocs', label: 'L2 外部 OCS', detail: ocsMeta.detail, icon: Link2, tone: ocsMeta.tone },
      { id: 'ai', label: 'L3 内置 AI', detail: aiMeta.detail, icon: Sparkles, tone: aiMeta.tone },
      ...(searchPill ? [searchPill] : []),
    ];
  }, [priority, aiEnabled, textModelCount, tiku.config, ocsValidation, search.enabled, activeSearchProvider]);

  if (!chaoxingDraft || !aiDraft) return null;

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12">
      {/* Left 7 cols: Smart Lookup Pipeline */}
      <div className="min-w-0 xl:col-span-7">
        <Card
          variant="tonal"
          className="space-y-4 rounded-[16px] p-4 sm:p-5"
          data-testid="dual-bank-card"
        >
        <SettingCardHeader
          icon={SlidersHorizontal}
          tone="primary"
          title="智能查题链路"
          description="控制本地 SQLite、外部 OCS 与内置 AI 的协同查题顺序及沉淀策略"
          action={(
            <div className="flex items-center gap-2 pt-1">
              <Switch
                id="engine-ai-enabled"
                checked={aiEnabled}
                onCheckedChange={(checked) => onSyncCooperation({ enabled: Boolean(checked) })}
              />
              <Label htmlFor="engine-ai-enabled" className="cursor-pointer text-xs">
                启用 AI 题库协同
              </Label>
            </div>
          )}
        />

        <PipelineFlowBar steps={pipelineSteps} ariaLabel="当前查题链路" />

        <div className="space-y-2">
          <span className="block text-[13px] font-medium text-on-surface">查题优先级策略</span>
          <div role="radiogroup" aria-label="查题优先级策略" className="grid gap-2.5 sm:grid-cols-2">
            {PRIORITY_OPTIONS.map((opt) => {
              const active = priority === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => onSyncCooperation({ priority: opt.id })}
                  className={`md-state-layer rounded-[14px] border p-3.5 text-left transition-colors ${
                    active
                      ? 'border-primary bg-secondary-container/80 text-on-secondary-container'
                      : 'border-outline-variant/60 bg-app-canvas text-on-surface hover:border-outline'
                  }`}
                >
                  <p className="text-xs font-semibold">{opt.title}</p>
                  <p className="mt-1 text-[11px] leading-relaxed opacity-85">{opt.description}</p>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="engine-default-folder">新答案默认入库文件夹</Label>
            <Select
              id="engine-default-folder"
              value={String(engine.defaultFolderId ?? 0)}
              onChange={(e) => onUpdateAi((prev) => ({
                ...prev,
                engine: { ...(prev.engine || {}), defaultFolderId: Number(e.target.value) },
              }))}
            >
              {folders.length > 0
                ? folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)
                : <option value="0">默认文件夹</option>}
            </Select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="engine-model-timeout">模型超时（秒）</Label>
              <Input
                id="engine-model-timeout"
                type="number"
                min={5}
                max={300}
                value={engine.modelTimeout ?? 45}
                onChange={(e) => onUpdateAi((prev) => ({
                  ...prev,
                  engine: { ...(prev.engine || {}), modelTimeout: Number(e.target.value) || 45 },
                }))}
                className="tnum"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="engine-model-retry">模型重试次数</Label>
              <Input
                id="engine-model-retry"
                type="number"
                min={0}
                max={5}
                value={engine.modelRetryCount ?? 2}
                onChange={(e) => onUpdateAi((prev) => ({
                  ...prev,
                  engine: { ...(prev.engine || {}), modelRetryCount: Math.max(0, Number(e.target.value) || 0) },
                }))}
                className="tnum"
              />
            </div>
          </div>
        </div>

        <div className="divide-y divide-outline-variant/40 rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4">
          <SettingToggleRow
            id="engine-auto-save"
            size="sm"
            title="新答案自动入库"
            description="查到的新题自动沉淀到本地 SQLite 题库"
            checked={engine.autoSaveToBank !== false}
            onCheckedChange={(checked) => onUpdateAi((prev) => ({
              ...prev,
              engine: { ...(prev.engine || {}), autoSaveToBank: Boolean(checked) },
            }))}
          />
          <SettingToggleRow
            id="engine-same-check"
            size="sm"
            title="AI 同题判重"
            description="识别微调变体题目并直接复用已有答案"
            checked={engine.enableSameQuestionCheck !== false}
            onCheckedChange={(checked) => onUpdateAi((prev) => ({
              ...prev,
              engine: { ...(prev.engine || {}), enableSameQuestionCheck: Boolean(checked) },
            }))}
          />
          <SettingToggleRow
            id="engine-vision-direct"
            size="sm"
            title="视觉直答图片题"
            description="含图题目直连已配置的视觉多模态模型"
            checked={engine.enableVisionForImages !== false}
            onCheckedChange={(checked) => onUpdateAi((prev) => ({
              ...prev,
              engine: { ...(prev.engine || {}), enableVisionForImages: Boolean(checked) },
            }))}
          />
        </div>

        <div className="space-y-3">
          <ExternalOcsAccordion
            tiku={tiku}
            priority={priority}
            ocsValidation={ocsValidation}
            onUpdateTiku={onUpdateTiku}
          />

          <WebSearchCard
            aiDraft={aiDraft}
            searchProviders={searchProviders}
            onUpdateAi={onUpdateAi}
          />
        </div>

        <SettingCardFooter
          meta="本地题库沉淀于本地 SQLite，可在题库管理页批量导入、导出或核对错题"
          actions={(
            <>
              <Button
                type="button"
                variant="tonal"
                size="sm"
                onClick={() => navigate('/bank')}
              >
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>题库管理</span>
              </Button>
              <Button
                type="button"
                variant="text"
                size="sm"
                onClick={() => navigate('/ai/hub')}
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>在线查题测试</span>
              </Button>
            </>
          )}
        />
        </Card>
      </div>

      {/* Right 5 cols: Submission Policy, Media Protection & Local OCS Server */}
      <div className="min-w-0 space-y-4 xl:col-span-5">
        {/* Card 2: Course Answer Submission & Retry Policy */}
        <CourseSubmitPolicyCard
          tiku={tiku}
          engine={engine}
          onUpdateTiku={onUpdateTiku}
          onSyncCooperation={onSyncCooperation}
          onFieldValidity={onFieldValidity}
        />

        {/* Card 3: Media Concurrency Protection */}
        <Card
          variant="tonal"
          className="space-y-3.5 rounded-[16px] p-4 sm:p-5"
          data-testid="media-concurrency-card"
        >
          <SettingCardHeader
            icon={Film}
            tone="tertiary"
            title="媒体任务并发保护"
            badge={
              parallelMedia
                ? <Badge variant="warning" size="sm">并发已开启</Badge>
                : <Badge variant="success" size="sm">串行保护中</Badge>
            }
            description="控制视频、音频与直播任务在多线程学习中的执行方式"
          />

          <div className="rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4 py-1">
            <SettingToggleRow
              id="engine-parallel-media"
              size="sm"
              title="允许并发播放媒体任务"
              description="默认串行播放视频/音频/直播以防止超星进度回滚，章节测验与文档仍保持并发"
              checked={parallelMedia}
              onCheckedChange={(checked) => {
                const nextValue = Boolean(checked);
                if (onUpdateChaoxing) {
                  onUpdateChaoxing({ parallel_media: nextValue });
                } else {
                  onSyncCooperation?.({ parallelMedia: nextValue });
                }
              }}
            />
          </div>
        </Card>

        {/* Card 4: Local OCS HTTP Server (hidden when backend does not support local OCS) */}
        {capabilities.local_ocs_server && (
          <LocalOcsServerCard
            aiDraft={aiDraft}
            isCompact={isCompact}
            onUpdateAi={onUpdateAi}
            onSyncPersistedEngine={onSyncPersistedEngine}
          />
        )}
      </div>
    </div>
  );
}

export default EngineSection;
