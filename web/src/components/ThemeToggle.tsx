import { Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';
import { useTheme } from '../lib/themeContext';
import { cn } from '../lib/utils';

export type ThemePreferenceValue = 'light' | 'dark' | 'system';

export interface ThemeOption {
  value: ThemePreferenceValue;
  label: string;
  icon: LucideIcon;
}

export const THEME_OPTIONS: ThemeOption[] = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '暗色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
];

export interface ThemeToggleProps {
  compact?: boolean;
  className?: string;
}

export function ThemeToggle({ compact = true, className = '' }: ThemeToggleProps) {
  const { preference, resolvedTheme, setPreference } = useTheme();

  if (compact) {
    return (
      <div
        role="group"
        aria-label="外观主题"
        className={cn(
          'inline-flex items-center rounded-lg border border-outline-variant bg-surface-container-high p-0.5',
          className,
        )}
      >
        {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = preference === value;
          return (
            <button
              key={value}
              type="button"
              aria-label={`切换到${label}主题`}
              aria-pressed={active}
              title={value === 'system' ? `${label}（当前：${resolvedTheme === 'dark' ? '暗色' : '浅色'}）` : `${label}主题`}
              onClick={() => setPreference(value)}
              className={cn(
                'inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                active
                  ? 'bg-surface-container-lowest text-primary shadow-md-1'
                  : 'text-on-surface-variant hover:text-on-surface',
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      <div
        role="group"
        aria-label="外观主题模式"
        className="grid grid-cols-3 gap-2"
      >
        {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
          const active = preference === value;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              onClick={() => setPreference(value)}
              className={cn(
                'flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                active
                  ? 'border-primary bg-primary-container text-on-primary-container'
                  : 'border-outline-variant bg-surface-container-lowest text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface',
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      <p className="text-xs text-on-surface-variant">
        当前显示：{resolvedTheme === 'dark' ? '暗色' : '浅色'}
        {preference === 'system' ? '（跟随系统偏好）' : ''}
      </p>
    </div>
  );
}

export default ThemeToggle;
