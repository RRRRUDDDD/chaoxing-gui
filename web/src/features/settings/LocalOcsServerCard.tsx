import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, Eye, EyeOff, RefreshCw, Server,
} from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import {
  Badge, Button, Card, ConfirmDialog, CopyButton, Input, Label, Switch,
} from '../../components/ui';
import { useCapabilities } from '../../lib/capabilities';
import { CollapsibleRow, SettingCardHeader } from './components';
import {
  generateLocalServerToken,
  isRemoteOrMobileOcsHost,
  type AiConfig,
  type AiEngineConfig,
} from './settingsHelpers';
import type { AiUpdater } from './useSettingsDraft';

export interface AiServerStatus {
  running?: boolean;
  port?: number;
  url?: string;
  error?: string;
  ocsConfigJson?: string;
}

export interface LocalOcsServerCardProps {
  aiDraft: AiConfig | null;
  isCompact: boolean;
  onUpdateAi: (updater: AiUpdater) => void;
  onSyncPersistedEngine?: (enginePatch: Partial<AiEngineConfig>) => void;
}

interface AiConfigCacheShape {
  config?: AiConfig | null;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * Local OCS HTTP Question Server Card (`127.0.0.1:<port>/query`):
 * - Connects to `aiApi.getServerStatus` and `aiApi.toggleServer` (immediate effect)
 * - Strictly 1 `role="switch"` inside `local-ocs-server-card`
 * - Always-visible remote/mobile warning & error banner outside the collapsible body
 * - Async-safe auto-expand when `running` or `status.error` resolves true
 * - Port control, masked Token view/copy/regenerate (with MD3 401 confirmation dialog)
 * - Nested collapsible AnswererWrapper JSON preview with `CopyButton` as sibling `headerExtra`
 */
export function LocalOcsServerCard({
  aiDraft,
  isCompact,
  onUpdateAi,
  onSyncPersistedEngine,
}: LocalOcsServerCardProps) {
  const queryClient = useQueryClient();
  const [showToken, setShowToken] = useState(false);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [toggling, setToggling] = useState(false);
  const [confirmRegenOpen, setConfirmRegenOpen] = useState(false);
  const { capabilities } = useCapabilities();
  const localServerSupported = capabilities.local_ocs_server;

  const serverQuery = useQuery<AiServerStatus>({
    queryKey: queryKeys.aiServerStatus,
    queryFn: () => aiApi.getServerStatus() as Promise<AiServerStatus>,
  });

  const status: AiServerStatus = serverQuery.data || {};
  const engine = aiDraft?.engine || {};
  const running = Boolean(status.running);
  const port = Number(engine.localServerPort ?? status.port ?? 3005);
  const token = String(engine.localServerToken || '');
  const listenUrl = status.url || `http://127.0.0.1:${port}/query`;
  const ocsConfigJson = status.ocsConfigJson || '';
  const isRemoteOrMobile = isRemoteOrMobileOcsHost(isCompact);
  const detailsOpen = userOpen ?? (running || Boolean(status.error));

  const applyServerMutation = async ({
    enable,
    nextPort,
    nextToken,
    successText,
  }: {
    enable: boolean;
    nextPort: number;
    nextToken?: string;
    successText?: string;
  }) => {
    setToggling(true);
    try {
      const payload: { enable: boolean; port: number; token?: string } = {
        enable: Boolean(enable),
        port: Number(nextPort) || 3005,
      };
      if (nextToken !== undefined) payload.token = nextToken;
      const nextStatus = (await aiApi.toggleServer(payload)) as AiServerStatus;
      queryClient.setQueryData(queryKeys.aiServerStatus, nextStatus);
      const persistedEnginePatch: Partial<AiEngineConfig> = {
        localServerEnabled: Boolean(nextStatus?.running),
        localServerPort: Number(nextStatus?.port || payload.port),
        ...(nextToken !== undefined ? { localServerToken: nextToken } : {}),
      };
      if (typeof onSyncPersistedEngine === 'function') {
        onSyncPersistedEngine(persistedEnginePatch);
      } else {
        queryClient.setQueryData<AiConfigCacheShape | undefined>(queryKeys.aiConfig, (old) => {
          if (!old?.config) return old;
          return {
            ...old,
            config: {
              ...old.config,
              engine: { ...(old.config.engine || {}), ...persistedEnginePatch },
            },
          };
        });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.aiConfig });
      if (nextStatus?.error) {
        toast.error(`本地 OCS 服务异常：${nextStatus.error}`);
      } else if (successText) {
        toast.success(successText);
      }
    } catch (err) {
      toast.error(getErrorMessage(err, '切换本地 OCS 服务状态失败'));
    } finally {
      setToggling(false);
    }
  };

  const handleToggle = (checked: boolean) => {
    void applyServerMutation({
      enable: checked,
      nextPort: port,
      successText: checked ? '本地 OCS 服务已启动' : '本地 OCS 服务已停止',
    });
  };

  const handleConfirmRegenerateToken = () => {
    setConfirmRegenOpen(false);
    const nextToken = generateLocalServerToken();
    void applyServerMutation({
      enable: running,
      nextPort: port,
      nextToken,
      successText: '访问 Token 已重新生成，旧脚本需同步更新',
    });
  };

  const maskedToken = token
    ? `${token.slice(0, 4)}${'•'.repeat(Math.max(8, token.length - 8))}${token.slice(-4)}`
    : '启动服务后自动生成';

