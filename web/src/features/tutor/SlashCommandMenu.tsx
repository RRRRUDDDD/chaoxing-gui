import { cn } from '../../lib/utils';
import type { SlashCommandItem } from './types';

export interface SlashCommandMenuProps {
  items?: readonly SlashCommandItem[];
  activeIndex?: number;
  onHoverIndex?: (index: number) => void;
  onSelect?: (item: SlashCommandItem) => void;
}

export function SlashCommandMenu({
  items = [],
  activeIndex = 0,
  onHoverIndex,
  onSelect,
}: SlashCommandMenuProps) {
  if (!Array.isArray(items) || items.length === 0) return null;

  return (
    <div
      role="listbox"
      aria-label="斜杠快捷指令"
      className="absolute inset-x-0 bottom-full z-20 mb-2 overflow-hidden rounded-[16px] border border-outline-variant/60 bg-surface-container-high p-1.5 shadow-md-3"
    >
      <div className="flex items-center justify-between px-3 py-1 text-[11px] font-medium text-on-surface-variant">
        <span>快捷指令 · 点击执行</span>
        <span className="hidden sm:inline">方向键选择 · Enter 执行 · Esc 取消</span>
      </div>
      <div className="max-h-[min(14rem,40dvh)] overflow-y-auto overscroll-contain">
        {items.map((item, idx) => {
          const isActive = idx === activeIndex;
          return (
            <button
              key={item.cmd}
              type="button"
              role="option"
              aria-selected={isActive}
              onMouseEnter={() => onHoverIndex?.(idx)}
              onClick={() => onSelect?.(item)}
              className={cn(
                'md-state-layer flex w-full items-center justify-between gap-3 rounded-[10px] px-3 py-2 text-left text-xs transition-colors',
                isActive
                  ? 'bg-secondary-container text-on-secondary-container'
                  : 'text-on-surface',
              )}
            >
              <div className="min-w-0">
                <span className="font-mono font-semibold text-primary">{item.cmd}</span>
                <span className="ml-2 font-medium">{item.label}</span>
                <p className="mt-0.5 truncate text-[11px] text-on-surface-variant">{item.description}</p>
              </div>
              <span className="shrink-0 text-[11px] font-medium text-on-surface-variant">执行</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default SlashCommandMenu;
