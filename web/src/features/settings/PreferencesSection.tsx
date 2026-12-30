import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle, Bell, FolderOpen, Lock, LogOut, Palette, RefreshCw, ShieldCheck, UserCircle2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  formatEncryptionBackend, getEncryptionStatus, setEncryptionEnabled,
} from '../../api/securityApi';
import {
  Badge, Button, Card, ConfirmDialog, Input, Label, SegmentedButton, Select,
} from '../../components/ui';
import {
  getAndroidShellInfo,
  isAndroidShell,
  requestAndroidNotificationPermission,
} from '../../lib/androidBridge';
import { useCapabilities } from '../../lib/capabilities';
import { desktopBridge, isTauriDesktop } from '../../lib/desktopBridge';
import { getDefaultDownloadDir, loadDownloadDir, saveDownloadDir } from '../../lib/downloadDir';
import { useTheme } from '../../lib/themeContext';
import { useSessionStore } from '../../stores';
import {
  SettingCardFooter, SettingCardHeader, SettingToggleRow,
} from './components';
import { DiagnosticsCard } from './DiagnosticsCard';
import { NOTIFICATION_PROVIDERS, type ChaoxingSettingsDraft } from './settingsHelpers';
import type { ChaoxingUpdater } from './useSettingsDraft';

export interface PreferencesSectionProps {
  chaoxingDraft: ChaoxingSettingsDraft | null;
  onUpdateChaoxing: (updater: ChaoxingUpdater) => void;
}

interface EncryptionStatusState {
  enabled: boolean;
  backend: string;
  available: boolean;
  encrypted_cookies: number;
  plaintext_cookies: number;
}

interface EncryptionMutationResult {
  enabled?: boolean;
  backend?: string;
  available?: boolean;
  encrypted_cookies?: number;
  plaintext_cookies?: number;
  migrated_config_fields?: number;
  migrated_cookie_files?: number;
  restored_config_fields?: number;
  restored_cookie_files?: number;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && err.message) {
    return err.message;
  }
  return fallback;
}

/**
 * `/settings/preferences` — Uniform 4-card tonal layout:
 * 1. `notifications-card`: Task notification channel + auto-shutdown default (`shutdown-card`)
 * 2. `download-dir-card`: Immediate-effect appearance theme + local download directory
 * 3. `credential-encryption-card`: Opt-in local credential & cookie encryption (`enc:v1:`)
 * 4. `theme-and-account-card`: Current account session info + logout confirmation
 */
