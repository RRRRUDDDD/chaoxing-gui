import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CaptchaModal, type CaptchaPrompt } from './CaptchaModal';

function mockDesktopViewport() {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: 1280,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const maxMatch = query.match(/max-width:\s*(\d+)px/);
      const matches = maxMatch ? 1280 <= Number(maxMatch[1]) : false;
      return {
        matches,
        media: String(query),
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

const SAMPLE_PROMPT: CaptchaPrompt = {
  captcha_id: 'cap-001',
  image_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S8AAAAASUVORK5CYII=',
  mime_type: 'image/png',
  reason: '验证码自动识别连续 3 次失败，请手动输入图片验证码',
  course_title: '数据结构与算法',
  chapter_title: '第 4 章 树与二叉树',
  attempt: 1,
  max_attempts: 3,
  created_at: Math.floor(Date.now() / 1000),
  expires_at: Math.floor(Date.now() / 1000) + 125,
  status: 'waiting',
};

describe('CaptchaModal', () => {
  beforeEach(() => {
    mockDesktopViewport();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders captcha image, course/chapter context, reason, attempt badge, and countdown', () => {
    render(
      <CaptchaModal
        open
        prompt={SAMPLE_PROMPT}
        onSubmit={vi.fn()}
        onRefresh={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('z-[56]');
    expect(screen.getByText('图片验证码校验')).toBeTruthy();
    expect(screen.getByText('数据结构与算法 · 第 4 章 树与二叉树')).toBeTruthy();
    expect(screen.getByText(SAMPLE_PROMPT.reason!)).toBeTruthy();
    expect(screen.getByText(/第 1\/3 次/)).toBeTruthy();
    expect(screen.getByText(/剩余 \d+ 分 \d+ 秒/)).toBeTruthy();

    const img = screen.getByAltText('图片验证码');
    expect(img.getAttribute('src')).toBe(SAMPLE_PROMPT.image_data_url);
    expect(img.parentElement!.className).toContain('bg-white');
  });

  it('validates non-empty code before submitting and submits trimmed code via button or Enter', () => {
    const onSubmit = vi.fn();

    render(
      <CaptchaModal
        open
        prompt={SAMPLE_PROMPT}
        onSubmit={onSubmit}
        onRefresh={vi.fn()}
        onSkip={vi.fn()}
      />,
    );

    // Clicking submit with empty input shows validation alert without calling onSubmit
    fireEvent.click(screen.getByRole('button', { name: '提交验证' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('请输入图片中的验证码');

    // Typing clears validation error; Enter submits trimmed code
    const input = screen.getByLabelText<HTMLInputElement>('验证码字符');
    fireEvent.change(input, { target: { value: '  aB34  ' } });
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('aB34');
  });

  it('invokes onRefresh (clearing typed code) and onSkip and displays server error', () => {
    const onRefresh = vi.fn();
    const onSkip = vi.fn();

    render(
      <CaptchaModal
        open
        prompt={SAMPLE_PROMPT}
        error="验证码已过期，请刷新"
        onSubmit={vi.fn()}
        onRefresh={onRefresh}
        onSkip={onSkip}
      />,
    );

    expect(screen.getByRole('alert').textContent).toContain('验证码已过期，请刷新');

    const input = screen.getByLabelText<HTMLInputElement>('验证码字符');
    fireEvent.change(input, { target: { value: '1234' } });
    expect(input.value).toBe('1234');

    fireEvent.click(screen.getByRole('button', { name: '换一张' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: '跳过转人工' }));
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it('disables actions while submitting or refreshing and supports Escape minimize', () => {
    const onMinimize = vi.fn();
    const { rerender } = render(
      <CaptchaModal
        open
        prompt={SAMPLE_PROMPT}
        submitting={false}
        onSubmit={vi.fn()}
        onRefresh={vi.fn()}
        onSkip={vi.fn()}
        onMinimize={onMinimize}
      />,
    );

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onMinimize).toHaveBeenCalled();

    onMinimize.mockClear();
    rerender(
      <CaptchaModal
        open
        prompt={SAMPLE_PROMPT}
        submitting
        onSubmit={vi.fn()}
        onRefresh={vi.fn()}
        onSkip={vi.fn()}
        onMinimize={onMinimize}
      />,
    );

    expect(screen.getByRole<HTMLButtonElement>('button', { name: '正在提交…' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '换一张' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '跳过转人工' }).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onMinimize).not.toHaveBeenCalled();
  });

  it('renders nothing when prompt is null', () => {
    const { container } = render(<CaptchaModal open prompt={null} />);
    expect(container.innerHTML).toBe('');
  });
});
