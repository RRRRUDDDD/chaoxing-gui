import type React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  LogOut,
  Menu,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Sun,
  User,
  type LucideIcon,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/DropdownMenu';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useTheme } from '../lib/themeContext';
import { useSessionStore } from '../stores/useSessionStore';
import { useUiStore } from '../stores/useUiStore';
import { FloatingTaskPill } from './FloatingTaskPill';
import { getRouteMeta, isCompanionChatRoute } from './navConfig';
import { cn } from '../lib/utils';

export type WindowSizeClass = 'compact' | 'medium' | 'expanded' | 'large';

export interface TopUtilityBarProps {
  sizeClass?: WindowSizeClass;
  effectiveCollapsed?: boolean;
  pageTitle?: React.ReactNode;
  headerExtra?: React.ReactNode;
  onOpenMobileDrawer?: () => void;
  onLogout?: () => void | Promise<void>;
  className?: string;
}

interface ThemeMenuItem {
  value: 'light' | 'dark' | 'system';
  label: string;
  icon: LucideIcon;
}

const THEME_ITEMS: ThemeMenuItem[] = [
  { value: 'light', label: '浅色主题', icon: Sun },
  { value: 'dark', label: '暗色主题', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
];

/**
 * Clean single-row MD3 Top Utility Bar:
 * - Left: drawer/rail toggle + current page title
 * - Right: desktop FloatingTaskPill, Ctrl/Cmd+K search trigger, AI Copilot toggle (Ctrl/Cmd+J), theme switcher, account menu
 */
export function TopUtilityBar({
  sizeClass = 'large',
  effectiveCollapsed = false,
  pageTitle,
  headerExtra = null,
  onOpenMobileDrawer,
  onLogout,
  className = '',
}: TopUtilityBarProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const { preference, resolvedTheme, setPreference } = useTheme();
  const userInfo = useSessionStore((s) => s.userInfo);
  const logout = useSessionStore((s) => s.logout);
  const isLoggingOut = useSessionStore((s) => s.isLoggingOut);

  const copilotOpen = useUiStore((s) => s.copilotOpen);
  const toggleCopilot = useUiStore((s) => s.toggleCopilot);
  const setCommandPaletteOpen = useUiStore((s) => s.setCommandPaletteOpen);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);

  const isCompact = sizeClass === 'compact';
  const isLarge = sizeClass === 'large';
  const isCoarsePointer = useMediaQuery('(pointer: coarse)', false);
  const routeMeta = getRouteMeta(location.pathname);
  const resolvedTitle = pageTitle || (isCompact ? routeMeta.shortTitle : routeMeta.title);
  const inFullChatRoute = isCompanionChatRoute(location.pathname);

  const displayName = userInfo?.display_name || userInfo?.username || '学习通账号';
  const avatarChar = String(displayName).trim().slice(0, 1).toUpperCase() || 'U';
  const ThemeIcon = resolvedTheme === 'dark' ? Moon : Sun;

  const handleLogout = async () => {
    if (typeof onLogout === 'function') {
      await onLogout();
      return;
    }
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch {
      // Error is tracked in sessionStore.sessionError
    }
  };

  const handleNavToggle = () => {
    if (isLarge) {
      toggleSidebar();
    } else if (typeof onOpenMobileDrawer === 'function') {
      onOpenMobileDrawer();
    } else {
      toggleSidebar();
    }
  };

  return (
    <header
      data-testid="top-utility-bar"
      className={cn(
        'z-20 flex shrink-0 items-center justify-between gap-2 bg-surface-container text-on-surface pl-safe pr-safe',
        isCompact
          ? 'min-h-[56px] px-3 pb-1 pt-[calc(env(safe-area-inset-top,0px)+4px)]'
          : 'min-h-[56px] px-4 pt-safe [@media(max-height:680px)]:min-h-[52px]',
        className,
      )}
    >
      {/* Left: navigation toggle + current page title */}
      <div className="flex min-w-0 items-center gap-2">
        {!isCompact && (
          <button
            type="button"
            onClick={handleNavToggle}
            aria-label={isLarge ? (effectiveCollapsed ? '展开侧边栏' : '折叠侧边栏') : '展开导航抽屉'}
            title={isLarge ? (effectiveCollapsed ? '展开侧边栏 (Ctrl+B)' : '折叠侧边栏 (Ctrl+B)') : '展开导航抽屉'}
            className="md-state-layer inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
          >
            {isLarge ? (
              effectiveCollapsed
                ? <PanelLeftOpen className="h-5 w-5" aria-hidden="true" />
                : <PanelLeftClose className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Menu className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        )}

        <h1 className="truncate text-[18px] font-semibold leading-[1.35] tracking-[-0.01em] text-on-surface sm:text-[19px]">
          {resolvedTitle}
        </h1>

        {headerExtra && <div className="hidden items-center gap-2 md:flex">{headerExtra}</div>}
      </div>

      {/* Right: task pill, Cmd+K command search, AI assistant, theme, account */}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        {!isCompact && <FloatingTaskPill placement="topbar" isCompact={false} />}

        {/* Command Palette Trigger */}
        {isCompact ? (
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            aria-label="打开命令搜索"
            className="md-state-layer inline-flex h-10 w-10 items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:text-on-surface"
          >
            <Search className="h-4.5 w-4.5" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            aria-label="打开命令面板"
            className="md-state-layer inline-flex h-9 items-center gap-2 rounded-full bg-surface-container-high px-3.5 text-[13px] text-on-surface-variant hover:text-on-surface"
          >
            <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden md:inline">搜索命令或跳转…</span>
            <kbd className="kbd-chip hidden [@media(pointer:fine)]:sm:inline-flex">Ctrl+K</kbd>
          </button>
        )}

        {/* AI Copilot Toggle (Ctrl/Cmd+J) */}
        <button
          type="button"
          onClick={() => {
            if (inFullChatRoute) {
              const input = document.querySelector<HTMLElement>('[data-testid="agent-chat-input"], main textarea');
              input?.focus?.();
              return;
            }
            toggleCopilot();
          }}
          aria-pressed={inFullChatRoute || copilotOpen}
          aria-label={inFullChatRoute ? '当前已在完整对话视图' : '切换 AI 助手'}
          title={inFullChatRoute ? '当前已在完整对话视图' : 'AI 助手 (Ctrl+J)'}
          data-copilot-suppressed={inFullChatRoute ? 'true' : 'false'}
          className={cn(
            'md-state-layer inline-flex items-center justify-center gap-1.5 rounded-full text-[13px] font-medium transition-colors duration-150 ease-md-emphasized',
            isCompact ? 'h-10 w-10' : 'h-9 px-3',
            (inFullChatRoute || copilotOpen)
              ? 'bg-secondary-container text-on-secondary-container'
              : 'bg-surface-container-high/80 text-on-surface-variant hover:text-on-surface',
          )}
        >
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden="true" />
          {!isCompact && (
            <span className="hidden lg:inline">
              {inFullChatRoute ? '完整对话中' : 'AI 助手'}
            </span>
          )}
        </button>

        {/* Theme Menu */}
        <DropdownMenu modal={isCoarsePointer}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="切换外观主题"
              title="切换外观主题"
              className="md-state-layer md-touch-target inline-flex h-9 w-9 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
            >
              <ThemeIcon className="h-4.5 w-4.5" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            <DropdownMenuLabel>外观主题</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup
              value={preference}
              onValueChange={(value) => setPreference(value as 'light' | 'dark' | 'system')}
            >
              {THEME_ITEMS.map(({ value, label, icon: ItemIcon }) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  <ItemIcon className="mr-2 h-3.5 w-3.5 text-on-surface-variant" aria-hidden="true" />
                  <span>{label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        {/* Account Menu */}
        <DropdownMenu modal={isCoarsePointer}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={isLoggingOut}
              aria-label="账号菜单"
              className="md-state-layer md-touch-target inline-flex h-9 items-center gap-2 rounded-full bg-surface-container-high pl-1.5 pr-2.5 text-[13px] font-medium text-on-surface disabled:pointer-events-none disabled:opacity-50"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary-container text-xs font-semibold text-on-primary-container">
                {avatarChar}
              </span>
              <span className="hidden max-w-[96px] truncate sm:inline">{displayName}</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuLabel className="space-y-0.5">
              <div className="flex items-center gap-1.5 text-[13px] font-semibold text-on-surface">
                <User className="h-3.5 w-3.5 shrink-0 text-on-surface-variant" aria-hidden="true" />
                <span className="truncate">{displayName}</span>
              </div>
              {userInfo?.username && userInfo.username !== displayName && (
                <p className="truncate text-[11px] font-normal text-on-surface-variant tnum">
                  {userInfo.username}
                </p>
              )}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => navigate('/settings/preferences')}>
              <Settings className="h-4 w-4 text-on-surface-variant" aria-hidden="true" />
              <span>偏好与设置</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              destructive
              disabled={isLoggingOut}
              onSelect={() => { void handleLogout(); }}
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>{isLoggingOut ? '正在退出…' : '退出登录'}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

export default TopUtilityBar;