export function PreferencesSection({ chaoxingDraft, onUpdateChaoxing }: PreferencesSectionProps) {
  const navigate = useNavigate();
  const { preference, setPreference } = useTheme();
  const userInfo = useSessionStore((s) => s.userInfo);
  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);
  const logout = useSessionStore((s) => s.logout);

  const [downloadDir, setDownloadDir] = useState(() => loadDownloadDir());
  const [pickingDir, setPickingDir] = useState(false);
  const [confirmShutdownOpen, setConfirmShutdownOpen] = useState(false);
  const [confirmLogoutOpen, setConfirmLogoutOpen] = useState(false);
  const [androidNotifEnabled, setAndroidNotifEnabled] = useState<boolean | null>(() => {
    if (!isAndroidShell()) return null;
    const info = getAndroidShellInfo();
    return info ? info.notificationsEnabled : null;
  });

  useEffect(() => {
    if (!isAndroidShell() || typeof window === 'undefined') return undefined;
    const refreshShell = () => {
      const info = getAndroidShellInfo();
      if (info) setAndroidNotifEnabled(info.notificationsEnabled);
    };
    window.addEventListener('cx-android-shell-changed', refreshShell);
    window.addEventListener('focus', refreshShell);
    return () => {
      window.removeEventListener('cx-android-shell-changed', refreshShell);
      window.removeEventListener('focus', refreshShell);
    };
  }, []);

  const [encryptionStatus, setEncryptionStatus] = useState<EncryptionStatusState>({
    enabled: false,
    backend: '',
    available: false,
    encrypted_cookies: 0,
    plaintext_cookies: 0,
  });
  const [encryptionLoading, setEncryptionLoading] = useState(true);
  const [encryptionUpdating, setEncryptionUpdating] = useState(false);
  const [encryptionError, setEncryptionError] = useState('');
  const [confirmDisableEncryptionOpen, setConfirmDisableEncryptionOpen] = useState(false);
  const { capabilities } = useCapabilities();

  const hasDraft = Boolean(chaoxingDraft);

  useEffect(() => {
    if (!hasDraft) return undefined;
    let cancelled = false;
    getEncryptionStatus()
      .then((data) => {
        if (cancelled) return;
        setEncryptionStatus({
          enabled: Boolean(data.enabled),
          backend: data.backend || '',
          available: Boolean(data.available),
          encrypted_cookies: data.encrypted_cookies ?? 0,
          plaintext_cookies: data.plaintext_cookies ?? 0,
        });
        setEncryptionError('');
      })
      .catch((err) => {
        if (cancelled) return;
        setEncryptionError(getErrorMessage(err, '获取本地凭据加密状态失败'));
      })
      .finally(() => {
        if (!cancelled) setEncryptionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hasDraft]);

  if (!chaoxingDraft) return null;

  const notification = chaoxingDraft.notification_config || {};
  const provider = notification.provider || '';
  const providerMeta = NOTIFICATION_PROVIDERS.find((p) => p.value === provider) || NOTIFICATION_PROVIDERS[0];
  const needsUrl = Boolean(provider && provider !== 'Windows');
  const shutdownEnabled = chaoxingDraft.shutdown_on_complete === true;
  const androidShell = isAndroidShell();
  const androidInfo = androidShell ? getAndroidShellInfo() : null;
  const desktop = isTauriDesktop() && !androidShell;
  const canShutdown = capabilities.shutdown;
  const canWindowsToast = capabilities.windows_toast;
  const defaultDownloadDir = getDefaultDownloadDir();
  const visibleNotificationProviders = !canWindowsToast
    ? NOTIFICATION_PROVIDERS.filter((item) => item.value !== 'Windows')
    : NOTIFICATION_PROVIDERS;
  const effectiveProvider = !canWindowsToast && provider === 'Windows' ? '' : provider;
  const legacyWindowsOnMobile = !canWindowsToast && provider === 'Windows';
  const showAndroidNotifPermissionRow = androidShell
    && (androidInfo?.sdkInt ?? 0) >= 33
    && androidNotifEnabled === false;

  const handleRequestAndroidNotifications = () => {
    const res = requestAndroidNotificationPermission();
    if (res.granted === true) {
      setAndroidNotifEnabled(true);
      toast.success('已开启系统通知权限');
    } else if (!res.ok) {
      toast.error(res.error || '无法请求系统通知权限，请在系统设置中开启');
    } else {
      const updated = getAndroidShellInfo();
      if (updated?.notificationsEnabled) {
        setAndroidNotifEnabled(true);
        toast.success('已开启系统通知权限');
      }
    }
  };

  const updateNotification = (field: string, value: string) => {
    onUpdateChaoxing((prev) => ({
      ...prev,
      notification_config: {
        ...(prev.notification_config || {}),
        [field]: value,
      },
    }));
  };

  const handleShutdownToggle = (checked: boolean) => {
    if (checked && !shutdownEnabled) {
      setConfirmShutdownOpen(true);
      return;
    }
    onUpdateChaoxing({ shutdown_on_complete: false });
  };

  const handleDownloadDirBlur = () => {
    const saved = saveDownloadDir(downloadDir);
    setDownloadDir(saved || loadDownloadDir());
  };

  const handlePickDownloadDir = async () => {
    if (!desktop || pickingDir) return;
    setPickingDir(true);
    try {
      const picked = await desktopBridge.pickDownloadDir(downloadDir);
      if (typeof picked === 'string' && picked.trim()) {
        const saved = saveDownloadDir(picked);
        setDownloadDir(saved);
        toast.success('本机下载目录已更新');
      }
    } catch {
      toast.error('无法打开系统目录选择器，请手动输入路径');
    } finally {
      setPickingDir(false);
    }
  };

  const handleConfirmLogout = async () => {
    setConfirmLogoutOpen(false);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch {
      toast.error('退出登录失败，请重试');
    }
  };

  const handleRefreshEncryptionStatus = async () => {
    if (encryptionLoading || encryptionUpdating) return;
    setEncryptionLoading(true);
    setEncryptionError('');
    try {
      const data = await getEncryptionStatus();
      setEncryptionStatus({
        enabled: Boolean(data.enabled),
        backend: data.backend || '',
        available: Boolean(data.available),
        encrypted_cookies: data.encrypted_cookies ?? 0,
        plaintext_cookies: data.plaintext_cookies ?? 0,
      });
    } catch (err) {
      setEncryptionError(getErrorMessage(err, '获取本地凭据加密状态失败'));
    } finally {
      setEncryptionLoading(false);
    }
  };

  const applyEncryptionToggle = async (targetEnabled: boolean) => {
    if (encryptionUpdating) return;
    setEncryptionUpdating(true);
    setEncryptionError('');
    try {
      const result = (await setEncryptionEnabled(targetEnabled)) as EncryptionMutationResult;
      setEncryptionStatus((prev) => {
        const migratedCookies = result.migrated_cookie_files ?? 0;
        const restoredCookies = result.restored_cookie_files ?? 0;

        let nextEncrypted = result.encrypted_cookies;
        let nextPlaintext = result.plaintext_cookies;

        if (nextEncrypted === undefined || nextPlaintext === undefined) {
          if (result.enabled) {
            nextEncrypted = prev.encrypted_cookies + migratedCookies;
            nextPlaintext = Math.max(0, prev.plaintext_cookies - migratedCookies);
          } else {
            nextEncrypted = Math.max(0, prev.encrypted_cookies - restoredCookies);
            nextPlaintext = prev.plaintext_cookies + restoredCookies;
          }
        }

        return {
          enabled: Boolean(result.enabled),
          backend: result.backend || prev.backend,
          available: Boolean(result.available),
          encrypted_cookies: nextEncrypted,
          plaintext_cookies: nextPlaintext,
        };
      });

      if (targetEnabled) {
        const migratedConfig = result.migrated_config_fields ?? 0;
        const migratedCookies = result.migrated_cookie_files ?? 0;
        toast.success(
          `已启用本地凭据加密（迁移 ${migratedConfig} 项配置字段、${migratedCookies} 个 Cookie 文件）`,
        );
      } else {
        const restoredConfig = result.restored_config_fields ?? 0;
        const restoredCookies = result.restored_cookie_files ?? 0;
        toast.success(
          `已关闭本地凭据加密并还原为明文（还原 ${restoredConfig} 项配置字段、${restoredCookies} 个 Cookie 文件）`,
        );
      }
    } catch (err) {
      const message = getErrorMessage(err, targetEnabled ? '启用本地凭据加密失败' : '关闭本地凭据加密失败');
      setEncryptionError(message);
      toast.error(message);
    } finally {
      setEncryptionUpdating(false);
    }
  };

  const handleEncryptionToggle = (checked: boolean) => {
    if (encryptionLoading || encryptionUpdating || !encryptionStatus.available) return;
    if (checked && !encryptionStatus.enabled) {
      void applyEncryptionToggle(true);
      return;
    }
    if (!checked && encryptionStatus.enabled) {
      setConfirmDisableEncryptionOpen(true);
    }
  };

  const encryptionBackendLabel = formatEncryptionBackend(encryptionStatus.backend);
  const encryptionToggleDisabled = encryptionLoading || encryptionUpdating || !encryptionStatus.available;

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      {/* Left Column: Notifications & Local Client Preferences */}
      <div className="min-w-0 space-y-4">
        {/* Card 1: Notifications & Post-Task Behavior */}
        <Card
          variant="tonal"
          className="space-y-4 rounded-[16px] p-4 sm:p-5"
          data-testid="notifications-card"
        >
        <SettingCardHeader
          icon={Bell}
          tone="primary"
          title={!canShutdown ? '任务通知' : '任务通知与完成后行为'}
          description={
            !canShutdown
              ? '学习任务完成、异常中断或需要处理时的推送方式'
              : '学习任务完成、异常中断或需要处理时的推送方式与自动关机策略'
          }
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="pref-notify-provider">通知渠道</Label>
            <Select
              id="pref-notify-provider"
              value={effectiveProvider}
              onChange={(e) => updateNotification('provider', e.target.value)}
            >
              {visibleNotificationProviders.map((item) => (
                <option key={item.value || 'none'} value={item.value}>
                  {item.label}
                </option>
              ))}
            </Select>
          </div>

          {provider === 'Telegram' ? (
            <div className="space-y-1">
              <Label htmlFor="pref-notify-tg-chat-id">Telegram Chat ID</Label>
              <Input
                id="pref-notify-tg-chat-id"
                value={notification.tg_chat_id || ''}
                onChange={(e) => updateNotification('tg_chat_id', e.target.value)}
                placeholder="例如：123456789"
                className="font-mono text-xs"
              />
            </div>
          ) : (
            <div className="flex flex-col justify-center rounded-[12px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-xs leading-relaxed text-on-surface-variant">
              {legacyWindowsOnMobile
                ? '当前为非 Windows 平台，历史配置中的 Windows 桌面通知已自动停用，如需推送请选择外部 Webhook 渠道。'
                : provider === 'Windows'
                  ? '直接推送 Windows 系统桌面通知，无需额外配置 Webhook 地址。'
                  : !provider
                    ? '当前未开启任务通知，可按需选择外部 Webhook 推送渠道。'
                    : `已选择 ${providerMeta.label}，请在下方填写对应的推送 URL。`}
            </div>
          )}

          {needsUrl && (
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="pref-notify-url">通知推送 URL</Label>
              <Input
                id="pref-notify-url"
                value={notification.url || ''}
                onChange={(e) => updateNotification('url', e.target.value)}
                placeholder="https://..."
                className="font-mono text-xs"
              />
              {providerMeta.hint && (
                <p className="break-all font-mono text-[11px] text-on-surface-variant">
                  示例：{providerMeta.hint}
                </p>
              )}
            </div>
          )}
        </div>

        {showAndroidNotifPermissionRow && (
          <div
            data-testid="android-notification-permission-row"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4 py-3 text-xs"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="font-medium text-on-surface">系统后台保活通知权限未开启</p>
              <p className="text-on-surface-variant">开启通知权限以便查看后台学习进度常驻通知。</p>
            </div>
            <Button type="button" variant="tonal" size="sm" onClick={handleRequestAndroidNotifications}>
              授权通知
            </Button>
          </div>
        )}

        {canShutdown && (
          <div
            className="rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4 py-1"
            data-testid="shutdown-card"
          >
            <SettingToggleRow
              id="pref-shutdown-complete"
              title="完成后自动关机默认开关"
              description={
                shutdownEnabled
                  ? '刷取任务正常完成或部分完成后，将启动 60 秒关机倒计时，期间可随时取消。'
                  : '适用于自动学习、学习次数、视频时长、阅读时长与资源下载；手动停止或异常不会关机。'
              }
              checked={shutdownEnabled}
              onCheckedChange={(checked) => handleShutdownToggle(Boolean(checked))}
            />
          </div>
        )}
      </Card>

      {/* Card 2: Appearance Theme & Local Download Directory */}
      <Card
        variant="tonal"
        className="space-y-4 rounded-[16px] p-4 sm:p-5"
        data-testid="download-dir-card"
      >
        <SettingCardHeader
          icon={Palette}
          tone="secondary"
          title="外观主题与本机下载目录"
          badge={<Badge variant="outlined" size="sm">即时生效</Badge>}
          description="仅保存在本机客户端/浏览器，修改后立即生效"
        />

        <div className="space-y-2">
          <span className="block text-[13px] font-medium text-on-surface">外观主题</span>
          <SegmentedButton
            ariaLabel="外观主题"
            fullWidth
            value={preference}
            onChange={(next) => {
              if (next === 'light' || next === 'dark' || next === 'system') {
                setPreference(next);
              }
            }}
            options={[
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '暗色' },
              { value: 'system', label: '跟随系统' },
            ]}
          />
        </div>

        <div className="space-y-2 border-t border-outline-variant/50 pt-4">
          <Label htmlFor="pref-download-dir">本机下载目录偏好</Label>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[220px] flex-1">
              <Input
                id="pref-download-dir"
                value={downloadDir}
                onChange={(e) => setDownloadDir(e.target.value)}
                onBlur={handleDownloadDirBlur}
                placeholder={`例如：${defaultDownloadDir}`}
                className="font-mono text-xs"
              />
            </div>
            {desktop && (
              <Button
                type="button"
                variant="tonal"
                size="sm"
                loading={pickingDir}
                onClick={() => void handlePickDownloadDir()}
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>选择文件夹</span>
              </Button>
            )}
          </div>
          <p className="text-xs text-on-surface-variant">
            用于课程资源下载任务的默认保存路径，失焦或选择文件夹后自动保存至本机。
          </p>
        </div>
      </Card>

      </div>

      {/* Right Column: Local Credential Security & Current Account */}
      <div className="min-w-0 space-y-4">
        {/* Card 3: Local Credential Encryption */}
        <Card
          variant="tonal"
          className="space-y-4 rounded-[16px] p-4 sm:p-5"
          data-testid="credential-encryption-card"
        >
        <SettingCardHeader
          icon={encryptionStatus.enabled ? ShieldCheck : Lock}
          tone={encryptionStatus.enabled ? 'tertiary' : 'primary'}
          title="本地凭据加密"
          badge={(
            <>
              {encryptionLoading ? (
                <Badge
                  variant="neutral"
                  size="sm"
                  className="bg-surface-container"
                  data-testid="encryption-status-badge"
                >
                  读取中...
                </Badge>
              ) : !encryptionStatus.available ? (
                <Badge variant="warning" size="sm" data-testid="encryption-status-badge">
                  不可用
                </Badge>
              ) : encryptionStatus.enabled ? (
                <Badge variant="success" size="sm" data-testid="encryption-status-badge">
                  已启用
                </Badge>
              ) : (
                <Badge
                  variant="neutral"
                  size="sm"
                  className="bg-surface-container"
                  data-testid="encryption-status-badge"
                >
                  未启用
                </Badge>
              )}
              {!encryptionLoading && encryptionBackendLabel && (
                <Badge variant="outlined" size="sm" data-testid="encryption-backend-badge">
                  {encryptionBackendLabel}
                </Badge>
              )}
              <Badge variant="outlined" size="sm">即时生效</Badge>
            </>
          )}
          description="使用本机密钥存储保护 config.ini 敏感凭据与 .cookies/*.json，开启或关闭即时迁移生效"
        />

        <div className="rounded-[14px] border border-outline-variant/50 bg-app-canvas px-4 py-1">
          <SettingToggleRow
            id="pref-credential-encryption"
            title="启用本地凭据加密"
            description={
              encryptionUpdating
                ? (encryptionStatus.enabled
                  ? '正在解密并还原本地凭据与 Cookie 文件，请稍候...'
                  : '正在加密迁移本地凭据与 Cookie 文件，请稍候...')
                : '默认关闭以兼容手动编辑明文 config.ini；开启后会将敏感字段与 .cookies/*.json 自动迁移为 enc:v1: 密文格式。'
            }
            checked={encryptionStatus.enabled}
            disabled={encryptionToggleDisabled}
            onCheckedChange={(checked) => handleEncryptionToggle(Boolean(checked))}
          />
        </div>

        <div
          className="space-y-1.5 rounded-[12px] border border-outline-variant/40 bg-surface-container px-3.5 py-2.5 text-xs leading-relaxed text-on-surface-variant"
          data-testid="encryption-migration-info"
        >
          <p>
            加密范围覆盖 <code className="font-mono text-[11px] text-on-surface">config.ini</code> 中的账号密码、AI API Key、题库 Token、通知密钥、代理密码，以及 <code className="font-mono text-[11px] text-on-surface">.cookies/*.json</code> 会话文件（统一前缀 <code className="font-mono text-[11px] text-on-surface">enc:v1:</code>）。
          </p>
          {!encryptionLoading && !encryptionError && (
            <p className="tnum" data-testid="encryption-status-summary">
              加密后端：{encryptionBackendLabel || '未检测到可用后端'} · 已加密 Cookie：{encryptionStatus.encrypted_cookies} 个 · 明文 Cookie：{encryptionStatus.plaintext_cookies} 个
            </p>
          )}
        </div>

        {!encryptionLoading && !encryptionError && !encryptionStatus.available && (
          <div
            role="note"
            data-testid="encryption-unavailable-note"
            className="flex items-start gap-2 rounded-[12px] bg-warning-container px-3.5 py-2.5 text-xs leading-relaxed text-on-warning-container"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>当前运行环境未检测到可用的本机凭据加密后端，暂无法开启加密；凭据将继续以明文方式读写。</span>
          </div>
        )}

        {encryptionError && (
          <div
            role="alert"
            data-testid="encryption-error"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] bg-error-container px-3.5 py-2.5 text-xs text-on-error-container"
          >
            <span>{encryptionError}</span>
            <Button
              type="button"
              variant="outlined"
              size="sm"
              disabled={encryptionLoading || encryptionUpdating}
              onClick={() => void handleRefreshEncryptionStatus()}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重试</span>
            </Button>
          </div>
        )}
      </Card>

      {/* Card 4: Current Account & Session */}
      <Card
        variant="tonal"
        className="space-y-4 rounded-[16px] p-4 sm:p-5"
        data-testid="theme-and-account-card"
      >
        <SettingCardHeader
          icon={UserCircle2}
          tone="secondary"
          title="当前账号与登录会话"
          description="查看当前已认证的学习通账号信息或安全退出"
        />

        <SettingCardFooter
          meta={(
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-container text-on-primary-container">
                <UserCircle2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-sm font-semibold text-on-surface">
                    {userInfo?.display_name || userInfo?.username || '未登录账号'}
                  </p>
                  {userInfo?.use_cookies && (
                    <Badge size="sm" variant="neutral" className="bg-surface-container">
                      Cookie 会话
                    </Badge>
                  )}
                </div>
                {userInfo?.username && (
                  <p className="text-xs text-on-surface-variant tnum">账号：{userInfo.username}</p>
                )}
              </div>
            </div>
          )}
          actions={userInfo ? (
            <Button
              type="button"
              variant="error-tonal"
              size="sm"
              loading={isLoggingOut}
              onClick={() => setConfirmLogoutOpen(true)}
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>退出登录</span>
            </Button>
          ) : null}
        />
      </Card>

      {!desktop && <DiagnosticsCard />}
      </div>

      {canShutdown && (
        <ConfirmDialog
          open={confirmShutdownOpen}
          title="确认开启完成后自动关机"
          message={'开启后，刷取任务完成或部分完成时系统将启动 60 秒关机倒计时并关闭计算机，请提前保存其他软件中未保存的工作。\n\n倒计时期间可在进度页或顶部横幅取消关机；手动停止或任务异常不会触发关机。'}
          confirmLabel="确认开启"
          cancelLabel="取消"
          readSeconds={3}
          variant="warning"
          onCancel={() => setConfirmShutdownOpen(false)}
          onConfirm={() => {
            setConfirmShutdownOpen(false);
            onUpdateChaoxing({ shutdown_on_complete: true });
          }}
        />
      )}

      <ConfirmDialog
        open={confirmDisableEncryptionOpen}
        title="确认关闭本地凭据加密"
        message={'关闭后，系统会将已加密存储的 config.ini 敏感凭据与 .cookies/*.json 文件全部解密并还原为磁盘明文。\n\n若当前设备为多人共用或目录开启了云盘同步，请谨慎关闭。'}
        confirmLabel="确认关闭并解密"
        cancelLabel="取消"
        variant="danger"
        onCancel={() => setConfirmDisableEncryptionOpen(false)}
        onConfirm={() => {
          setConfirmDisableEncryptionOpen(false);
          void applyEncryptionToggle(false);
        }}
      />

      <ConfirmDialog
        open={confirmLogoutOpen}
        title="确认退出当前账号"
        message="退出后将清除本机已保存的登录会话状态，并返回登录页面。"
        confirmLabel="确认退出"
        cancelLabel="取消"
        variant="danger"
        onCancel={() => setConfirmLogoutOpen(false)}
        onConfirm={() => void handleConfirmLogout()}
      />
    </div>
  );
}

export default PreferencesSection;
