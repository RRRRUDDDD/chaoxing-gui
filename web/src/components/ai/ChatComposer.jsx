import { useEffect, useId, useRef, useState } from 'react';
import Button from '../ui/Button';
import { SlashCommandMenu } from './aiShared';
import { MAX_ATTACHED_IMAGES } from './imageUtils';
import { ImagePlus, Send, Square, X } from 'lucide-react';

function supportsFieldSizing() {
  return (
    typeof CSS !== 'undefined'
    && typeof CSS.supports === 'function'
    && CSS.supports('field-sizing', 'content')
  );
}

/**
 * 现代 AI 对话输入框：
 * - 单行态下图标、文本基线、发送按钮严格对齐（统一 36px 基准）
 * - 优先使用原生 CSS `field-sizing: content` 实现多行平滑增高，旧内核自动回退到 scrollHeight 计算
 * - 支持截图内嵌预览、Ctrl+V 粘贴、拖拽上传图片、斜杠指令一键呼出与键盘上下选择、IME 安全回车提交
 */
export default function ChatComposer({
  draft,
  onDraftChange,
  onSubmit,
  onStop,
  sending = false,
  enableTools = true,
  attachedImages = [],
  onAttachFiles,
  onRemoveImage,
  onPaste,
  slashMatches = [],
  onSelectSlashCommand,
  textareaRef: externalTextareaRef,
  compact = false,
  placeholder,
}) {
  const inputId = useId();
  const internalTextareaRef = useRef(null);
  const textareaRef = externalTextareaRef || internalTextareaRef;
  const fileInputRef = useRef(null);
  const [isDragging, setIsDragging] = useState(false);
  const [activeSlashIdx, setActiveSlashIdx] = useState(0);

  const canAttachMore = attachedImages.length < MAX_ATTACHED_IMAGES;
  const canSend = Boolean(draft.trim() || attachedImages.length > 0);
  const showSlashMenu = !sending && Array.isArray(slashMatches) && slashMatches.length > 0;
  const safeSlashIdx = showSlashMenu ? Math.min(activeSlashIdx, slashMatches.length - 1) : 0;

  const resolvedPlaceholder = placeholder || (
    compact
      ? (enableTools
        ? '发问、粘贴截图（Ctrl+V），或键入 / 呼出快捷指令...'
        : '继续追问或粘贴题目截图（Ctrl+V）...')
      : (enableTools
        ? '输入题目、粘贴截图（Ctrl+V），或键入 / 呼出快捷指令...'
        : '输入题目、粘贴截图（Ctrl+V）或复习需求...')
  );

  // Fallback auto-resize only when browser lacks CSS `field-sizing: content`
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || supportsFieldSizing()) return;
    const maxHeight = compact ? 128 : 160;
    const minHeight = 36;
    el.style.height = 'auto';
    el.style.height = `${Math.min(maxHeight, Math.max(minHeight, el.scrollHeight))}px`;
  }, [draft, compact, textareaRef]);

  const handleToggleSlashTrigger = () => {
    if (sending) return;
    if (draft.trim() === '/') {
      onDraftChange('');
    } else if (!draft.startsWith('/')) {
      onDraftChange('/');
      setActiveSlashIdx(0);
    }
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e) => {
    if (showSlashMenu) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveSlashIdx((prev) => (prev + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveSlashIdx((prev) => (prev - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (draft.startsWith('/')) onDraftChange('');
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      // IME safety: native isComposing + Safari/WebKit keyCode 229 fallback
      if (e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229) {
        return;
      }
      e.preventDefault();
      if (showSlashMenu) {
        const picked = slashMatches[safeSlashIdx];
        if (picked && (slashMatches.length === 1 || draft.trim().toLowerCase() === picked.cmd)) {
          onSelectSlashCommand?.(picked, { autoSend: true });
          return;
        }
      }
      onSubmit?.();
    }
  };

  const handleDragOver = (e) => {
    if (sending || !canAttachMore) return;
    const hasFiles = Array.from(e.dataTransfer?.types || []).includes('Files');
    if (hasFiles) {
      e.preventDefault();
      if (!isDragging) setIsDragging(true);
    }
  };

  const handleDragLeave = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    if (!isDragging) return;
    e.preventDefault();
    setIsDragging(false);
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => String(f.type || '').startsWith('image/'));
    if (files.length > 0) {
      void onAttachFiles?.(files);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.();
      }}
      className={compact
        ? 'border-t border-line/80 bg-surface px-3 pb-2.5 pt-2'
        : 'border-t border-line/80 bg-surface px-4 pb-3 pt-2.5'}
    >
      {showSlashMenu && (
        <SlashCommandMenu
          items={slashMatches}
          activeIndex={safeSlashIdx}
          onHoverIndex={setActiveSlashIdx}
          onSelect={(item) => onSelectSlashCommand?.(item, { autoSend: true })}
        />
      )}

      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`relative overflow-hidden rounded-2xl border transition-[border-color,background-color,box-shadow] duration-150 ${
          isDragging
            ? 'border-dashed border-brand bg-brand-soft/35 ring-4 ring-brand/10'
            : 'border-line bg-canvas/55 shadow-xs hover:border-faint/40 focus-within:border-brand/60 focus-within:bg-surface focus-within:shadow-card focus-within:ring-4 focus-within:ring-brand/10'
        }`}
      >
        {/* 附件图片内嵌预览条 */}
        {attachedImages.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line/65 bg-surface/75 px-3 py-2">
            {attachedImages.map((img) => (
              <div
                key={img.id}
                className={`group relative overflow-hidden rounded-xl border border-line bg-canvas shadow-xs ${
                  compact ? 'h-12 w-12' : 'h-14 w-14'
                }`}
              >
                <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                <button
                  type="button"
                  onClick={() => onRemoveImage?.(img.id)}
                  aria-label={`移除图片 ${img.name}`}
                  className="absolute right-1 top-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-scrim/80 text-white shadow-xs transition hover:bg-danger"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
            <span className="ml-0.5 rounded-full bg-soft px-2 py-0.5 text-[10px] font-medium text-faint tnum">
              {compact
                ? `${attachedImages.length}/${MAX_ATTACHED_IMAGES} 张`
                : `已附带 ${attachedImages.length}/${MAX_ATTACHED_IMAGES} 张截图`}
            </span>
          </div>
        )}

        {/* 主输入行：左工具按钮 + 自适应文本域 + 右发送按钮（36px 严格对齐） */}
        <div className={`flex items-end gap-1.5 ${compact ? 'px-1.5 py-1.5' : 'px-2 py-2'}`}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void onAttachFiles?.(e.target.files);
                e.target.value = '';
              }
            }}
          />

          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={sending || !canAttachMore}
              onClick={() => fileInputRef.current?.click()}
              title={`上传题目截图（最多 ${MAX_ATTACHED_IMAGES} 张，支持 Ctrl+V 粘贴或拖拽）`}
              aria-label="上传题目截图"
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition active:scale-95 disabled:pointer-events-none disabled:opacity-40 ${
                attachedImages.length > 0
                  ? 'bg-brand-soft/75 text-brand hover:bg-brand-soft'
                  : 'text-faint hover:bg-soft hover:text-ink'
              }`}
            >
              <ImagePlus className="h-[18px] w-[18px]" />
            </button>

            <button
              type="button"
              disabled={sending}
              onClick={handleToggleSlashTrigger}
              title="呼出快捷指令 (/)"
              aria-label="插入斜杠快捷指令"
              aria-pressed={showSlashMenu}
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition active:scale-95 disabled:pointer-events-none disabled:opacity-40 ${
                showSlashMenu
                  ? 'bg-brand-soft text-brand'
                  : 'text-faint hover:bg-soft hover:text-ink'
              }`}
            >
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-md border border-current/25 font-mono text-xs font-semibold leading-none">
                /
              </span>
            </button>
          </div>

          <label htmlFor={inputId} className="sr-only">
            输入给 AI 助教的问题或指令
          </label>
          <textarea
            id={inputId}
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              onDraftChange(e.target.value);
              setActiveSlashIdx(0);
            }}
            onKeyDown={handleKeyDown}
            onPaste={onPaste}
            placeholder={resolvedPlaceholder}
            disabled={sending}
            className={`chat-composer-textarea min-h-[36px] flex-1 min-w-0 resize-none bg-transparent px-1.5 text-ink placeholder:text-faint/65 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 ${
              compact
                ? 'max-h-32 py-[8px] text-[13px] leading-[20px]'
                : 'max-h-40 py-[7px] text-sm leading-[22px]'
            }`}
          />

          {sending ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={onStop}
              title="停止生成"
              aria-label={compact ? '停止生成' : undefined}
              className={`h-9 shrink-0 rounded-xl ${compact ? 'w-9 px-0' : 'px-3.5 text-[13px]'}`}
            >
              <Square className="h-3 w-3 fill-current" />
              {!compact && <span>停止</span>}
            </Button>
          ) : (
            <Button
              type="submit"
              size="sm"
              disabled={!canSend}
              title={canSend ? '发送消息 (Enter)' : '输入内容或粘贴截图后发送'}
              aria-label={compact ? '发送' : undefined}
              className={`h-9 shrink-0 rounded-xl transition-all duration-150 active:scale-[0.98] disabled:bg-soft disabled:text-faint/60 disabled:opacity-100 disabled:shadow-none ${
                compact ? 'w-9 px-0' : 'px-3.5 text-[13px]'
              }`}
            >
              <Send className="h-3.5 w-3.5" />
              {!compact && <span>发送</span>}
            </Button>
          )}
        </div>

        {isDragging && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-brand-soft/80 text-xs font-medium text-brand backdrop-blur-[1px]">
            松开鼠标即可附带题目截图（最多 {MAX_ATTACHED_IMAGES} 张）
          </div>
        )}
      </div>

      {/* 底部快捷键提示条 */}
      <div className={`mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-[11px] text-faint/85`}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1">
            <kbd className="kbd-chip">Enter</kbd>
            <span>发送</span>
          </span>
          {!compact && (
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-chip">Shift+Enter</kbd>
              <span>换行</span>
            </span>
          )}
          <span className="inline-flex items-center gap-1">
            <kbd className="kbd-chip">/</kbd>
            <span>快捷指令</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="kbd-chip">Ctrl+V</kbd>
            <span>{compact ? '粘贴截图' : '粘贴题目截图'}</span>
          </span>
          {compact && (
            <span className="inline-flex items-center gap-1">
              <kbd className="kbd-chip">Esc</kbd>
              <span>关闭</span>
            </span>
          )}
        </div>
        {draft.length > 0 && (
          <span className="text-[10px] text-faint/80 tnum">{draft.length} 字</span>
        )}
      </div>
    </form>
  );
}
