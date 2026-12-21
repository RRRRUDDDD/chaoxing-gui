import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

function CodeCopyButton({ text }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e) => {
    e?.stopPropagation?.();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(String(text));
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      } finally {
        document.body.removeChild(ta);
      }
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-terminal-muted transition-colors hover:bg-terminal-border hover:text-terminal-ink"
    >
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
      {copied ? '已复制' : '复制'}
    </button>
  );
}

function splitTrailingUrlPunctuation(rawUrl) {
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

function renderInline(text, { allowLinks = true } = {}) {
  const parts = [];
  const regex = allowLinks
    ? /(`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s<>]+|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g
    : /(`[^`]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match;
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
          className="rounded bg-soft px-1.5 py-0.5 font-mono text-[0.88em] text-brand-dark"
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
            className="text-brand underline decoration-brand/40 underline-offset-2 hover:text-brand-dark"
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
            className="break-all text-brand underline decoration-brand/40 underline-offset-2 hover:text-brand-dark"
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
        <strong key={key++} className="font-semibold text-ink">
          {renderInline(token.slice(2, -2), { allowLinks })}
        </strong>,
      );
    } else if (token.startsWith('~~')) {
      parts.push(
        <del key={key++} className="text-faint line-through">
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

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length >= 2 && cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c));
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/** Lightweight, zero-dependency Markdown renderer (XSS-safe JSX, no dangerouslySetInnerHTML). */
export function MarkdownContent({ content, className = '', compact = false }) {
  const raw = String(content || '');
  if (!raw.trim()) return null;

  // Split by fenced code blocks first
  const segments = raw.split(/(```[\s\S]*?```)/g);
  const rootSize = compact ? 'space-y-1.5 text-xs' : 'space-y-2 text-[13px]';

  return (
    <div className={`${rootSize} leading-relaxed text-body ${className}`.trim()}>
      {segments.map((seg, sIdx) => {
        if (seg.startsWith('```') && seg.endsWith('```')) {
          const inner = seg.slice(3, -3).replace(/\r\n/g, '\n');
          const firstNl = inner.indexOf('\n');
          const lang = firstNl >= 0 ? inner.slice(0, firstNl).trim() : '';
          const code = firstNl >= 0 ? inner.slice(firstNl + 1) : inner;
          return (
            <div key={sIdx} className="overflow-hidden rounded-xl border border-terminal-border bg-terminal text-terminal-ink">
              <div className="flex items-center justify-between border-b border-terminal-border px-3 py-1.5 text-[11px] text-terminal-muted">
                <span className="font-mono">{lang || 'code'}</span>
                <CodeCopyButton text={code} />
              </div>
              <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">{code}</pre>
            </div>
          );
        }

        const lines = seg.split(/\r?\n/);
        const blocks = [];
        let listItems = [];
        let listType = null;
        let quoteLines = [];

        const flushList = () => {
          if (!listItems.length) return;
          const Tag = listType === 'ol' ? 'ol' : 'ul';
          const isTaskList = listType === 'task';
          blocks.push(
            <Tag
              key={`list-${blocks.length}`}
              className={`space-y-1 ${isTaskList ? 'pl-1 list-none' : `pl-5 ${listType === 'ol' ? 'list-decimal' : 'list-disc'}`}`}
            >
              {listItems.map((item, i) => {
                const indentCls = item.indent > 0 ? 'ml-4' : '';
                if (item.checked !== null) {
                  return (
                    <li key={i} className={`flex items-start gap-2 ${indentCls}`}>
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[10px] ${
                          item.checked
                            ? 'border-brand bg-brand text-white'
                            : 'border-line bg-surface text-transparent'
                        }`}
                      >
                        ✓
                      </span>
                      <span className={item.checked ? 'text-faint line-through' : ''}>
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
              className="space-y-1 border-l-2 border-brand/40 bg-brand-soft/40 py-1 pl-3 pr-2 text-body"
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

          // Markdown table detection
          if (trimmed.includes('|') && lIdx + 1 < lines.length && isTableSeparatorLine(lines[lIdx + 1])) {
            flushList();
            flushQuote();
            const headers = splitTableRow(line);
            const rows = [];
            lIdx += 2;
            while (lIdx < lines.length && lines[lIdx].trim() && lines[lIdx].includes('|')) {
              rows.push(splitTableRow(lines[lIdx]));
              lIdx += 1;
            }
            lIdx -= 1;
            blocks.push(
              <div key={`tbl-${blocks.length}`} className="my-1.5 overflow-x-auto rounded-xl border border-line bg-surface">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-line bg-canvas/80 text-ink">
                      {headers.map((h, hIdx) => (
                        <th key={hIdx} className="px-3 py-2 font-semibold whitespace-nowrap">
                          {renderInline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60">
                    {rows.map((row, rIdx) => (
                      <tr key={rIdx} className="hover:bg-canvas/40">
                        {headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-3 py-1.5 text-body align-top">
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
            blocks.push(<hr key={`hr-${lIdx}`} className="my-2 border-line" />);
            continue;
          }

          const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
          if (hMatch) {
            flushList();
            flushQuote();
            const level = hMatch[1].length;
            const HeadingTag = `h${Math.min(6, Math.max(1, level))}`;
            const cls = compact
              ? level === 1
                ? 'text-[13px] font-semibold text-ink pt-1'
                : level === 2
                  ? 'text-xs font-semibold text-ink pt-1'
                  : 'text-xs font-medium text-ink'
              : level === 1
                ? 'text-base font-semibold text-ink pt-1'
                : level === 2
                  ? 'text-sm font-semibold text-ink pt-1'
                  : 'text-[13px] font-semibold text-ink';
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

        return <div key={sIdx} className="space-y-1.5">{blocks}</div>;
      })}
    </div>
  );
}

export default MarkdownContent;
