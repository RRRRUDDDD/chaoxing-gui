import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from '../lib/themeContext';
import { cn } from '../lib/utils';

export const THEME_OPTIONS = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '暗色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
];

export function ThemeToggle({ compact = true, className = '' }) {
  const { preference, resolvedTheme, setPreference } = useTheme();

  if (compact) {
    return (
      <div
        role="group"
        aria-label="外观主题"
        className={cn(
          'inline-flex items-center rounded-lg border border-line/80 bg-soft/80 p-0.5',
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
                'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20',
                active
                  ? 'bg-surface text-brand shadow-xs'
                  : 'text-faint hover:text-ink',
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
                'focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20',
                active
                  ? 'border-brand bg-brand-soft text-brand'
                  : 'border-line bg-surface text-body hover:bg-soft hover:text-ink',
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>
      <p className="text-xs text-faint">
        当前显示：{resolvedTheme === 'dark' ? '暗色' : '浅色'}
        {preference === 'system' ? '（跟随系统偏好）' : ''}
      </p>
    </div>
  );
}

export default ThemeToggle;
