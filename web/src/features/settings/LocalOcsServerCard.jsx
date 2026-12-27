import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle, ChevronDown, ChevronUp, Eye, EyeOff, RefreshCw, Server,
} from 'lucide-react';
import { toast } from 'sonner';
import { aiApi } from '../../api/aiApi';
import { queryKeys } from '../../app/queryClient';
import {
  Badge, Button, Card, ConfirmDialog, CopyButton, Input, Label, Switch,
} from '../../components/ui';
import { generateLocalServerToken, isRemoteOrMobileOcsHost } from './settingsHelpers';

/**
 * Local OCS HTTP Question Server Card (`127.0.0.1:<port>/query`):
 * - Connects to `aiApi.getServerStatus` and `aiApi.toggleServer`
 * - Port control, masked Token view/copy/regenerate (with MD3 401 confirmation dialog)
 * - One-click Copy for OCS AnswererWrapper JSON (`ocsConfigJson`)
 * - Remote / mobile host warning banner when accessed outside local desktop
 */
export function LocalOcsServerCard({ aiDraft, isCompact, onUpdateAi, onSyncPersistedEngine }) {
  const queryClient = useQueryClient();
  const [showToken, setShowToken] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [confirmRegenOpen, setConfirmRegenOpen] = useState(false);

  const serverQuery = useQuery({
    queryKey: queryKeys.aiServerStatus,
    queryFn: () => aiApi.getServerStatus(),
  });

  const status = serverQuery.data || {};
  const engine = aiDraft?.engine || {};
  const running = Boolean(status.running);
  const port = Number(engine.localServerPort ?? status.port ?? 3005);
  const token = String(engine.localServerToken || '');
  const listenUrl = status.url || `http://127.0.0.1:${port}/query`;
  const ocsConfigJson = status.ocsConfigJson || '';
  const isRemoteOrMobile = isRemoteOrMobileOcsHost(isCompact);

  const applyServerMutation = async ({ enable, nextPort, nextToken, successText }) => {
    setToggling(true);
    try {
      const payload = { enable: Boolean(enable), port: Number(nextPort) || 3005 };
      if (nextToken !== undefined) payload.token = nextToken;
      const nextStatus = await aiApi.toggleServer(payload);
      queryClient.setQueryData(queryKeys.aiServerStatus, nextStatus);
      const persistedEnginePatch = {
        localServerEnabled: Boolean(nextStatus?.running),
        localServerPort: Number(nextStatus?.port || payload.port),
        ...(nextToken !== undefined ? { localServerToken: nextToken } : {}),
      };
      if (typeof onSyncPersistedEngine === 'function') {
        onSyncPersistedEngine(persistedEnginePatch);
      } else {
        queryClient.setQueryData(queryKeys.aiConfig, (old) => {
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
      toast.error(err?.message || '切换本地 OCS 服务状态失败');
    } finally {
      setToggling(false);
    }
  };

  const handleToggle = (checked) => {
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
    <Card variant="tonal" padding="md" className="space-y-4" data-testid="local-ocs-server-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <Server className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-on-surface">本地 OCS HTTP 题库服务</h3>
              <Badge variant={running ? 'success' : 'neutral'} size="sm">
                {running ? '运行中' : '已停止'}
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              向本机浏览器的 OCS 网课助手油猴脚本开放本地题库与 AI 多模型查题接口。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Switch
            id="local-ocs-toggle"
            checked={running}
            disabled={toggling}
            onCheckedChange={(checked) => handleToggle(Boolean(checked))}
          />
          <Label htmlFor="local-ocs-toggle" className="cursor-pointer text-xs">
            {running ? '已开启' : '未开启'}
          </Label>
        </div>
      </div>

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

      <div className="grid gap-3.5 sm:grid-cols-12">
        <div className="space-y-1 sm:col-span-8">
          <Label htmlFor="local-ocs-url">监听接口地址</Label>
          <div className="flex items-center gap-1.5">
            <Input
              id="local-ocs-url"
              readOnly
              value={listenUrl}
              className="selectable-content font-mono text-xs"
            />
            <CopyButton text={listenUrl} variant="tonal" label="复制地址" />
          </div>
        </div>

        <div className="space-y-1 sm:col-span-4">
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
            className="font-mono text-xs tnum"
          />
        </div>

        <div className="space-y-1 sm:col-span-12">
          <Label htmlFor="local-ocs-token">访问令牌 (Bearer Token)</Label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] flex-1">
              <Input
                id="local-ocs-token"
                readOnly
                value={showToken ? (token || '启动服务后自动生成') : maskedToken}
                className="selectable-content pr-10 font-mono text-xs"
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

      <div className="rounded-[12px] bg-app-canvas p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-xs font-semibold text-on-surface">OCS AnswererWrapper 题库配置 JSON</p>
            <p className="text-[11px] text-on-surface-variant">
              直接复制到浏览器油猴脚本「OCS 网课助手 → 题库配置」中即可接入。
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <CopyButton
              text={ocsConfigJson}
              variant="tonal"
              label="复制配置 JSON"
              disabled={!ocsConfigJson}
            />
            <Button
              type="button"
              variant="text"
              size="sm"
              aria-expanded={showJson}
              onClick={() => setShowJson((v) => !v)}
            >
              <span>{showJson ? '收起预览' : '预览 JSON'}</span>
              {showJson
                ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
            </Button>
          </div>
        </div>

        {showJson && (
          <pre className="selectable-content max-h-56 overflow-auto rounded-[10px] bg-surface-container-high p-3 font-mono text-[11px] leading-relaxed text-on-surface">
            {ocsConfigJson || '正在加载配置模板...'}
          </pre>
        )}
      </div>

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
