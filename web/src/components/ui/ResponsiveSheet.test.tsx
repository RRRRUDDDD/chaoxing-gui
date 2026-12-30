import type React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Drawer } from 'vaul';

type DrawerRootProps = React.ComponentProps<typeof Drawer.Root>;

const capturedDrawerProps = vi.hoisted(() => ({ last: null as DrawerRootProps | null }));

vi.mock('vaul', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vaul')>();
  return {
    ...actual,
    Drawer: {
      ...actual.Drawer,
      Root: (props: DrawerRootProps) => {
        capturedDrawerProps.last = props;
        return actual.Drawer.Root(props);
      },
    },
  };
});

import { ResponsiveSheet } from './ResponsiveSheet';

const originalMatchMedia = window.matchMedia;

function mockViewportWidth(width: number) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value(query: string) {
      const q = String(query);
      const minMatch = q.match(/min-width:\s*(\d+)px/);
      const maxMatch = q.match(/max-width:\s*(\d+)px/);
      const minOk = minMatch ? width >= Number(minMatch[1]) : true;
      const maxOk = maxMatch ? width <= Number(maxMatch[1]) : true;
      return {
        matches: Boolean((minMatch || maxMatch) && minOk && maxOk),
        media: q,
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent() {
          return false;
        },
      };
    },
  });
}

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

describe('ResponsiveSheet', () => {
  it('renders Vaul mobile bottom sheet with drag handle and accessible title when viewport < 768px', () => {
    mockViewportWidth(390);
    const onOpenChange = vi.fn();

    render(
      <ResponsiveSheet
        open
        onOpenChange={onOpenChange}
        title="课程参数设置"
        description="调整倍速与刷课模式"
        snapPoints={[0.65, 0.95]}
        footer={<button type="button">保存参数</button>}
      >
        <p>移动端抽屉正文</p>
      </ResponsiveSheet>,
    );

    const dialog = screen.getByRole('dialog', { name: '课程参数设置' });
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('data-sheet-mode')).toBe('mobile-sheet');
    expect(dialog.querySelector('[data-sheet-handle="true"]')).toBeTruthy();
    expect(screen.getByText('调整倍速与刷课模式')).toBeTruthy();
    expect(screen.getByText('移动端抽屉正文')).toBeTruthy();
    expect(screen.getByRole('button', { name: '保存参数' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(capturedDrawerProps.last?.snapPoints).toEqual([0.65, 0.95]);
    expect('activeSnapPoint' in (capturedDrawerProps.last || {})).toBe(false);
  });

  it('forwards both snapPoints and controlled activeSnapPoint when provided', () => {
    mockViewportWidth(390);
    const setActiveSnapPoint = vi.fn();

    render(
      <ResponsiveSheet
        open
        onOpenChange={vi.fn()}
        title="知识点详情"
        snapPoints={[0.55, 0.92]}
        activeSnapPoint={0.55}
        setActiveSnapPoint={setActiveSnapPoint}
      >
        <p>节点内容</p>
      </ResponsiveSheet>,
    );

    expect(capturedDrawerProps.last?.snapPoints).toEqual([0.55, 0.92]);
    expect(capturedDrawerProps.last?.activeSnapPoint).toBe(0.55);
    expect(capturedDrawerProps.last?.setActiveSnapPoint).toBe(setActiveSnapPoint);
  });

  it('renders centered MD3 Dialog when viewport >= 768px and desktopVariant is dialog', () => {
    mockViewportWidth(1200);
    const onOpenChange = vi.fn();

    render(
      <ResponsiveSheet
        open
        onOpenChange={onOpenChange}
        title="桌面弹窗标题"
        description="桌面弹窗说明"
        desktopVariant="dialog"
      >
        <p>桌面弹窗内容</p>
      </ResponsiveSheet>,
    );

    const dialog = screen.getByRole('dialog', { name: '桌面弹窗标题' });
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('data-sheet-mode')).toBe('desktop-dialog');
    expect(dialog.className).toContain('rounded-[28px]');
    expect(dialog.querySelector('[data-sheet-handle="true"]')).toBeNull();
    expect(screen.getByText('桌面弹窗内容')).toBeTruthy();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('renders right-docked MD3 Side Sheet when viewport >= 768px and desktopVariant is side', () => {
    mockViewportWidth(1280);
    const onOpenChange = vi.fn();

    render(
      <ResponsiveSheet
        open
        onOpenChange={onOpenChange}
        title="测验核验"
        desktopVariant="side"
        desktopSize="lg"
        footer={<button type="button">提交核验</button>}
      >
        <p>侧滑抽屉内容</p>
      </ResponsiveSheet>,
    );

    const dialog = screen.getByRole('dialog', { name: '测验核验' });
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('data-sheet-mode')).toBe('desktop-side');
    expect(dialog.className).toContain('rounded-[24px]');
    expect(screen.getByText('侧滑抽屉内容')).toBeTruthy();
    expect(screen.getByRole('button', { name: '提交核验' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('renders nothing when closed', () => {
    mockViewportWidth(1200);
    render(
      <ResponsiveSheet open={false} onOpenChange={vi.fn()} title="隐藏面板">
        <p>不应渲染</p>
      </ResponsiveSheet>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