  return (
    <Card
      variant="tonal"
      className="space-y-3.5 rounded-[16px] p-4 sm:p-5"
      data-testid="local-ocs-server-card"
    >
      <SettingCardHeader
        icon={Server}
        tone={running ? 'tertiary' : 'secondary'}
        title="本地 OCS HTTP 题库服务"
        badge={(
          <>
            <Badge
              variant={running ? 'success' : 'neutral'}
              size="sm"
              className={!running ? 'bg-surface-container' : undefined}
            >
              {running ? '运行中' : '已停止'}
            </Badge>
            <Badge variant="outlined" size="sm">即时生效</Badge>
          </>
        )}
        description="向本机浏览器 OCS 网课助手油猴脚本开放查题接口（开关与重置令牌即时生效；修改监听端口后请保存设置或重新开启服务生效）"
        action={(
          <div className="flex items-center gap-2 pt-1">
            <Switch
              id="local-ocs-toggle"
              checked={running}
              disabled={toggling || !localServerSupported}
              onCheckedChange={(checked) => handleToggle(Boolean(checked))}
            />
            <Label htmlFor="local-ocs-toggle" className="cursor-pointer text-xs">
              {running ? '已开启' : '未开启'}
            </Label>
          </div>
        )}
      />

      {isRemoteOrMobile && (
        <div
          role="note"
          data-testid="local-ocs-remote-warning"
          className="flex items-start gap-2 rounded-[12px] bg-warning-container px-3.5 py-2.5 text-xs leading-relaxed text-on-warning-container"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>仅限本机桌面浏览器油猴脚本接入（监听 127.0.0.1），移动端或非本机远程访问不可直连。</span>
        </div>
      )}

      {status.error && (
        <p role="alert" className="rounded-[12px] bg-error-container px-3 py-2 text-xs text-on-error-container">
          服务启动异常：{status.error}
        </p>
      )}

      <CollapsibleRow
        title="连接信息与油猴接入配置"
        summary={`127.0.0.1:${port} · ${token ? 'Token 已就绪' : '启动后自动生成'}`}
        summaryTone={running ? 'success' : 'neutral'}
        open={detailsOpen}
        onOpenChange={(next) => setUserOpen(next)}
        testId="local-ocs-details-accordion"
      >
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-12 xl:grid-cols-1 2xl:grid-cols-12">
          <div className="space-y-1 sm:col-span-8 xl:col-span-1 2xl:col-span-8">
            <Label htmlFor="local-ocs-url">监听接口地址</Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="local-ocs-url"
                readOnly
                value={listenUrl}
                className="selectable-content bg-app-canvas font-mono text-xs"
              />
              <CopyButton text={listenUrl} variant="tonal" label="复制地址" />
            </div>
          </div>

          <div className="space-y-1 sm:col-span-4 xl:col-span-1 2xl:col-span-4">
            <Label htmlFor="local-ocs-port">监听端口</Label>
            <Input
              id="local-ocs-port"
              type="number"
              min={1024}
              max={65535}
              value={port}
              onChange={(e) => {
                const nextPort = Number(e.target.value);
                onUpdateAi((prev) => ({
                  ...prev,
                  engine: {
                    ...(prev.engine || {}),
                    localServerPort: Number.isFinite(nextPort) ? nextPort : 3005,
                  },
                }));
              }}
              className="bg-app-canvas font-mono text-xs tnum"
            />
            <p className="text-[11px] text-on-surface-variant">
              修改端口后保存或重启服务生效
            </p>
          </div>

          <div className="space-y-1 sm:col-span-12 xl:col-span-1 2xl:col-span-12">
            <Label htmlFor="local-ocs-token">访问令牌 (Bearer Token)</Label>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Input
                  id="local-ocs-token"
                  readOnly
                  value={showToken ? (token || '启动服务后自动生成') : maskedToken}
                  className="selectable-content bg-app-canvas pr-10 font-mono text-xs"
                />
                <button
                  type="button"
                  aria-label={showToken ? '隐藏本地服务 Token' : '显示本地服务 Token'}
                  disabled={!token}
                  onClick={() => setShowToken((v) => !v)}
                  className="md-state-layer absolute right-1.5 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full text-on-surface-variant disabled:opacity-38"
                >
                  {showToken ? <EyeOff className="h-4 w-4" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
                </button>
              </div>
              <CopyButton text={token} variant="tonal" label="复制 Token" disabled={!token} />
              <Button
                type="button"
                variant="outlined"
                size="sm"
                disabled={toggling}
                onClick={() => setConfirmRegenOpen(true)}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重新生成 Token</span>
              </Button>
            </div>
          </div>
        </div>

        <CollapsibleRow
          title="OCS AnswererWrapper 题库配置 JSON"
          summary="油猴脚本一键接入"
          headerExtra={(
            <CopyButton
              text={ocsConfigJson}
              variant="tonal"
              label="复制配置 JSON"
              disabled={!ocsConfigJson}
            />
          )}
          className="bg-app-canvas"
        >
          <p className="text-xs text-on-surface-variant">
            直接复制到浏览器油猴脚本「OCS 网课助手 → 题库配置」中即可接入。
          </p>
          <pre className="selectable-content max-h-56 overflow-auto rounded-[10px] border border-outline-variant/40 bg-surface-container p-3 font-mono text-[11px] leading-relaxed text-on-surface">
            {ocsConfigJson || '正在加载配置模板...'}
          </pre>
        </CollapsibleRow>
      </CollapsibleRow>

      <ConfirmDialog
        open={confirmRegenOpen}
        title="确认重新生成本地服务 Token"
        message={'重置后旧 Token 将立即失效并返回 401 认证错误。\n\n请务必同步更新浏览器油猴脚本中的 Authorization 请求头或重新复制 AnswererWrapper JSON。'}
        confirmLabel="确认重置 Token"
        cancelLabel="取消"
        variant="danger"
        onCancel={() => setConfirmRegenOpen(false)}
        onConfirm={handleConfirmRegenerateToken}
      />
    </Card>
  );
}

export default LocalOcsServerCard;
