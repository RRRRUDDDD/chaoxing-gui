import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logRole } from '../../lib/uiText';
import { useUiStore } from '../../stores';
import { ExecutionLogViewer } from './ExecutionLogViewer';
import type { LogEntry } from './logViewerUtils';

const sampleLogs: LogEntry[] = [
  { seq: 1, timestamp: 1700000001, level: 'info', message: 'Course loaded successfully' },
  { seq: 2, timestamp: 1700000002, level: 'warning', message: 'Chapter skipped due to lock' },
  { seq: 3, timestamp: 1700000003, level: 'error', message: 'Network failed token=secret-abc-123' },
];

const setClipboard = (value: { writeText: (text: string) => Promise<void> } | undefined) => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value,
  });
};

beforeEach(() => {
  useUiStore.getState().resetForLogout();
});

afterEach(() => {
  cleanup();
  setClipboard(undefined);
  vi.restoreAllMocks();
});

describe('ExecutionLogViewer', () => {
  it('renders logs via jsdom fallback, filters by level chips with counts, and highlights search keyword', () => {
    render(
      <ExecutionLogViewer
        logs={[...sampleLogs, { seq: 4, timestamp: 1700000004, level: 'info', message: '<img src=x onerror=alert(1)>' }]}
        truncated
      />,
    );

    expect(screen.getByText(/较早的日志已省略/)).toBeTruthy();
    const logRegion = screen.getByRole(logRole, { name: '执行日志' });
    expect(logRegion.querySelector('img')).toBeNull();
    expect(within(logRegion).getByText('Course loaded successfully')).toBeTruthy();

    // Level chip counts
    expect(screen.getByRole('button', { name: '全部 (4)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '警告与错误 (2)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '仅错误 (1)' })).toBeTruthy();

    // Filter to warnings + errors and search keyword
    fireEvent.click(screen.getByRole('button', { name: '警告与错误 (2)' }));
    fireEvent.change(screen.getByLabelText('搜索日志'), { target: { value: 'skipped' } });

    expect(within(logRegion).queryByText('Course loaded successfully')).toBeNull();
    const mark = logRegion.querySelector('mark');
    expect(mark).toBeTruthy();
    expect(mark?.textContent).toBe('skipped');
    expect(screen.getByText(/匹配 1 \/ 4 条/)).toBeTruthy();

    // Empty search match
    fireEvent.change(screen.getByLabelText('搜索日志'), { target: { value: 'nonexistent-keyword' } });
    expect(within(logRegion).getByText(/没有匹配的日志/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '复制日志' }).disabled).toBe(true);
  });

  it('copies redacted logs and degrades to readonly manual textarea when clipboard fails', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    const { rerender } = render(<ExecutionLogViewer logs={sampleLogs} />);
    fireEvent.click(screen.getByRole('button', { name: '仅错误 (1)' }));
    fireEvent.click(screen.getByRole('button', { name: '复制日志' }));

    await screen.findByText(/已复制当前结果/);
    expect(writeText).toHaveBeenCalledOnce();
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain('[error] Network failed token=[REDACTED]');
    expect(copied).not.toContain('secret-abc-123');

    // Clipboard unavailable fallback
    setClipboard(undefined);
    rerender(<ExecutionLogViewer logs={sampleLogs} />);
    fireEvent.click(screen.getByRole('button', { name: '复制日志' }));

    const fallback = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '手动复制日志' });
    expect(fallback.readOnly).toBe(true);
    expect(fallback.value).toContain('[REDACTED]');
    expect(fallback.value).not.toContain('secret-abc-123');

    fireEvent.click(screen.getByRole('button', { name: '关闭手动复制' }));
    expect(screen.queryByRole('textbox', { name: '手动复制日志' })).toBeNull();
  });

  it('opens global AI copilot with redacted error context source chip when clicking 问 AI 排查', () => {
    render(<ExecutionLogViewer logs={sampleLogs} />);

    const troubleshootBtn = screen.getByRole('button', { name: '问 AI 排查' });
    fireEvent.click(troubleshootBtn);

    const ui = useUiStore.getState();
    expect(ui.copilotOpen).toBe(true);
    expect(ui.copilotContext.sourceChips).toHaveLength(1);
    const chip = ui.copilotContext.sourceChips[0];
    expect(chip.id).toBe('log-error:3');
    expect(chip.type).toBe('log');
    expect(chip.label).toContain('报错日志');
    const payload = chip.payload as { message?: string };
    expect(payload.message).toContain('[REDACTED]');
    expect(payload.message).not.toContain('secret-abc-123');
    expect(ui.copilotContext.prefillPrompt).toContain('[REDACTED]');
    expect(ui.copilotContext.prefillPrompt).not.toContain('secret-abc-123');
  });

  it('pauses auto-follow when scrolled up >24px and restores via floating 回到最新 pill', () => {
    const { rerender } = render(<ExecutionLogViewer logs={sampleLogs} />);
    const logRegion = screen.getByRole(logRole, { name: '执行日志' });

    Object.defineProperties(logRegion, {
      scrollHeight: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 700 },
    });

    // Scroll up by > 24px
    logRegion.scrollTop = 500;
    fireEvent.scroll(logRegion);

    // Append one new log while paused
    rerender(
      <ExecutionLogViewer
        logs={[...sampleLogs, { seq: 4, timestamp: 1700000004, level: 'info', message: 'New line' }]}
      />,
    );

    const jumpBtn = screen.getByRole('button', { name: /回到最新 \(\+1 条\)/ });
    fireEvent.click(jumpBtn);
    expect(logRegion.scrollTop).toBe(1000);
    expect(screen.queryByRole('button', { name: /回到最新/ })).toBeNull();
  });

  it('tracks tail sequence number so auto-scroll and +N badge still work when capped at 500 lines', () => {
    const makeWindow = (startSeq: number, count: number): LogEntry[] => Array.from({ length: count }, (_, idx) => ({
      seq: startSeq + idx,
      timestamp: 1700000000 + startSeq + idx,
      level: 'info',
      message: `Log line #${startSeq + idx}`,
    }));

    const { rerender } = render(<ExecutionLogViewer logs={makeWindow(1, 500)} truncated />);
    const logRegion = screen.getByRole(logRole, { name: '执行日志' });

    let currentScrollHeight = 14000;
    Object.defineProperties(logRegion, {
      scrollHeight: { configurable: true, get: () => currentScrollHeight },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 13700 },
    });

    // While following at 500-line cap, shifting window (length stays 500, tail seq 500 -> 502) still auto-scrolls
    currentScrollHeight = 14056;
    rerender(<ExecutionLogViewer logs={makeWindow(3, 500)} truncated />);
    expect(logRegion.scrollTop).toBe(14056);

    // Pause by scrolling up > 24px
    logRegion.scrollTop = 10000;
    fireEvent.scroll(logRegion);

    // Shift 500-line window by 3 new entries (length still 500, tail seq 502 -> 505)
    rerender(<ExecutionLogViewer logs={makeWindow(6, 500)} truncated />);
    expect(screen.getByRole('button', { name: /回到最新 \(\+3 条\)/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /回到最新 \(\+3 条\)/ }));
    expect(logRegion.scrollTop).toBe(14056);
    expect(screen.queryByRole('button', { name: /回到最新/ })).toBeNull();
  });
});
