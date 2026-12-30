import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinearProgress, Progress } from './Progress';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Progress (MD3 LinearProgress)', () => {
  it('renders determinate progress with proper ARIA attributes and trailing stop indicator', () => {
    render(<Progress value={42} ariaLabel="学习总进度" />);

    const bar = screen.getByRole('progressbar', { name: '学习总进度' });
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(bar.getAttribute('data-state')).toBe('determinate');

    const indicator = bar.querySelector<HTMLElement>('[data-progress-indicator="true"]');
    expect(indicator?.style.width).toBe('42%');
    expect(bar.querySelector('[data-progress-stop="true"]')).toBeTruthy();
  });

  it('clamps out-of-range values and hides stop indicator at 100%', () => {
    const { rerender } = render(<Progress value={-15} ariaLabel="下界测试" />);
    let bar = screen.getByRole('progressbar', { name: '下界测试' });
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
    expect(bar.querySelector('[data-progress-indicator="true"]')).toBeNull();
    expect(bar.querySelector('[data-progress-stop="true"]')).toBeTruthy();

    rerender(<Progress value={135} ariaLabel="上界测试" />);
    bar = screen.getByRole('progressbar', { name: '上界测试' });
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(bar.getAttribute('data-state')).toBe('complete');
    expect(bar.querySelector<HTMLElement>('[data-progress-indicator="true"]')?.style.width).toBe('100%');
    expect(bar.querySelector('[data-progress-stop="true"]')).toBeNull();
  });

  it('supports multi-segment breakdown for success, warning, and error counts', () => {
    render(
      <LinearProgress
        max={20}
        ariaLabel="任务执行分布"
        segments={[
          { key: 'ok', value: 12, variant: 'success', label: '已完成 12' },
          { key: 'skip', value: 2, variant: 'warning', label: '已跳过 2' },
          { key: 'fail', value: 1, variant: 'error', label: '失败 1' },
        ]}
      />,
    );

    const bar = screen.getByRole('progressbar', { name: '任务执行分布' });
    expect(bar.getAttribute('aria-valuemax')).toBe('20');
    expect(bar.getAttribute('aria-valuenow')).toBe('15');
    expect(bar.querySelector<HTMLElement>('[data-progress-segment="success"]')?.style.width).toBe('60%');
    expect(bar.querySelector<HTMLElement>('[data-progress-segment="warning"]')?.style.width).toBe('10%');
    expect(bar.querySelector<HTMLElement>('[data-progress-segment="error"]')?.style.width).toBe('5%');
    expect(bar.querySelector('[data-progress-track="remaining"]')).toBeTruthy();
    expect(bar.querySelector('[data-progress-stop="true"]')).toBeTruthy();
  });

  it('renders indeterminate mode with pure CSS keyframes and zero JS timers', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    render(<Progress indeterminate ariaLabel="正在连接服务" />);

    const bar = screen.getByRole('progressbar', { name: '正在连接服务' });
    expect(bar.getAttribute('data-state')).toBe('indeterminate');
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    const fill = bar.querySelector<HTMLElement>('[data-progress-indeterminate-bar="true"]');
    expect(fill).toBeTruthy();
    expect(fill!.className).toContain('md-progress-indeterminate-bar');
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });
});
