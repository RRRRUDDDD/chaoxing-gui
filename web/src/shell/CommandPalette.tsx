import { useLocation, useNavigate } from 'react-router-dom';
import { Command } from 'cmdk';
import { toast } from 'sonner';
import {
  Activity,
  ClipboardCheck,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeft,
  Power,
  ScanFace,
  Search,
  ShieldAlert,
  Square,
  Sun,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../components/ui/Dialog';
import { useKeyboardShortcut } from '../hooks/useKeyboardShortcut';
import { useWindowSizeClass } from '../hooks/useMediaQuery';
import { useTheme } from '../lib/themeContext';
import { isAndroidShell } from '../lib/androidBridge';
import { useCapabilities } from '../lib/capabilities';
import { isTauriDesktop } from '../lib/desktopBridge';
import { useUiStore } from '../stores/useUiStore';
import { selectCaptchaPrompt, useTaskStore } from '../stores/useTaskStore';
import {
  ALL_NAV_ITEMS,
  COMPANION_SUB_ROUTES,
  SETTINGS_SUB_ROUTES,
  isCompanionChatRoute,
} from './navConfig';
import { cn } from '../lib/utils';

const ITEM_CLASS = cn(
  'flex cursor-pointer select-none items-center gap-3 rounded-[12px] px-3 py-2.5 text-[13.5px] text-on-surface outline-none',
  'data-[selected=true]:bg-secondary-container data-[selected=true]:text-on-secondary-container',
  'aria-selected:bg-secondary-container aria-selected:text-on-secondary-container',
);

/**
 * Global MD3 Command Palette (`z-[65]`) powered by `cmdk` + Radix Dialog.
 * Registers `Ctrl/Cmd+K` (toggle palette), `Ctrl/Cmd+J` (toggle AI Copilot),
 * and `Ctrl/Cmd+B` (toggle sidebar collapse).
 */
export function CommandPalette() {
  const location = useLocation();
  const navigate = useNavigate();
  const { setPreference } = useTheme();
  const inFullChatRoute = isCompanionChatRoute(location.pathname);

  const open = useUiStore((s) => s.commandPaletteOpen);
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const toggleCommandPalette = useUiStore((s) => s.toggleCommandPalette);
  const toggleCopilot = useUiStore((s) => s.toggleCopilot);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);

  const taskId = useTaskStore((s) => s.taskId);
  const isRunning = useTaskStore((s) => s.isRunning);
  const scheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const pendingCaptcha = useTaskStore(selectCaptchaPrompt);
  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const stopTask = useTaskStore((s) => s.stopTask);
  const cancelShutdown = useTaskStore((s) => s.cancelShutdown);
  const restoreFaceVerify = useTaskStore((s) => s.restoreFaceVerify);
  const restoreCaptcha = useTaskStore((s) => s.restoreCaptcha);
  const restoreQuizReview = useTaskStore((s) => s.restoreQuizReview);

  useKeyboardShortcut('mod+k', () => {
    toggleCommandPalette();
  }, { allowInInput: true });

  useKeyboardShortcut('mod+j', () => {
    if (inFullChatRoute) return;
    toggleCopilot();
  }, { allowInInput: true });

  useKeyboardShortcut('mod+b', () => {
    toggleSidebar();
  }, { allowInInput: false });

  const runAction = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  const androidShell = isAndroidShell();
  const { capabilities } = useCapabilities();
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';
  const showDesktopSettings = isTauriDesktop() && !androidShell;
  const visibleSettingsSubRoutes = showDesktopSettings
    ? SETTINGS_SUB_ROUTES
    : SETTINGS_SUB_ROUTES.filter((sub) => !sub.desktopOnly);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-testid="command-palette"
        hideCloseButton
        overlayClassName="z-[65]"
        className="z-[65] max-w-xl gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">全局命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          输入关键词快速跳转页面、切换主题或控制学习任务
        </DialogDescription>

        <Command
          label="全局命令搜索"
          className="flex max-h-[min(520px,80dvh)] flex-col bg-surface-container-high text-on-surface"
        >
          <div className="flex items-center gap-2.5 border-b border-outline-variant/60 px-4">
            <Search className="h-4.5 w-4.5 shrink-0 text-on-surface-variant" aria-hidden="true" />
            <Command.Input
              placeholder="搜索页面、设置或快捷操作…"
              className="h-12 w-full bg-transparent text-base text-on-surface placeholder:text-on-surface-variant focus:outline-none [@media(pointer:fine)]:text-sm"
            />
            <kbd className="kbd-chip hidden shrink-0 [@media(pointer:fine)]:inline-flex">ESC</kbd>
          </div>

          <Command.List className="flex-1 overflow-y-auto overscroll-contain p-2">
            <Command.Empty className="py-8 text-center text-sm text-on-surface-variant">
              未找到匹配的页面或命令
            </Command.Empty>

            {/* Active Task & Interrupt Controls */}
            {(isRunning || scheduledShutdown || pendingFaceVerify || pendingCaptcha || pendingQuizReview) && (
              <Command.Group
                heading="当前任务控制"
                className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-on-surface-variant"
              >
                {scheduledShutdown && capabilities.shutdown && (
                  <Command.Item
                    value="立即取消自动关机 cancel shutdown"
                    onSelect={() => runAction(() => { void cancelShutdown(); })}
                    className={ITEM_CLASS}
                  >
                    <Power className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />
                    <span className="flex-1 truncate font-medium">立即取消自动关机</span>
                  </Command.Item>
                )}
                {pendingCaptcha && (
                  <Command.Item
                    value="打开图片验证码验证 captcha verify"
                    onSelect={() => runAction(() => restoreCaptcha())}
                    className={ITEM_CLASS}
                  >
                    <ShieldAlert className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />
                    <span className="flex-1 truncate font-medium">打开图片验证码校验弹窗</span>
                  </Command.Item>
                )}
                {pendingFaceVerify && (
                  <Command.Item
                    value="打开人脸识别验证 face verify"
                    onSelect={() => runAction(() => restoreFaceVerify())}
                    className={ITEM_CLASS}
                  >
                    <ScanFace className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />
                    <span className="flex-1 truncate font-medium">打开人脸识别验证弹窗</span>
                  </Command.Item>
                )}
                {pendingQuizReview && (
                  <Command.Item
                    value="打开测验人工核验 quiz review"
                    onSelect={() => runAction(() => restoreQuizReview())}
                    className={ITEM_CLASS}
                  >
                    <ClipboardCheck className="h-4 w-4 shrink-0 text-[var(--md-sys-color-warning)]" aria-hidden="true" />
                    <span className="flex-1 truncate font-medium">打开测验人工核验抽屉</span>
                  </Command.Item>
                )}
                {isRunning && (
                  <>
                    <Command.Item
                      value="查看当前运行任务进度 monitor active task"
                      onSelect={() => runAction(() => navigate(taskId ? `/monitor/${encodeURIComponent(taskId)}` : '/monitor'))}
                      className={ITEM_CLASS}
                    >
                      <Activity className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                      <span className="flex-1 truncate">查看当前运行任务</span>
                    </Command.Item>
                    <Command.Item
                      value="停止当前运行任务 stop task"
                      onSelect={() => runAction(() => {
                        void Promise.resolve(stopTask()).catch((err: unknown) => {
                          const message = err instanceof Error ? err.message : undefined;
                          toast.error(message || '停止任务失败，请稍后重试');
                        });
                      })}
                      className={ITEM_CLASS}
                    >
                      <Square className="h-4 w-4 shrink-0 text-error" aria-hidden="true" />
                      <span className="flex-1 truncate">停止当前任务</span>
                    </Command.Item>
                  </>
                )}
              </Command.Group>
            )}

            {/* 4 Primary Routes */}
            <Command.Group
              heading="功能页面"
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-on-surface-variant"
            >
              {ALL_NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <Command.Item
                    key={item.id}
                    value={`${item.label} ${item.description} ${item.keywords.join(' ')}`}
                    onSelect={() => runAction(() => navigate(item.path))}
                    className={ITEM_CLASS}
                  >
                    <Icon className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    <span className="hidden text-xs opacity-70 sm:inline">{item.path}</span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {/* 5 Canonical Companion Workspace Sub-routes */}
            <Command.Group
              heading="伴学工具子页"
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-on-surface-variant"
            >
              {COMPANION_SUB_ROUTES.map((sub) => {
                const Icon = sub.icon;
                return (
                  <Command.Item
                    key={sub.id}
                    value={`伴学 ${sub.label} ${sub.shortLabel} ${sub.description} ${sub.keywords.join(' ')} ${sub.path} ${(sub.legacyPaths || []).join(' ')}`}
                    onSelect={() => runAction(() => navigate(sub.path))}
                    className={ITEM_CLASS}
                  >
                    <Icon className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">伴学 · {sub.label}</span>
                    <span className="hidden text-xs opacity-70 sm:inline">{sub.path}</span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {/* 4 Canonical Settings Sub-routes */}
            <Command.Group
              heading="设置子页"
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-on-surface-variant"
            >
              {visibleSettingsSubRoutes.map((sub) => {
                const Icon = sub.icon;
                return (
                  <Command.Item
                    key={sub.id}
                    value={`设置 ${sub.label} ${sub.description} ${sub.keywords.join(' ')} ${sub.path}`}
                    onSelect={() => runAction(() => navigate(sub.path))}
                    className={ITEM_CLASS}
                  >
                    <Icon className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">
                      设置 · {sub.label}
                      {sub.desktopOnly && !showDesktopSettings && (
                        <span className="ml-1.5 text-[11px] opacity-70">（仅桌面端）</span>
                      )}
                    </span>
                    <span className="hidden text-xs opacity-70 sm:inline">{sub.path}</span>
                  </Command.Item>
                );
              })}
            </Command.Group>

            {/* Quick Actions & Theme */}
            <Command.Group
              heading="快捷操作与外观"
              className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-on-surface-variant"
            >
              {!inFullChatRoute && (
                <Command.Item
                  value="切换 AI 助手 copilot assistant"
                  onSelect={() => runAction(() => toggleCopilot())}
                  className={ITEM_CLASS}
                >
                  <MessageSquare className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                  <span className="flex-1 truncate">切换 AI 助手面板</span>
                  <kbd className="kbd-chip hidden [@media(pointer:fine)]:inline-flex">Ctrl+J</kbd>
                </Command.Item>
              )}
              {!isCompact && (
                <Command.Item
                  value="折叠 展开 侧边栏 toggle sidebar drawer rail"
                  onSelect={() => runAction(() => toggleSidebar())}
                  className={ITEM_CLASS}
                >
                  <PanelLeft className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                  <span className="flex-1 truncate">折叠 / 展开侧边导航栏</span>
                  <kbd className="kbd-chip hidden [@media(pointer:fine)]:inline-flex">Ctrl+B</kbd>
                </Command.Item>
              )}
              <Command.Item
                value="切换 浅色 主题 light theme"
                onSelect={() => runAction(() => setPreference('light'))}
                className={ITEM_CLASS}
              >
                <Sun className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                <span className="flex-1 truncate">切换到浅色主题</span>
              </Command.Item>
              <Command.Item
                value="切换 暗色 深色 主题 dark theme"
                onSelect={() => runAction(() => setPreference('dark'))}
                className={ITEM_CLASS}
              >
                <Moon className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                <span className="flex-1 truncate">切换到暗色主题</span>
              </Command.Item>
              <Command.Item
                value="跟随系统 主题 system theme"
                onSelect={() => runAction(() => setPreference('system'))}
                className={ITEM_CLASS}
              >
                <Monitor className="h-4 w-4 shrink-0 opacity-80" aria-hidden="true" />
                <span className="flex-1 truncate">外观跟随系统设置</span>
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

export default CommandPalette;
