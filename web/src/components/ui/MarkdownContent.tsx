import type React from 'react';
import { memo } from 'react';
import { Check } from 'lucide-react';
import { CopyButton } from './CopyButton';
import { cn } from '../../lib/utils';

type TableAlignment = 'text-left' | 'text-center' | 'text-right';
type HeadingTagName = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
type ListType = 'ul' | 'ol' | 'task' | null;

interface ListItem {
  text: string;
  checked: boolean | null;
  indent: number;
}

const HEADING_TAGS: readonly HeadingTagName[] = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

function splitTrailingUrlPunctuation(rawUrl: string): [string, string] {
  let url = rawUrl;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"，。；：！？、】》」]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (url.match(/\(/g) || []).length;
      const closeCount = (url.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return [url, trailing];
}

function renderInline(
  text: string,
  { allowLinks = true }: { allowLinks?: boolean } = {},
): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = allowLinks
    ? /(`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>]+|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g
    : /(`[^`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      parts.push(
        <code
          key={key++}
          className="break-words [overflow-wrap:anywhere] rounded-[4px] bg-surface-container-high px-1.5 py-0.5 font-mono text-[0.88em] text-on-primary-container"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (allowLinks && token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (linkMatch) {
        parts.push(
          <a
            key={key++}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="break-words [overflow-wrap:anywhere] text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {renderInline(linkMatch[1], { allowLinks: false })}
          </a>,
        );
      } else {
        parts.push(token);
      }
    } else if (allowLinks && /^https?:\/\//.test(token)) {
      const [url, trailing] = splitTrailingUrlPunctuation(token);
      if (url.length > 'https://'.length) {
        parts.push(
          <a
            key={key++}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {url}
          </a>,
        );
        if (trailing) parts.push(trailing);
      } else {
        parts.push(token);
      }
    } else if (token.startsWith('**')) {
      parts.push(
        <strong key={key++} className="font-semibold text-on-surface">
          {renderInline(token.slice(2, -2), { allowLinks })}
        </strong>,
      );
    } else if (token.startsWith('~~')) {
      parts.push(
        <del key={key++} className="text-on-surface-variant/75 line-through">
          {renderInline(token.slice(2, -2), { allowLinks })}
        </del>,
      );
    } else {
      parts.push(
        <em key={key++} className="italic">
          {renderInline(token.slice(1, -1), { allowLinks })}
        </em>,
      );
    }
    lastIdx = regex.lastIndex;
  }

  if (lastIdx < text.length) parts.push(text.slice(lastIdx));
  return parts;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length >= 2 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c));
}

function parseTableAlignments(line: string): TableAlignment[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => {
      const t = cell.trim();
      const left = t.startsWith(':');
      const right = t.endsWith(':');
      if (left && right) return 'text-center';
      if (right) return 'text-right';
      return 'text-left';
    });
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

export interface MarkdownContentProps {
  content?: string | number | null;
  className?: string;
  compact?: boolean;
}

/**
 * Lightweight, zero-dependency, XSS-safe Markdown renderer (pure JSX, no dangerouslySetInnerHTML).
 * Supports GFM tables (with alignment), task lists, blockquotes, and fenced code blocks with CopyButton.
 */
export const MarkdownContent = memo(function MarkdownContent({
  content,
  className = '',
  compact = false,
}: MarkdownContentProps) {
  const raw = String(content || '');
  if (!raw.trim()) return null;

  const segments = raw.split(/(```[\s\S]*?```)/g);
  const rootSize = compact ? 'space-y-1.5 text-xs' : 'space-y-2 text-[14.5px]';

  return (
    <div className={cn('min-w-0 max-w-full break-words [overflow-wrap:anywhere] select-text selectable-content leading-relaxed text-on-surface-variant', rootSize, className)}>
      {segments.map((seg, sIdx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3).replace(/\r\n/g, '\n');
          const firstNl = inner.indexOf('\n');
          const lang = firstNl >= 0 ? inner.slice(0, firstNl).trim() : '';
          const code = firstNl >= 0 ? inner.slice(firstNl + 1) : inner;
          return (
            <div
              key={sIdx}
              className="overflow-hidden rounded-[12px] bg-log-bg text-log-fg"
            >
              <div className="flex items-center justify-between bg-log-header px-3 py-1.5 text-xs text-log-muted">
                <span className="font-mono">{lang || 'code'}</span>
                <CopyButton text={code} variant="terminal" size="xs" />
              </div>
              <pre className="select-text selectable-content overflow-x-auto p-3 font-mono text-xs leading-relaxed">
                <code>{code}</code>
              </pre>
            </div>
          );
        }

        const lines = seg.split(/\r?\n/);
        const blocks: React.ReactNode[] = [];
        let listItems: ListItem[] = [];
        let listType: ListType = null;
        let quoteLines: string[] = [];

        const flushList = () => {
          if (!listItems.length) return;
          const Tag = listType === 'ol' ? 'ol' : 'ul';
          const isTaskList = listType === 'task';
          blocks.push(
            <Tag
              key={`list-${blocks.length}`}
              className={cn(
                'space-y-1',
                isTaskList
                  ? 'list-none pl-1'
                  : cn('pl-5', listType === 'ol' ? 'list-decimal' : 'list-disc'),
              )}
            >
              {listItems.map((item, i) => {
                const indentCls = item.indent > 0 ? 'ml-4' : '';
                if (item.checked !== null) {
                  return (
                    <li key={i} className={cn('flex items-start gap-2', indentCls)}>
                      <span
                        aria-hidden="true"
                        className={cn(
                          'mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border',
                          item.checked
                            ? 'border-primary bg-primary text-on-primary'
                            : 'border-outline bg-transparent text-transparent',
                        )}
                      >
                        <Check className="h-3 w-3" />
                      </span>
                      <span className={item.checked ? 'text-on-surface-variant/70 line-through' : ''}>
                        {renderInline(item.text)}
                      </span>
                    </li>
                  );
                }
                return (
                  <li key={i} className={indentCls}>
                    {renderInline(item.text)}
                  </li>
                );
              })}
            </Tag>,
          );
          listItems = [];
          listType = null;
        };

        const flushQuote = () => {
          if (!quoteLines.length) return;
          blocks.push(
            <blockquote
              key={`q-${blocks.length}`}
              className="space-y-1 rounded-r-[8px] border-l-2 border-primary bg-primary-container/35 py-1.5 pl-3 pr-2.5 text-on-surface-variant"
            >
              {quoteLines.map((qLine, qIdx) => (
                <p key={qIdx}>{renderInline(qLine)}</p>
              ))}
            </blockquote>,
          );
          quoteLines = [];
        };

        for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
          const line = lines[lIdx];
          const trimmed = line.trim();
          if (!trimmed) {
            flushList();
            flushQuote();
            continue;
          }

          // GFM Table rendering with column alignment
          if (trimmed.includes('|') && lIdx + 1 < lines.length && isTableSeparatorLine(lines[lIdx + 1])) {
            flushList();
            flushQuote();
            const headers = splitTableRow(line);
            const alignments = parseTableAlignments(lines[lIdx + 1]);
            const rows: string[][] = [];
            lIdx += 2;
            while (lIdx < lines.length && lines[lIdx].trim() && lines[lIdx].includes('|')) {
              rows.push(splitTableRow(lines[lIdx]));
              lIdx += 1;
            }
            lIdx -= 1;
            blocks.push(
              <div
                key={`tbl-${blocks.length}`}
                className="my-2 overflow-x-auto rounded-[12px] border border-outline-variant bg-app-canvas"
              >
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-outline-variant bg-surface-container-high text-on-surface">
                      {headers.map((h, hIdx) => (
                        <th
                          key={hIdx}
                          className={cn(
                            'whitespace-nowrap px-3 py-2 font-semibold',
                            alignments[hIdx] || 'text-left',
                          )}
                        >
                          {renderInline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant/60">
                    {rows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-surface-container-low/80">
                        {headers.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            className={cn(
                              'px-3 py-2 align-top text-on-surface-variant',
                              alignments[cIdx] || 'text-left',
                            )}
                          >
                            {renderInline(row[cIdx] ?? '')}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>,
            );
            continue;
          }

          if (/^[-*_]{3,}$/.test(trimmed)) {
            flushList();
            flushQuote();
            blocks.push(<hr key={`hr-${lIdx}`} className="my-2 border-outline-variant" />);
            continue;
          }

          const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
          if (hMatch) {
            flushList();
            flushQuote();
            const level = hMatch[1].length;
            const HeadingTag = HEADING_TAGS[Math.min(5, Math.max(0, level - 1))];
            const cls = compact
              ? level === 1
                ? 'pt-1 text-[13px] font-semibold text-on-surface'
                : level === 2
                  ? 'pt-1 text-xs font-semibold text-on-surface'
                  : 'text-xs font-medium text-on-surface'
              : level === 1
                ? 'pt-1 text-[18px] font-semibold text-on-surface'
                : level === 2
                  ? 'pt-1 text-[15px] font-semibold text-on-surface'
                  : 'text-sm font-semibold text-on-surface';
            blocks.push(
              <HeadingTag key={`h-${lIdx}`} className={cls}>
                {renderInline(hMatch[2])}
              </HeadingTag>,
            );
            continue;
          }

          const leadingSpaces = line.length - line.trimStart().length;
          const indent = leadingSpaces >= 2 ? 1 : 0;

          const taskMatch = trimmed.match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
          if (taskMatch) {
            flushQuote();
            if (listType && listType !== 'task') flushList();
            listType = 'task';
            listItems.push({
              text: taskMatch[2],
              checked: taskMatch[1].toLowerCase() === 'x',
              indent,
            });
            continue;
          }

          const ulMatch = trimmed.match(/^[-*+•]\s+(.+)$/);
          if (ulMatch) {
            flushQuote();
            if (listType && listType !== 'ul') flushList();
            listType = 'ul';
            listItems.push({ text: ulMatch[1], checked: null, indent });
            continue;
          }

          const olMatch = trimmed.match(/^\d+[.)、]\s+(.+)$/);
          if (olMatch) {
            flushQuote();
            if (listType && listType !== 'ol') flushList();
            listType = 'ol';
            listItems.push({ text: olMatch[1], checked: null, indent });
            continue;
          }

          if (trimmed.startsWith('>')) {
            flushList();
            quoteLines.push(trimmed.replace(/^>\s?/, ''));
            continue;
          }

          flushList();
          flushQuote();
          blocks.push(<p key={`p-${lIdx}`}>{renderInline(line)}</p>);
        }
        flushList();
        flushQuote();

        return (
          <div key={sIdx} className="space-y-1.5">
            {blocks}
          </div>
        );
      })}
    </div>
  );
});

export default MarkdownContent;
