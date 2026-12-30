import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { ImagePlus, Send, Square, X } from 'lucide-react';
import { Button } from '../../components/ui';
import { cn } from '../../lib/utils';
import { MAX_ATTACHED_IMAGES } from './imageUtils';
import { SlashCommandMenu } from './SlashCommandMenu';
import { matchSlashCommands } from './tutorHelpers';
import type { AttachedImage, DraftCommand, SlashCommandItem } from './types';

function supportsFieldSizing(): boolean {
  return (
    typeof CSS !== 'undefined'
    && typeof CSS.supports === 'function'
    && CSS.supports('field-sizing', 'content')
  );
}

export interface ChatComposerProps {
  draft?: string;
  onDraftChange?: (value: string) => void;
  externalDraft?: DraftCommand | null;
  onSubmit?: (text: string) => void;
  onStop?: () => void;
  sending?: boolean;
  enableTools?: boolean;
  attachedImages?: AttachedImage[];
  onAttachFiles?: (files: FileList | File[]) => Promise<void> | void;
  onRemoveImage?: (id: string) => void;
  onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  slashMatches?: readonly SlashCommandItem[];
  onSelectSlashCommand?: (item: SlashCommandItem, options?: { autoSend?: boolean }) => void;
  textareaRef?: RefObject<HTMLTextAreaElement>;
  compact?: boolean;
  placeholder?: string;
}

/**
 * MD3 28px Tonal Chat Composer:
 * - Paste / drag-and-drop / file picker (up to 3 images, strictly `data:` URLs)
 * - IME-safe Enter submit (`isComposing` + keyCode 229)
 * - `/` Slash command menu (7 commands) with keyboard navigation
 * - Desktop shortcut hints automatically hidden on mobile (`hidden sm:flex`)
 */
