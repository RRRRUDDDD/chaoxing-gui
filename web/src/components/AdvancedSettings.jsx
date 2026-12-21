import { useEffect, useState } from 'react';
import Button from './ui/Button';
import Input from './ui/Input';
import Label from './ui/Label';
import Select from './ui/Select';
import Textarea from './ui/Textarea';
import NumberInput from './ui/NumberInput';
import ConfirmDialog from './ui/ConfirmDialog';
import SettingsDisclosure from './SettingsDisclosure';
import ExternalLink from './ExternalLink';
import { updateTikuSettings } from '../lib/courseSelection';
import { Database, Bell, AppWindow, Settings2, Power, Sparkles, RefreshCw, Loader2, ClipboardEdit, Clock } from 'lucide-react';
import { desktopBridge, isTauriDesktop } from '../lib/desktopBridge';
import { updateLabels } from '../lib/uiText';
import { useDesktopUpdate } from '../lib/updateContext';
import pkg from '../../package.json';

const SectionHeader = ({ icon: Icon, title, description }) => (
  <div className="mb-4 flex items-start gap-2.5">
    <Icon className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
    <div className="min-w-0">
      <h3 className="text-sm font-semibold leading-tight">{title}</h3>
      <p className="mt-1 text-xs leading-snug text-faint">{description}</p>
    </div>
  </div>
);

function normalizeTikuSubmitMode(value) {
  if (value === true || value === 1) return 'auto';
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'auto' || text === 'true' || text === '1' || text === 'yes') return 'auto';
  if (text === 'review') return 'review';
  return 'save';
}

// 折叠标题上的题库状态摘要：让用户不必展开也能知道当前配置形态。
export function tikuStatusSummary(tiku = {}) {
  const hasOcs = typeof tiku.config === 'string' && tiku.config.trim() !== '';
  const hasAI = tiku.ai_enabled === true || String(tiku.ai_enabled) === 'true';
  if (!hasOcs && !hasAI) return { text: '未配置', cls: 'bg-warning/10 text-warning-ink' };
  const suffix = hasAI ? (hasOcs ? 'AI+OCS' : 'AI 题库') : '';
  const mode = normalizeTikuSubmitMode(tiku.submit);
  if (mode === 'auto') {
    return { text: suffix ? `${suffix} · 自动提交` : '自动提交', cls: 'bg-brand-soft text-brand' };
  }
  if (mode === 'review') {
    return { text: suffix ? `${suffix} · 人工核验` : '人工核验', cls: 'bg-warning/10 text-warning-ink' };
  }
  return { text: suffix ? `${suffix} · 仅保存` : '仅保存答案', cls: 'bg-soft text-body' };
}

