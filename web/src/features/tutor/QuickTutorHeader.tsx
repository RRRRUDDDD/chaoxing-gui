import {
  ChevronDown,
  Maximize2,
  MessageSquarePlus,
  PanelRight,
  PanelRightClose,
  X,
} from 'lucide-react';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SourceChip,
} from '../../components/ui';
import { TutorContextPopover, type TutorContextPopoverProps } from './TutorContextPopover';
import type {
  AgentChatSession,
  AvailableModelOption,
  CopilotSourceChip,
  TutorSubject,
} from './types';

export type QuickTutorContextProps = Omit<
  TutorContextPopoverProps,
  'iconOnly' | 'chaoxingConnected'
>;

export interface QuickTutorHeaderProps {
  activeSession?: AgentChatSession | null;
  sessions?: AgentChatSession[];
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onOpenFullPage: () => void;
  isLarge?: boolean;
  isDocked?: boolean;
  onToggleDocked: () => void;
  onClose: () => void;
  sourceChips?: CopilotSourceChip[];
  onRemoveSourceChip: (id: string) => void;
  chaoxingConnected?: boolean;
  activeSubject?: TutorSubject | null;
  onClearSubject: () => void;
  activeModel?: AvailableModelOption | null;
  onClearModel: () => void;
  contextProps: QuickTutorContextProps;
}

/**
 * Compact 52px single-row header + NotebookLM dynamic Source Chips bar for QuickTutorPanel.
 */
export function QuickTutorHeader({
  activeSession,
  sessions = [],
  onSelectSession,
  onNewSession,
  onOpenFullPage,
  isLarge = false,
  isDocked = false,
  onToggleDocked,
  onClose,
  sourceChips = [],
  onRemoveSourceChip,
  chaoxingConnected = false,
  activeSubject = null,
  onClearSubject,
  activeModel = null,
  onClearModel,
  contextProps,
}: QuickTutorHeaderProps) {
  const hasChipBar = sourceChips.length > 0
    || (chaoxingConnected && contextProps.enableTools)
    || Boolean(activeSubject)
    || Boolean(activeModel);

  return (
    <>
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-outline-variant/50 px-3.5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="md-state-layer flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 text-left text-[13.5px] font-semibold text-on-surface"
            >
              <span className="truncate">{activeSession?.title || 'AI 助手'}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-on-surface-variant" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuItem onSelect={onNewSession}>
              <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
              <span>新建对话</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpenFullPage}>
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
              <span>在完整对话页打开</span>
            </DropdownMenuItem>
            {sessions.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>最近会话</DropdownMenuLabel>
                {sessions.slice(0, 8).map((s) => (
                  <DropdownMenuItem key={s.id} onSelect={() => onSelectSession(s.id)}>
                    <span className="min-w-0 flex-1 truncate">{s.title}</span>
                    <span className="shrink-0 text-[11px] text-on-surface-variant tnum">
                      {s.messages?.length || 0}
                    </span>
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="flex shrink-0 items-center gap-0.5">
          <TutorContextPopover iconOnly chaoxingConnected={chaoxingConnected} {...contextProps} />

          {isLarge && (
            <Button
              type="button"
              variant="text"
              size="icon-sm"
              onClick={onToggleDocked}
              aria-label={isDocked ? '切换为悬浮抽屉' : '切换为分屏面板'}
              title={isDocked ? '切换为悬浮抽屉' : '切换为分屏面板'}
              className="text-on-surface-variant hover:text-on-surface"
            >
              {isDocked
                ? <PanelRightClose className="h-4 w-4" aria-hidden="true" />
                : <PanelRight className="h-4 w-4" aria-hidden="true" />}
            </Button>
          )}

          <Button
            type="button"
            variant="text"
            size="icon-sm"
            onClick={onClose}
            aria-label="关闭 AI 助手"
            title="关闭 AI 助手"
            className="text-on-surface-variant hover:text-on-surface"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {hasChipBar && (
        <div
          aria-label="已挂载来源上下文"
          className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-outline-variant/40 bg-app-card-tonal px-3.5 py-2"
        >
          {sourceChips.map((chip) => (
            <SourceChip
              key={chip.id}
              onRemove={() => onRemoveSourceChip(chip.id)}
              removeLabel={`移除来源 ${chip.label}`}
              className="shrink-0 bg-primary-container text-on-primary-container"
            >
              {chip.label}
            </SourceChip>
          ))}

          {chaoxingConnected && contextProps.enableTools && (
            <SourceChip icon={<span className="h-2 w-2 rounded-full bg-tertiary" />} className="shrink-0">
              学习通已连接
            </SourceChip>
          )}

          {activeSubject && (
            <SourceChip onRemove={onClearSubject} removeLabel="取消挂载知识图谱" className="shrink-0">
              图谱：{activeSubject.name}
            </SourceChip>
          )}

          {activeModel && (
            <SourceChip onRemove={onClearModel} removeLabel="恢复默认模型" className="shrink-0">
              {activeModel.label}
            </SourceChip>
          )}
        </div>
      )}
    </>
  );
}

export default QuickTutorHeader;
