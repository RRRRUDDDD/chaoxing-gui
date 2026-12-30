import { useId, useMemo, type ReactNode } from 'react';
import {
  Download,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
} from 'lucide-react';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui';
import { cn } from '../../lib/utils';
import { groupSessionsByRecency } from './tutorHelpers';
import type { AgentChatSession, MatchedSessionItem } from './types';

function renderHighlighted(text: string | undefined, query: string): ReactNode {
  const src = String(text || '');
  const q = String(query || '').trim();
  if (!q) return src;
  const idx = src.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return src;
  return (
    <>
      {src.slice(0, idx)}
      <mark className="rounded-[3px] bg-primary-container px-0.5 text-on-primary-container">
        {src.slice(idx, idx + q.length)}
      </mark>
      {src.slice(idx + q.length)}
    </>
  );
}

export interface SessionSidebarProps {
  sessions?: AgentChatSession[];
  activeId?: string | null;
  query?: string;
  onQueryChange: (value: string) => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onRenameSession: (session: AgentChatSession) => void;
  onExportSession: (session: AgentChatSession) => void;
  onDeleteSession: (session: AgentChatSession) => void;
}

/**
 * Full-text searchable, recency-grouped session sidebar with explicit `...` menu
 * (Rename / Export Markdown / Delete — zero hover-only controls).
 */
export function SessionSidebar({
  sessions = [],
  activeId = null,
  query = '',
  onQueryChange,
  onSelectSession,
  onNewSession,
  onRenameSession,
  onExportSession,
  onDeleteSession,
}: SessionSidebarProps) {
  const searchInputId = useId();

  const groupedSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched: MatchedSessionItem[] = [];
    for (const s of sessions) {
      if (!q) {
        matched.push({ session: s, hitCount: 0, snippet: '' });
        continue;
      }
      const titleHit = String(s.title || '').toLowerCase().includes(q);
      let msgHits = 0;
      let snippet = '';
      for (const m of s.messages || []) {
        const text = String(m.content || '');
        const idx = text.toLowerCase().indexOf(q);
        if (idx >= 0) {
          msgHits += 1;
          if (!snippet) {
            const start = Math.max(0, idx - 12);
            snippet = `${start > 0 ? '…' : ''}${text.slice(start, idx + q.length + 28)}${idx + q.length + 28 < text.length ? '…' : ''}`;
          }
        }
      }
      if (titleHit || msgHits > 0) {
        matched.push({ session: s, hitCount: msgHits + (titleHit ? 1 : 0), snippet });
      }
    }
    return groupSessionsByRecency(matched);
  }, [sessions, query]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <Button type="button" variant="tonal" size="sm" className="h-10 w-full justify-center" onClick={onNewSession}>
        <MessageSquarePlus className="h-4 w-4" aria-hidden="true" />
        <span>新建对话</span>
      </Button>

      <div className="relative">
        <label htmlFor={searchInputId} className="sr-only">搜索历史对话</label>
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
        <input
          id={searchInputId}
          type="search"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="全文搜索历史对话..."
          className="h-9 w-full rounded-full bg-surface-container-high pl-9 pr-3 text-base text-on-surface placeholder:text-on-surface-variant/75 focus:outline-none focus:ring-2 focus:ring-primary/35 sm:text-xs"
        />
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain pr-0.5">
        {groupedSessions.length === 0 ? (
          <p className="py-10 text-center text-xs text-on-surface-variant">
            {sessions.length === 0 ? '暂无历史对话，发条消息即可开始' : '无匹配的历史对话'}
          </p>
        ) : (
          groupedSessions.map((group) => (
            <div key={group.id} className="space-y-1">
              <p className="px-2.5 text-[11px] font-medium text-on-surface-variant">{group.label}</p>
              {group.items.map(({ session: s, hitCount, snippet }) => {
                const selected = activeId === s.id;
                return (
                  <div
                    key={s.id}
                    className={cn(
                      'flex items-center gap-1 rounded-[14px] px-2.5 py-2 transition-colors',
                      selected
                        ? 'bg-secondary-container text-on-secondary-container'
                        : 'text-on-surface hover:bg-surface-container-high/70',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSession(s.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <p className="truncate text-[13px] font-medium">
                          {renderHighlighted(s.title, query)}
                        </p>
                        {hitCount > 0 && (
                          <span className="shrink-0 rounded-full bg-primary-container px-1.5 py-0.5 text-[10px] font-semibold text-on-primary-container tnum">
                            {hitCount}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-on-surface-variant tnum">
                        {snippet ? renderHighlighted(snippet, query) : `${s.messages?.length || 0} 条消息`}
                      </p>
                    </button>

                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`会话「${s.title}」更多操作`}
                          className="md-state-layer inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
                        >
                          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => onRenameSession(s)}>
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>重命名</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem disabled={!(s.messages && s.messages.length > 0)} onSelect={() => onExportSession(s)}>
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>导出 Markdown</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem destructive onSelect={() => onDeleteSession(s)}>
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>删除对话</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

export default SessionSidebar;