// Desktop-only: window close action + current version + manual update check.
export const CloseActionSetting = () => {
  const [value, setValue] = useState('');
  const [appVersion, setAppVersion] = useState(pkg.version || '');
  const [installMode, setInstallMode] = useState('nsis');
  const [error, setError] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMessage, setUpdateMessage] = useState('');
  const [updateError, setUpdateError] = useState('');
  const updateContext = useDesktopUpdate();

  useEffect(() => {
    let active = true;
    desktopBridge.readPreferences()
      .then((preferences) => {
        if (!active || !preferences) return;
        setValue(preferences.closeAction);
        if (preferences.appVersion) setAppVersion(preferences.appVersion);
        if (preferences.installMode) setInstallMode(preferences.installMode);
      })
      .catch(() => { if (active) setError('无法读取关闭方式'); });
    return () => { active = false; };
  }, []);

  const change = async (next) => {
    const previous = value;
    setValue(next);
    setError('');
    try {
      setValue((await desktopBridge.writePreferences(next)).closeAction);
    } catch {
      setValue(previous);
      setError('无法保存关闭方式，请重试');
    }
  };

  const handleManualCheckUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateMessage('');
    setUpdateError('');
    try {
      if (updateContext?.checkForUpdates) {
        const result = await updateContext.checkForUpdates({ manual: true });
        if (result?.status === 'available' && result.info) {
          setUpdateMessage(`发现新版本 v${result.info.version}，请在顶部更新条中处理`);
        } else if (result?.status === 'up-to-date') {
          setUpdateMessage(updateLabels.upToDate);
        } else if (result?.status === 'busy') {
          setUpdateMessage('更新下载正在进行中');
        } else if (result?.status === 'error') {
          setUpdateError(result.error || updateLabels.error);
        }
      } else {
        const info = await desktopBridge.checkUpdate({ force: true });
        if (info) {
          setUpdateMessage(`发现新版本 v${info.version}`);
        } else {
          setUpdateMessage(updateLabels.upToDate);
        }
      }
    } catch (err) {
      const msg = typeof err === 'string' ? err : err?.message || updateLabels.error;
      setUpdateError(msg);
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <section className="rounded-xl bg-soft/50 p-4 space-y-4">
      <SectionHeader icon={AppWindow} title="桌面与更新" description="窗口关闭方式、当前版本与手动检查更新" />
      <div className="space-y-1.5">
        <Label htmlFor="close-action">关闭窗口时</Label>
        <Select id="close-action" value={value} disabled={!value} onChange={(e) => void change(e.target.value)}>
          {!value && <option value="">读取中…</option>}
          <option value="ask">每次询问</option>
          <option value="minimize">最小化</option>
          <option value="tray">最小化到托盘</option>
          <option value="exit">直接退出</option>
        </Select>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      </div>

      <div className="border-t border-line pt-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs text-body">
            当前版本：<span className="font-mono font-medium text-ink">v{appVersion}</span>
            {installMode === 'portable' && (
              <span className="ml-1.5 rounded-full bg-soft px-2 py-0.5 text-[11px] text-faint">便携版</span>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checkingUpdate}
            onClick={() => void handleManualCheckUpdate()}
          >
            {checkingUpdate
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
            {checkingUpdate ? updateLabels.checking : updateLabels.checkManual}
          </Button>
        </div>
        {updateMessage && <p role="status" className="text-xs text-body">{updateMessage}</p>}
        {updateError && <p role="alert" className="text-xs text-danger">{updateLabels.error}：{updateError}</p>}
      </div>
    </section>
  );
};

// 音视频播放增强设置：仅自动学习使用，默认关闭。
export const StudyPlaybackSettings = ({ settings, onChange }) => {
  const forceVideoTime = settings.force_video_time === true;
  return (
    <div className="rounded-xl border border-line bg-soft/50 p-3.5 space-y-2">
      <label
        htmlFor="force-video-time"
        className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink"
      >
        <input
          id="force-video-time"
          type="checkbox"
          className="h-4 w-4 accent-brand"
          checked={forceVideoTime}
          onChange={(e) => onChange({ ...settings, force_video_time: e.target.checked })}
        />
        <Clock className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
        强制刷满音视频观看时长
      </label>
      <p className="text-xs leading-relaxed text-faint">
        默认关闭。开启后会将非任务点音视频及已通过但需累计观看时长的音视频一并纳入，从 0 秒起完整模拟播放。
      </p>
      {forceVideoTime && (
        <p
          role="note"
          className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning-ink"
        >
          耗时提示：开启后将重播章节内全部音视频并禁用快速跳过，整体耗时将明显增加；请仅在课程考核总观看时长时启用。
        </p>
      )}
    </div>
  );
};

// 答题设置：仅自动学习使用，标题携带“未配置 / 仅保存答案 / 人工核验 / 自动提交”状态。
export const TikuSettings = ({ settings, onChange, onFieldValidity, onOpenAI }) => {
  const [pendingAutoSubmit, setPendingAutoSubmit] = useState(null);
  const handleTikuChange = (field, value) => onChange(updateTikuSettings(settings, field, value));
  const summary = tikuStatusSummary(settings.tiku_config);
  const aiEnabled = settings.tiku_config?.ai_enabled === true || String(settings.tiku_config?.ai_enabled) === 'true';
  const hasQuestionBank = aiEnabled || (typeof settings.tiku_config?.config === 'string' && settings.tiku_config.config.trim() !== '');
  const includeHomework = settings.include_homework === true;
  const submitMode = normalizeTikuSubmitMode(settings.tiku_config?.submit);
  const handleSubmitModeChange = (next) => {
    if ((next === 'true' || next === 'auto') && submitMode !== 'auto') {
      setPendingAutoSubmit(next);
      return;
    }
    handleTikuChange('submit', next);
  };
  const autoRetryEnabled = settings.tiku_config?.auto_retry_on_fail === true
    || String(settings.tiku_config?.auto_retry_on_fail).toLowerCase() === 'true';
  const rawMaxRetry = Number(settings.tiku_config?.max_retry_attempts ?? 1);
  const maxRetryAttempts = Number.isFinite(rawMaxRetry) ? Math.max(1, Math.min(2, Math.trunc(rawMaxRetry))) : 1;

  return (
    <>
    <SettingsDisclosure title="答题设置" icon={Database} summary={summary}>
      <div className="space-y-4">
        <div className="rounded-xl border border-brand/20 bg-brand-soft/40 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="tiku-ai-enabled" className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
              <input
                id="tiku-ai-enabled"
                type="checkbox"
                className="h-4 w-4 accent-brand"
                checked={aiEnabled}
                onChange={(e) => handleTikuChange('ai_enabled', e.target.checked)}
              />
              <Sparkles className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              启用内置 AI 题库协同
            </label>
            {onOpenAI && (
              <button
                type="button"
                onClick={() => onOpenAI('settings')}
                className="text-xs font-medium text-brand hover:underline"
              >
                配置模型与题库 →
              </button>
            )}
          </div>
          {aiEnabled && (
            <div className="space-y-1.5">
              <Label htmlFor="tiku-ai-priority">双题库查题顺序</Label>
              <Select
                id="tiku-ai-priority"
                value={settings.tiku_config?.ai_priority || 'local_ocs_ai'}
                onChange={(e) => handleTikuChange('ai_priority', e.target.value)}
              >
                <option value="local_ocs_ai">本地 SQLite → 外部 OCS → 内置 AI（推荐）</option>
                <option value="local_ai_ocs">本地 SQLite → 内置 AI → 外部 OCS</option>
                <option value="local_ai_only">仅本地 SQLite + 内置 AI</option>
                <option value="ocs_only">仅外部 OCS（新答案自动入本地库）</option>
              </Select>
              <p className="text-[11px] leading-snug text-faint">
                查到的新答案会自动沉淀到 AI 本地 SQLite 题库，支持视觉直答图片题、联网搜题与多模型复核。
              </p>
            </div>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tiku-config">题库配置</Label>
          <Textarea
            id="tiku-config"
            rows={10}
            spellCheck={false}
            placeholder={'[\n  {\n    "name": "示例题库",\n    "url": "https://example.com/search",\n    "method": "get",\n    "data": { "question": "${title}" },\n    "handler": "return (res)=> res.code === 1 ? [res.question, res.answer] : undefined"\n  }\n]'}
            value={settings.tiku_config?.config || ''}
            onChange={(e) => handleTikuChange('config', e.target.value)}
            className="font-mono text-xs"
          />
          <p className="text-xs leading-relaxed text-faint">
            留空则不自动答题；编辑时不会请求订阅链接，修改后会自动保存。格式与{' '}
            <ExternalLink
              href="https://docs.ocsjs.com/docs/work"
              openDesktop={desktopBridge.openOcsDocs}
              title="在浏览器中打开 OCS 题库配置"
              className="text-brand underline-offset-2 hover:underline"
            >
              OCS 题库配置
            </ExternalLink>
            {' '}相同，可以是 JSON 数组，也可以是订阅链接。占位符为 {'${title}'}、{'${options}'}、{'${type}'}。
          </p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="tiku-verify-ssl" className="flex items-center gap-2 text-[13px] font-medium text-body">
            <input
              id="tiku-verify-ssl"
              type="checkbox"
              className="h-4 w-4 accent-brand"
              checked={settings.tiku_config?.verify_ssl !== false}
              onChange={(e) => handleTikuChange('verify_ssl', e.target.checked)}
            />
            校验题库 HTTPS 证书
          </label>
          {settings.tiku_config?.verify_ssl === false && (
            <p role="alert" className="text-xs text-danger">
              已关闭证书校验：题库请求可能被中间人窃听或篡改，仅在确认题库地址可信时使用。
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tiku-submit">自动提交答题</Label>
          <Select id="tiku-submit" value={submitMode} onChange={(e) => handleSubmitModeChange(e.target.value)}>
            <option value="save">仅保存，不提交</option>
            <option value="review">人工核验后提交</option>
            <option value="auto">达到覆盖率后自动提交</option>
          </Select>
          {submitMode === 'review' && (
            <p className="text-xs leading-relaxed text-faint">
              答题完成后将暂停并弹出核验抽屉，支持逐题修改答案并选择回写本地 SQLite 纠错表，再决定确认提交、仅保存或跳过。
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="tiku-cover-rate">最低覆盖率</Label>
            <NumberInput
              id="tiku-cover-rate"
              onValidityChange={(valid) => onFieldValidity?.('tiku-cover-rate', valid)}
              min={0}
              max={1}
              step="0.1"
              value={settings.tiku_config?.cover_rate ?? 0.9}
              onValueChange={(value) => handleTikuChange('cover_rate', value)}
              hint="0.0–1.0，推荐 0.9"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="tiku-delay">查询延迟（秒）</Label>
            <NumberInput
              id="tiku-delay"
              onValidityChange={(valid) => onFieldValidity?.('tiku-delay', valid)}
              min={0}
              step="0.5"
              value={settings.tiku_config?.delay ?? 1.0}
              onValueChange={(value) => handleTikuChange('delay', value)}
              hint="题库查询间隔"
            />
          </div>
        </div>
        <div className="rounded-xl bg-soft/50 p-3.5 space-y-2">
          <label htmlFor="include-homework" className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink">
            <input
              id="include-homework"
              type="checkbox"
              className="h-4 w-4 accent-brand"
              checked={includeHomework}
              onChange={(e) => onChange({ ...settings, include_homework: e.target.checked })}
            />
            <ClipboardEdit className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
            同步处理独立作业
          </label>
          <p className="text-xs leading-relaxed text-faint">
            每门课章节完成后，自动扫描待做独立作业并调用已启用的题库或 AI 答题，是否提交受上方「自动提交答题」统一调控。
          </p>
          {includeHomework && !hasQuestionBank && (
            <p role="note" className="rounded-lg bg-warning/10 px-2.5 py-2 text-xs leading-relaxed text-warning-ink">
              当前未启用内置 AI 或外部 OCS 题库：运行时将跳过独立作业处理，请先在上方启用内置 AI 或填写题库配置。
            </p>
          )}
        </div>
        <section className="rounded-xl bg-soft/50 p-3.5 space-y-3" aria-label="批改反馈重做与分批设置">
          <div className="space-y-1">
            <h4 className="text-[13px] font-semibold text-ink">批改反馈重做与分批答题</h4>
            <p className="text-[11px] leading-snug text-faint">
              配置不及格测验的批改反馈自动重做策略，以及内置 AI 批量答题的每批题数。
            </p>
          </div>
          <div className="space-y-2">
            <label htmlFor="tiku-auto-retry" className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-body">
              <input
                id="tiku-auto-retry"
                type="checkbox"
                className="h-4 w-4 accent-brand"
                checked={autoRetryEnabled}
                onChange={(e) => handleTikuChange('auto_retry_on_fail', e.target.checked)}
              />
              测验未及格自动重做
            </label>
            <p className="text-[11px] leading-relaxed text-faint">
              默认关闭。开启后仅在提交测验判定不及格且平台允许重做时触发：锁定已答对题目、排除已错选项并对半对多选施加超集约束。
            </p>
            {autoRetryEnabled && (
              <div className="space-y-1.5 pt-1">
                <Label htmlFor="tiku-max-retry">最大重做次数</Label>
                <Select
                  id="tiku-max-retry"
                  value={String(maxRetryAttempts)}
                  onChange={(e) => handleTikuChange('max_retry_attempts', Number(e.target.value))}
                >
                  <option value="1">1 次（推荐）</option>
                  <option value="2">2 次（上限）</option>
                </Select>
              </div>
            )}
          </div>
          <div className="border-t border-line pt-3 space-y-1.5">
            <Label htmlFor="tiku-batch-size">AI 分批答题题数</Label>
            <NumberInput
              id="tiku-batch-size"
              onValidityChange={(valid) => onFieldValidity?.('tiku-batch-size', valid)}
              min={1}
              max={20}
              step="1"
              value={settings.tiku_config?.batch_size ?? 5}
              onValueChange={(value) => handleTikuChange('batch_size', value)}
              hint="1–20 题/批，默认 5；共享阅读材料同批只发送一次"
            />
          </div>
        </section>
      </div>
    </SettingsDisclosure>
    <ConfirmDialog
      open={pendingAutoSubmit !== null}
      title="确认开启自动提交答题"
      message={'开启后，当章节测验或独立作业的题库覆盖率达到设定阈值时将直接向学习通正式提交（交卷后通常不可撤回）。\n\n请确认题库与覆盖率配置可靠，避免误交低分测验或作业。'}
      confirmLabel="确认开启"
      cancelLabel="保持原设置"
      readSeconds={3}
      variant="danger"
      onConfirm={() => {
        const next = pendingAutoSubmit;
        setPendingAutoSubmit(null);
        if (next !== null) handleTikuChange('submit', next);
      }}
      onCancel={() => setPendingAutoSubmit(null)}
    />
    </>
  );
};

// 应用设置：AI 题库工作台入口、通知、完成后关机与窗口关闭行为，与本次执行的功能无关，任何任务类型下都可配置。
export const AppSettings = ({ settings, onChange, onOpenAI, aiDisabled = false }) => {
  const shutdownEnabled = settings.shutdown_on_complete === true;
  const [confirmingShutdown, setConfirmingShutdown] = useState(false);
  const handleNotificationChange = (field, value) => {
    onChange({
      ...settings,
      notification_config: {
        ...settings.notification_config,
        [field]: value,
      },
    });
  };
  const handleShutdownChange = (checked) => {
    if (checked && !shutdownEnabled) {
      setConfirmingShutdown(true);
      return;
    }
    onChange({
      ...settings,
      shutdown_on_complete: checked,
    });
  };

  return (
    <>
    <SettingsDisclosure
      title="应用设置"
      icon={Settings2}
      summary={shutdownEnabled ? { text: '完成后关机', cls: 'bg-warning/10 text-warning-ink' } : undefined}
    >
      <div className="space-y-5">
        {onOpenAI && (
          <section className="rounded-xl bg-soft/50 p-4">
            <SectionHeader icon={Sparkles} title="AI 题库与工作台" description="管理 AI 模型、本地题库、错题复习与学习工作台" />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => onOpenAI('dashboard')}
              disabled={aiDisabled}
            >
              <Sparkles className="h-3.5 w-3.5 text-brand" aria-hidden="true" />
              AI 题库与工作台
            </Button>
          </section>
        )}

        <div>
          <SectionHeader icon={Bell} title="任务通知" description="任务完成或失败时的提醒方式" />
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="notification-provider">通知服务</Label>
              <Select
                id="notification-provider"
                value={settings.notification_config?.provider || ''}
                onChange={(e) => handleNotificationChange('provider', e.target.value)}
              >
                <option value="">不使用通知</option>
                <option value="Windows">Windows 系统通知</option>
                <option value="ServerChan">Server酱</option>
                <option value="Qmsg">Qmsg酱</option>
                <option value="Bark">Bark</option>
                <option value="Telegram">Telegram</option>
              </Select>
            </div>

            {settings.notification_config?.provider &&
              settings.notification_config?.provider !== 'Windows' && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="notification-url">通知 URL</Label>
                    <Input
                      id="notification-url"
                      type="text"
                      placeholder="https://..."
                      value={settings.notification_config?.url || ''}
                      onChange={(e) => handleNotificationChange('url', e.target.value)}
                    />
                    <p className="break-all font-mono text-xs text-faint">
                      {settings.notification_config?.provider === 'ServerChan' && 'https://sctapi.ftqq.com/YOUR_KEY.send'}
                      {settings.notification_config?.provider === 'Qmsg' && 'https://qmsg.zendee.cn/send/YOUR_KEY'}
                      {settings.notification_config?.provider === 'Bark' && 'https://api.day.app/YOUR_KEY/'}
                      {settings.notification_config?.provider === 'Telegram' && 'https://api.telegram.org/botYOUR_TOKEN/sendMessage'}
                    </p>
                  </div>

                  {settings.notification_config?.provider === 'Telegram' && (
                    <div className="space-y-1.5">
                      <Label htmlFor="tg-chat-id">Chat ID</Label>
                      <Input
                        id="tg-chat-id"
                        type="text"
                        placeholder="123456789"
                        value={settings.notification_config?.tg_chat_id || ''}
                        onChange={(e) => handleNotificationChange('tg_chat_id', e.target.value)}
                      />
                    </div>
                  )}
                </>
              )}
          </div>
        </div>

        <section className="rounded-xl bg-soft/50 p-4">
          <SectionHeader icon={Power} title="完成后关机" description="刷取任务结束后自动关闭计算机" />
          <div className="space-y-1.5">
            <label htmlFor="shutdown-on-complete" className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-body">
              <input
                id="shutdown-on-complete"
                type="checkbox"
                className="h-4 w-4 accent-brand"
                checked={shutdownEnabled}
                onChange={(e) => handleShutdownChange(e.target.checked)}
              />
              刷取任务完成后自动关机
            </label>
            <p className="text-xs leading-relaxed text-faint">
              {shutdownEnabled
                ? '刷取任务完成或部分完成后将倒计时 60 秒自动关机，期间可在进度页取消；手动停止、任务出错或读取资源列表不会关机。'
                : '适用于自动学习、学习次数、视频时长、阅读时长与资源下载任务；手动停止不会触发关机。'}
            </p>
          </div>
        </section>

        {isTauriDesktop() && <CloseActionSetting />}
      </div>
    </SettingsDisclosure>
    <ConfirmDialog
      open={confirmingShutdown}
      title="确认开启完成后自动关机"
      message={'开启后，刷取任务完成或部分完成时系统将启动 60 秒关机倒计时并关闭计算机，请提前保存其他软件中未保存的工作。\n\n倒计时期间可在进度页取消关机；手动停止或任务异常不会触发关机。'}
      confirmLabel="确认开启"
      cancelLabel="取消"
      readSeconds={3}
      variant="warning"
      onConfirm={() => {
        setConfirmingShutdown(false);
        onChange({
          ...settings,
          shutdown_on_complete: true,
        });
      }}
      onCancel={() => setConfirmingShutdown(false)}
    />
    </>
  );
};
