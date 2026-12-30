import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConfirmDialog from './ConfirmDialog';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ConfirmDialog', () => {
  it('renders nothing when closed', () => {
    render(
      <ConfirmDialog
        open={false}
        title="危险操作"
        message="确认继续？"
        readSeconds={3}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('allows immediate confirmation when readSeconds is 0', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        open
        title="普通确认"
        message="请确认操作"
        confirmLabel="继续"
        cancelLabel="返回"
        readSeconds={0}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const confirmBtn = screen.getByRole<HTMLButtonElement>('button', { name: '继续' });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('locks confirm button during readSeconds countdown and unlocks when countdown reaches zero', () => {
    vi.useFakeTimers();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    render(
      <ConfirmDialog
        open
        title="高风险操作"
        message="请仔细阅读风险说明"
        confirmLabel="确认开启"
        cancelLabel="取消"
        readSeconds={3}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    const cancelBtn = screen.getByRole<HTMLButtonElement>('button', { name: '取消' });
    expect(cancelBtn.disabled).toBe(false);

    const lockedBtn = screen.getByRole<HTMLButtonElement>('button', { name: '确认开启（3s）' });
    expect(lockedBtn.disabled).toBe(true);
    fireEvent.click(lockedBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认开启（2s）' }).disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认开启（1s）' }).disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    const unlockedBtn = screen.getByRole<HTMLButtonElement>('button', { name: '确认开启' });
    expect(unlockedBtn.disabled).toBe(false);

    fireEvent.click(unlockedBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('lets cancel button, Escape key, and backdrop click cancel immediately during countdown', () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <ConfirmDialog
        open
        title="高风险操作"
        message="风险提示"
        readSeconds={3}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    // Cancel button works immediately
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Escape key works immediately
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);

    // Backdrop mouseDown works immediately
    const backdrop = screen.getByRole('dialog').parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(onCancel).toHaveBeenCalledTimes(3);

    // Closing cleans up the active countdown interval
    const clearsBeforeClose = clearSpy.mock.calls.length;
    rerender(
      <ConfirmDialog
        open={false}
        title="高风险操作"
        message="风险提示"
        readSeconds={3}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBeforeClose);
  });

  it('cleans up active countdown timer on unmount', () => {
    vi.useFakeTimers();
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const { unmount } = render(
      <ConfirmDialog
        open
        title="清理测试"
        message="卸载测试"
        readSeconds={3}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(setSpy).toHaveBeenCalledTimes(1);
    const intervalId = setSpy.mock.results[0].value;
    unmount();
    expect(clearSpy).toHaveBeenCalledWith(intervalId);
  });
});
