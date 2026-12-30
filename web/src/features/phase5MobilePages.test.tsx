import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoursesPage } from './courses/CoursesPage';
import { PracticeMobileBar } from './practice/PracticeMobileBar';
import { GraphCanvas, clientToSvg } from './study-graph/GraphCanvas';

describe('Phase 5: mobile feature pages regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows inline startError on mobile (<840px) CoursesPage without opening the config sheet', () => {
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    try {
      render(
        <MemoryRouter>
          <CoursesPage
            preview
            userInfo={{ username: 'alice', use_cookies: true }}
            startError="已有任务正在运行，请先停止"
          />
        </MemoryRouter>,
      );

      const errBanner = screen.getByTestId('mobile-start-error');
      expect(errBanner.textContent).toContain('已有任务正在运行，请先停止');
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerWidth });
    }
  });

  it('keeps in-place answer correction button after submit and explain/tutor before submit in PracticeMobileBar', () => {
    const onOpenCorrection = vi.fn();
    const onExplain = vi.fn();
    const onAskTutor = vi.fn();

    const { rerender } = render(
      <PracticeMobileBar
        submitted={null}
        submitting={false}
        explaining={false}
        canSubmit
        hasMultiple
        hasMoreInQueue
        onSkip={vi.fn()}
        onSubmit={vi.fn()}
        onNext={vi.fn()}
        onExplain={onExplain}
        onAskTutor={onAskTutor}
        onOpenCorrection={onOpenCorrection}
      />,
    );

    expect(screen.getByLabelText('AI 深度解析')).toBeTruthy();
    expect(screen.getByLabelText('问 AI 助手')).toBeTruthy();
    expect(screen.getByLabelText('原地修正答案')).toBeTruthy();

    rerender(
      <PracticeMobileBar
        submitted={{ isCorrect: false, correctAnswer: 'B' }}
        submitting={false}
        explaining={false}
        canSubmit
        hasMultiple
        hasMoreInQueue
        onSkip={vi.fn()}
        onSubmit={vi.fn()}
        onNext={vi.fn()}
        onExplain={onExplain}
        onAskTutor={onAskTutor}
        onOpenCorrection={onOpenCorrection}
      />,
    );

    const fixBtn = screen.getByLabelText('修正本题答案');
    fireEvent.click(fixBtn);
    expect(onOpenCorrection).toHaveBeenCalledTimes(1);
  });

  it('GraphCanvas delays setPointerCapture on tap so clicking a node still fires onSelectNode, and converts portrait SVG coordinates accurately', () => {
    const onSelectNode = vi.fn();
    const setPointerCapture = vi.fn();

    render(
      <GraphCanvas
        nodes={[{ id: 42, name: '微积分', mastery: 2, retention: 0.8, forgettingStage: 2 }]}
        edges={[]}
        positions={new Map([[42, { x: 450, y: 280 }]])}
        onSelectNode={onSelectNode}
      />,
    );

    const canvas = screen.getByTestId('study-graph-canvas');
    canvas.setPointerCapture = setPointerCapture;

    // Single tap without >4px movement must NOT call setPointerCapture
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 100, button: 0, pointerType: 'touch' });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 102, clientY: 101, pointerType: 'touch' });
    expect(setPointerCapture).not.toHaveBeenCalled();

    const nodeGroup = screen.getAllByText('微积分')[0].closest('g');
    expect(nodeGroup).toBeTruthy();
    fireEvent.click(nodeGroup!);
    expect(onSelectNode).toHaveBeenCalledWith(42);

    // Portrait 360x500 SVG with viewBox 900x500 uses xMidYMid meet:
    // scale = min(360/900, 500/500) = 0.4, renderedW = 360, renderedH = 200, offsetY = (500 - 200) / 2 = 150
    const fakeSvg = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 360, height: 500, right: 360, bottom: 500, x: 0, y: 0, toJSON: () => ({}) }),
    } as unknown as SVGSVGElement;
    const center = clientToSvg(fakeSvg, 180, 250);
    expect(Math.round(center.x)).toBe(450);
    expect(Math.round(center.y)).toBe(250);
    const topLeftOfViewBox = clientToSvg(fakeSvg, 0, 150);
    expect(Math.round(topLeftOfViewBox.x)).toBe(0);
    expect(Math.round(topLeftOfViewBox.y)).toBe(0);
  });
});