export function ChatComposer({
  draft: controlledDraft,
  onDraftChange,
  externalDraft = null,
  onSubmit,
  onStop,
  sending = false,
  enableTools = true,
  attachedImages = [],
  onAttachFiles,
  onRemoveImage,
  onPaste,
  slashMatches: slashMatchesProp,
  onSelectSlashCommand,
  textareaRef: externalTextareaRef,
  compact = false,
  placeholder,
}: ChatComposerProps) {
  const inputId = useId();
  const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalTextareaRef || internalTextareaRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [localDraft, setLocalDraft] = useState(() => (
    externalDraft?.text ? String(externalDraft.text) : ''
  ));
  const [appliedExternalSeq, setAppliedExternalSeq] = useState(() => externalDraft?.seq ?? 0);
  const [isDragging, setIsDragging] = useState(false);
  const [activeSlashIdx, setActiveSlashIdx] = useState(0);

  const isControlled = controlledDraft !== undefined && typeof onDraftChange === 'function';
  if (!isControlled && externalDraft && externalDraft.seq !== appliedExternalSeq) {
    setAppliedExternalSeq(externalDraft.seq);
    setLocalDraft(String(externalDraft.text ?? ''));
    setActiveSlashIdx(0);
  }

  const draft = isControlled ? controlledDraft : localDraft;
  const setDraftValue = (nextValue: string) => {
    if (isControlled) onDraftChange(nextValue);
    else setLocalDraft(nextValue);
  };

  const slashMatches = useMemo(
    () => (Array.isArray(slashMatchesProp) ? slashMatchesProp : matchSlashCommands(draft)),
    [slashMatchesProp, draft],
  );

  const canAttachMore = attachedImages.length < MAX_ATTACHED_IMAGES;
  const canSend = Boolean(String(draft || '').trim() || attachedImages.length > 0);
  const showSlashMenu = !sending && Array.isArray(slashMatches) && slashMatches.length > 0;
  const safeSlashIdx = showSlashMenu ? Math.min(activeSlashIdx, slashMatches.length - 1) : 0;

  const submitCurrentDraft = () => {
    if (!canSend || sending) return;
    const text = draft;
    if (!isControlled) setLocalDraft('');
    onSubmit?.(text);
  };

  const resolvedPlaceholder = placeholder || (
    enableTools
      ? '输入问题、粘贴截图，或键入 / 选择快捷指令...'
      : '输入问题或粘贴题目截图...'
  );

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || supportsFieldSizing()) return;
    const maxHeight = compact ? 128 : 160;
    const minHeight = 40;
    el.style.height = 'auto';
    el.style.height = `${Math.min(maxHeight, Math.max(minHeight, el.scrollHeight))}px`;
  }, [draft, compact, textareaRef]);

  const handleToggleSlashTrigger = () => {
    if (sending) return;
    if (draft.trim() === '/') {
      setDraftValue('');
    } else if (!draft.startsWith('/')) {
      setDraftValue('/');
      setActiveSlashIdx(0);
    }
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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
        if (draft.startsWith('/')) setDraftValue('');
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229) {
        return;
      }
      const isTouchInput = typeof window !== 'undefined' && (
        Boolean((window as { ChaoxingAndroid?: unknown }).ChaoxingAndroid)
        || Boolean(window.matchMedia?.('(pointer: coarse)').matches)
      );
      if (isTouchInput) {
        return;
      }
      e.preventDefault();
      if (showSlashMenu) {
        const picked = slashMatches[safeSlashIdx];
        if (picked && (slashMatches.length === 1 || draft.trim().toLowerCase() === picked.cmd)) {
          if (!isControlled) setLocalDraft('');
          onSelectSlashCommand?.(picked, { autoSend: true });
          return;
        }
      }
      submitCurrentDraft();
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (sending || !canAttachMore) return;
    const hasFiles = Array.from(e.dataTransfer?.types || []).includes('Files');
    if (hasFiles) {
      e.preventDefault();
      if (!isDragging) setIsDragging(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    e.preventDefault();
    setIsDragging(false);
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => String(f.type || '').startsWith('image/'));
    if (files.length > 0) void onAttachFiles?.(files);
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submitCurrentDraft();
      }}
      className={cn(
        'shrink-0 bg-app-canvas',
        compact ? 'px-3 pb-3 pt-2 pb-safe' : 'px-3 pb-3 pt-2 sm:px-6 sm:pb-3.5',
      )}
    >
      <div className={cn('relative mx-auto w-full', !compact && 'max-w-[780px]')}>
        {showSlashMenu && (
          <SlashCommandMenu
            items={slashMatches}
            activeIndex={safeSlashIdx}
            onHoverIndex={setActiveSlashIdx}
            onSelect={(item) => {
              if (!isControlled) setLocalDraft('');
              onSelectSlashCommand?.(item, { autoSend: true });
            }}
          />
        )}

        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            'relative overflow-hidden rounded-[28px] transition-[background-color,box-shadow] duration-150 ease-md-emphasized',
            isDragging
              ? 'bg-primary-container/60 ring-2 ring-dashed ring-primary'
              : 'bg-surface-container-high focus-within:bg-app-canvas focus-within:ring-2 focus-within:ring-primary/35 focus-within:shadow-md-1',
          )}
        >
          {attachedImages.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-outline-variant/45 px-4 py-2.5">
              {attachedImages.map((img) => (
                <div
                  key={img.id}
                  className={cn('relative overflow-hidden rounded-[12px] bg-app-canvas', compact ? 'h-12 w-12' : 'h-14 w-14')}
                >
                  <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                  <button
                    type="button"
                    onClick={() => onRemoveImage?.(img.id)}
                    aria-label={`移除图片 ${img.name}`}
                    className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded-full bg-inverse-surface/85 text-inverse-on-surface hover:bg-error hover:text-on-error"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              ))}
              <span className="text-[11px] font-medium text-on-surface-variant tnum">
                {attachedImages.length}/{MAX_ATTACHED_IMAGES} 张图片
              </span>
            </div>
          )}

          <div className="flex items-end gap-1.5 px-2.5 py-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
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
                title={`上传图片（最多 ${MAX_ATTACHED_IMAGES} 张，支持粘贴或拖拽）`}
                aria-label="上传图片"
                className={cn(
                  'md-state-layer inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full disabled:opacity-38',
                  attachedImages.length > 0
                    ? 'bg-primary-container text-on-primary-container'
                    : 'text-on-surface-variant hover:text-on-surface',
                )}
              >
                <ImagePlus className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>

              <button
                type="button"
                disabled={sending}
                onClick={handleToggleSlashTrigger}
                title="快捷指令 (/)"
                aria-label="插入斜杠快捷指令"
                aria-pressed={showSlashMenu}
                className={cn(
                  'md-state-layer inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full disabled:opacity-38',
                  showSlashMenu
                    ? 'bg-secondary-container text-on-secondary-container'
                    : 'text-on-surface-variant hover:text-on-surface',
                )}
              >
                <span className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] border border-current/35 font-mono text-xs font-semibold leading-none">
                  /
                </span>
              </button>
            </div>

            <label htmlFor={inputId} className="sr-only">
              输入给 AI 助手的问题或指令
            </label>
            <textarea
              id={inputId}
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => {
                setDraftValue(e.target.value);
                setActiveSlashIdx(0);
              }}
              onKeyDown={handleKeyDown}
              onPaste={onPaste}
              placeholder={resolvedPlaceholder}
              disabled={sending}
              className="chat-composer-textarea min-h-[40px] max-h-40 flex-1 min-w-0 resize-none bg-transparent px-2 py-2 text-base leading-[22px] text-on-surface placeholder:text-on-surface-variant/70 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:fine)]:text-sm"
            />

            {sending ? (
              <Button
                type="button"
                variant="error"
                size={compact ? 'icon' : 'sm'}
                onClick={onStop}
                title="停止生成"
                aria-label="停止生成"
                className={cn('h-10 shrink-0', compact ? 'w-10' : 'w-10 px-0 sm:w-auto sm:px-4')}
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                {!compact && <span className="hidden sm:inline">停止</span>}
              </Button>
            ) : (
              <Button
                type="submit"
                variant="filled"
                size={compact ? 'icon' : 'sm'}
                disabled={!canSend}
                title={canSend ? '发送消息' : '输入内容或附加图片后发送'}
                aria-label="发送消息"
                className={cn('h-10 shrink-0', compact ? 'w-10' : 'w-10 px-0 sm:w-auto sm:px-4')}
              >
                <Send className="h-4 w-4" aria-hidden="true" />
                {!compact && <span className="hidden sm:inline">发送</span>}
              </Button>
            )}
          </div>

          {isDragging && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-primary-container/90 text-xs font-medium text-on-primary-container">
              松开即可附加图片（最多 {MAX_ATTACHED_IMAGES} 张）
            </div>
          )}
        </div>

        <div className="mt-2 hidden items-center justify-between gap-3 px-2 text-[11px] text-on-surface-variant sm:flex">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1"><kbd className="kbd-chip">Enter</kbd><span>发送</span></span>
            {!compact && <span className="inline-flex items-center gap-1"><kbd className="kbd-chip">Shift+Enter</kbd><span>换行</span></span>}
            <span className="inline-flex items-center gap-1"><kbd className="kbd-chip">/</kbd><span>快捷指令</span></span>
            <span className="inline-flex items-center gap-1"><kbd className="kbd-chip">Ctrl+V</kbd><span>粘贴截图</span></span>
          </div>
          {draft.length > 0 && <span className="tnum">{draft.length} 字</span>}
        </div>
      </div>
    </form>
  );
}

export default ChatComposer;
