import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bell, FolderOpen, LogOut, Palette, Power, UserCircle2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  Badge, Button, Card, ConfirmDialog, Input, Label, SegmentedButton, Select, Switch,
} from '../../components/ui';
import { desktopBridge, isTauriDesktop } from '../../lib/desktopBridge';
import { loadDownloadDir, saveDownloadDir } from '../../lib/downloadDir';
import { useTheme } from '../../lib/themeContext';
import { useSessionStore } from '../../stores';
import { NOTIFICATION_PROVIDERS } from './settingsHelpers';

/**
 * `/settings/preferences`:
 * - 5 notification services (+ none) dynamic form (including Telegram tg_chat_id)
 * - Auto-shutdown default toggle (with 3-second read-lock ConfirmDialog)
 * - Local download directory preference (with Tauri native folder picker)
 * - 3-state appearance theme switcher & current account / logout card
 */
export function PreferencesSection({ chaoxingDraft, onUpdateChaoxing }) {
  const navigate = useNavigate();
  const { preference, setPreference } = useTheme();
  const userInfo = useSessionStore((s) => s.userInfo);
  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);
  const logout = useSessionStore((s) => s.logout);

  const [downloadDir, setDownloadDir] = useState(() => loadDownloadDir());
  const [pickingDir, setPickingDir] = useState(false);
  const [confirmShutdownOpen, setConfirmShutdownOpen] = useState(false);
  const [confirmLogoutOpen, setConfirmLogoutOpen] = useState(false);

  if (!chaoxingDraft) return null;

  const notification = chaoxingDraft.notification_config || {};
  const provider = notification.provider || '';
  const providerMeta = NOTIFICATION_PROVIDERS.find((p) => p.value === provider) || NOTIFICATION_PROVIDERS[0];
  const needsUrl = Boolean(provider && provider !== 'Windows');
  const shutdownEnabled = chaoxingDraft.shutdown_on_complete === true;
  const desktop = isTauriDesktop();

  const updateNotification = (field, value) => {
    onUpdateChaoxing((prev) => ({
      ...prev,
      notification_config: {
        ...(prev.notification_config || {}),
        [field]: value,
      },
    }));
  };

  const handleShutdownToggle = (checked) => {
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

  return (
    <div className="space-y-4">
      {/* 1. Notifications */}
      <Card variant="tonal" padding="md" className="space-y-4" data-testid="notifications-card">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <Bell className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-on-surface">任务通知服务</h3>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              学习任务完成、异常中断或需要处理时的提醒推送方式。
            </p>
          </div>
        </div>

        <div className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor="pref-notify-provider">通知渠道</Label>
            <Select
              id="pref-notify-provider"
              value={provider}
              onChange={(e) => updateNotification('provider', e.target.value)}
            >
              {NOTIFICATION_PROVIDERS.map((item) => (
                <option key={item.value || 'none'} value={item.value}>
                  {item.label}
                </option>
              ))}
            </Select>
          </div>

          {needsUrl && (
            <div className="space-y-1">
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

          {provider === 'Telegram' && (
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
          )}
        </div>
      </Card>

      {/* 2. Auto shutdown */}
      <Card variant="tonal" padding="md" className="space-y-3" data-testid="shutdown-card">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
              <Power className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <Label htmlFor="pref-shutdown-complete" className="cursor-pointer text-sm font-semibold text-on-surface">
                完成后自动关机默认开关
              </Label>
              <p className="mt-0.5 text-xs leading-relaxed text-on-surface-variant">
                {shutdownEnabled
                  ? '刷取任务正常完成或部分完成后，将启动 60 秒关机倒计时，期间可随时取消。'
                  : '适用于自动学习、学习次数、视频时长、阅读时长与资源下载；手动停止或异常不会关机。'}
              </p>
            </div>
          </div>
          <Switch
            id="pref-shutdown-complete"
            checked={shutdownEnabled}
            onCheckedChange={(checked) => handleShutdownToggle(Boolean(checked))}
          />
        </div>
      </Card>

      {/* 3. Local download directory */}
      <Card variant="tonal" padding="md" className="space-y-3" data-testid="download-dir-card">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
            <FolderOpen className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-on-surface">本机下载目录偏好</h3>
            <p className="mt-0.5 text-xs text-on-surface-variant">
              仅保存在本机浏览器/客户端，用于课程资源下载任务的默认保存路径。
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[220px] flex-1">
            <Label htmlFor="pref-download-dir" className="sr-only">下载目录路径</Label>
            <Input
              id="pref-download-dir"
              value={downloadDir}
              onChange={(e) => setDownloadDir(e.target.value)}
              onBlur={handleDownloadDirBlur}
              placeholder="例如：D:\Download"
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
      </Card>

      {/* 4. Theme & Account */}
      <Card variant="tonal" padding="md" className="space-y-5" data-testid="theme-and-account-card">
        <div className="space-y-3">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
              <Palette className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-on-surface">外观主题</h3>
              <p className="mt-0.5 text-xs text-on-surface-variant">
                立即切换界面明暗色调，无需等待保存。
              </p>
            </div>
          </div>

          <SegmentedButton
            ariaLabel="外观主题"
            fullWidth
            value={preference}
            onChange={(next) => setPreference(next)}
            options={[
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '暗色' },
              { value: 'system', label: '跟随系统' },
            ]}
          />
        </div>

        <div className="border-t border-outline-variant/60 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-container text-on-primary-container">
                <UserCircle2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold text-on-surface">
                    {userInfo?.display_name || userInfo?.username || '未登录账号'}
                  </p>
                  {userInfo?.use_cookies && <Badge size="sm" variant="neutral">Cookie 会话</Badge>}
                </div>
                {userInfo?.username && (
                  <p className="text-xs text-on-surface-variant tnum">账号：{userInfo.username}</p>
                )}
              </div>
            </div>

            {userInfo && (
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
            )}
          </div>
        </div>
      </Card>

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
