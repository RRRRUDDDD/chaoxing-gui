import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiApi } from '../../api/aiApi';
import { AppProviders } from '../../app/providers';
import { createAppQueryClient, queryKeys } from '../../app/queryClient';
import { GraphCanvas } from './GraphCanvas';
import { StudyGraphPage } from './StudyGraphPage';
import { layoutNodes } from './layout';
import type { StudyGraphEdge, StudyGraphNode } from './types';

vi.mock('../../api/aiApi', () => ({
  aiApi: {
    listSubjects: vi.fn(),
    saveSubject: vi.fn(),
    deleteSubject: vi.fn(),
    listFolders: vi.fn(),
    getStudyGraph: vi.fn(),
    saveGraphNode: vi.fn(),
    deleteGraphNode: vi.fn(),
    saveGraphEdge: vi.fn(),
    deleteGraphEdge: vi.fn(),
    linkQuestionNode: vi.fn(),
    reviewGraphNode: vi.fn(),
    generateStudyGraph: vi.fn(),
    listQuestions: vi.fn(),
  },
}));

function PracticeRouteEcho() {
  const location = useLocation();
  return <div data-testid="practice-echo">{JSON.stringify(location.state)}</div>;
}

const sampleNodes: StudyGraphNode[] = [
  { id: 1, subjectId: 10, name: '操作系统核心概念', summary: '进程、内存与文件系统', mastery: 2, parentId: null, forgettingStage: 2, retention: 0.62, nextReviewDue: '2026-12-28T00:00:00Z', questions: [] },
  {
    id: 2,
    subjectId: 10,
    name: '分页存储管理',
    summary: '页表与快表 TLB',
    mastery: 1,
    parentId: 1,
    forgettingStage: 1,
    retention: 0.45,
    nextReviewDue: '2026-12-27T00:00:00Z',
    questions: [{ id: 901, question: '页表存放在哪里？', answer: '内存' }],
  },
  { id: 3, subjectId: 10, name: '磁盘调度算法', summary: 'SCAN 与 C-SCAN', mastery: 3, parentId: null, forgettingStage: 4, retention: 0.91, nextReviewDue: '2027-01-03T00:00:00Z', questions: [] },
];

const sampleEdges: StudyGraphEdge[] = [
  { id: 201, subjectId: 10, fromId: 1, toId: 2, relation: '包含' },
];

beforeEach(() => {
  if (typeof window.PointerEvent === 'undefined') {
    class MockPointerEvent extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;

      constructor(type: string, params: PointerEventInit = {}) {
        super(type, params);
        this.pointerId = params.pointerId ?? 1;
        this.pointerType = params.pointerType ?? 'mouse';
      }
    }
    window.PointerEvent = MockPointerEvent as unknown as typeof PointerEvent;
    globalThis.PointerEvent = MockPointerEvent as unknown as typeof PointerEvent;
  }
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  Object.values(aiApi).forEach((fn) => {
    if (typeof fn === 'function' && 'mockReset' in fn) {
      (fn as ReturnType<typeof vi.fn>).mockReset();
    }
  });
  vi.mocked(aiApi.listSubjects).mockResolvedValue({
    items: [{ id: 10, name: '操作系统', description: '考研核心', nodeCount: 3, edgeCount: 1 }],
  });
  vi.mocked(aiApi.listFolders).mockResolvedValue({ items: [{ id: 0, name: '默认文件夹', questionCount: 1 }] });
  vi.mocked(aiApi.getStudyGraph).mockResolvedValue({
    subject: { id: 10, name: '操作系统', description: '考研核心' },
    nodes: sampleNodes,
    edges: sampleEdges,
  });
  vi.mocked(aiApi.reviewGraphNode).mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('GraphCanvas & StudyGraphPage', () => {
  it('supports single-pointer drag panning and two-finger pinch-to-zoom via Pointer Events', () => {
    const { positions } = layoutNodes(sampleNodes);
    const onPanChange = vi.fn();
    const onZoomChange = vi.fn();

    render(
      <GraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        positions={positions}
        selectedNodeId={null}
        zoom={1}
        pan={{ x: 0, y: 0 }}
        onZoomChange={onZoomChange}
        onPanChange={onPanChange}
        onFitView={vi.fn()}
        onResetView={vi.fn()}
        onSelectNode={vi.fn()}
      />,
    );

    const canvas = screen.getByTestId('study-graph-canvas');
    expect(canvas.style.touchAction).toBe('none');

    // Single-pointer drag pan: updates <g transform> via rAF during move without spamming onPanChange,
    // then commits final pan to React state once on pointerUp
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 100, pointerType: 'touch' });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 160, clientY: 140, pointerType: 'touch' });
    expect(onPanChange).not.toHaveBeenCalled();
    while (rafCallbacks.length) rafCallbacks.shift()?.(0);
    expect(screen.getByTestId('graph-viewport-transform').getAttribute('transform')).toBe('translate(60, 40) scale(1)');

    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 160, clientY: 140, pointerType: 'touch' });
    expect(onPanChange).toHaveBeenCalledTimes(1);
    expect(onPanChange).toHaveBeenCalledWith({ x: 60, y: 40 });

    // Two-finger pinch-to-zoom outward (distance 100 -> 150 => zoom 1 -> 1.5)
    onZoomChange.mockClear();
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 100, clientY: 100, pointerType: 'touch' });
    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 200, clientY: 100, pointerType: 'touch' });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 250, clientY: 100, pointerType: 'touch' });

    expect(onZoomChange).toHaveBeenCalledWith(1.5);
  });

  it('highlights directly related nodes/edges and dims unrelated nodes to 28% on selection', () => {
    const { positions } = layoutNodes(sampleNodes);
    const { container } = render(
      <GraphCanvas
        nodes={sampleNodes}
        edges={sampleEdges}
        positions={positions}
        selectedNodeId={1}
        zoom={1}
        pan={{ x: 0, y: 0 }}
        onZoomChange={vi.fn()}
        onPanChange={vi.fn()}
        onFitView={vi.fn()}
        onResetView={vi.fn()}
        onSelectNode={vi.fn()}
      />,
    );

    const node1 = container.querySelector('[data-node-id="1"]');
    const node2 = container.querySelector('[data-node-id="2"]');
    const node3 = container.querySelector('[data-node-id="3"]');

    expect(node1?.getAttribute('data-selected')).toBe('true');
    expect(node1?.getAttribute('data-dimmed')).toBe('false');
    expect(node2?.getAttribute('data-dimmed')).toBe('false');
    expect(node3?.getAttribute('data-dimmed')).toBe('true');
    expect(node3?.getAttribute('opacity')).toBe('0.28');

    // Keyboard accessibility: SVG nodes provide a focus-visible stroke highlight ring
    const focusRing = node1?.querySelector('[data-focus-ring="true"]');
    expect(focusRing).toBeTruthy();
    expect(focusRing?.getAttribute('class')).toContain('group-focus-visible:opacity-100');
  });

  it('opens FSRS review panel with interval previews and invalidates Provider-injected queryClient on reviewGraphNode', async () => {
    const qc = createAppQueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    render(
      <AppProviders queryClient={qc}>
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <StudyGraphPage />
        </MemoryRouter>
      </AppProviders>,
    );

    const nodeCard = await screen.findByLabelText(/知识点 分页存储管理/);
    fireEvent.click(nodeCard);

    expect(await screen.findByRole('img', { name: /艾宾浩斯遗忘曲线/ })).toBeTruthy();

    const goodBtn = screen.getByRole('button', { name: /熟练.*2天后/ });
    fireEvent.click(goodBtn);

    await waitFor(() => {
      expect(aiApi.reviewGraphNode).toHaveBeenCalledWith(2, 'good');
    });

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStudyGraph });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiSubjects });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.aiStats });
    });
  });

  it('renders compact 44px desktop toolbar without redundant h1 and supports focusDue + practice cross-tab navigation', async () => {
    const dueSubjectNodes: StudyGraphNode[] = [
      { id: 21, subjectId: 20, name: 'TCP 拥塞控制', summary: '慢开始与拥塞避免', mastery: 1, parentId: null, forgettingStage: 1, retention: 0.32, nextReviewDue: '2026-12-20T00:00:00Z', questions: [{ id: 801, question: '慢开始门限怎么变？', answer: '减半' }] },
      { id: 22, subjectId: 20, name: 'DNS 解析过程', summary: '递归与迭代查询', mastery: 3, parentId: null, forgettingStage: 4, retention: 0.92, nextReviewDue: '2027-01-10T00:00:00Z', questions: [] },
    ];
    vi.mocked(aiApi.listSubjects).mockResolvedValue({
      items: [
        { id: 10, name: '操作系统', description: '考研核心', nodeCount: 3, edgeCount: 1, dueCount: 0 },
        { id: 20, name: '计算机网络', description: '协议栈', nodeCount: 2, edgeCount: 0, dueCount: 1 },
      ],
    });
    vi.mocked(aiApi.getStudyGraph).mockImplementation(async (sid) => (
      sid === 20
        ? { subject: { id: 20, name: '计算机网络', description: '协议栈' }, nodes: dueSubjectNodes, edges: [] }
        : { subject: { id: 10, name: '操作系统', description: '考研核心' }, nodes: sampleNodes, edges: sampleEdges }
    ));

    const onSwitchTab = vi.fn();
    render(
      <AppProviders queryClient={createAppQueryClient()}>
        <MemoryRouter
          initialEntries={[{ pathname: '/companion/graph', state: { focusDue: true } }]}
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        >
          <Routes>
            <Route path="/companion/graph" element={<StudyGraphPage embedded onSwitchTab={onSwitchTab} />} />
            <Route path="/companion/practice" element={<PracticeRouteEcho />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    // focusDue automatically switches to subject #20 (计算机网络) and selects most urgent node (TCP 拥塞控制)
    const toolbar = await screen.findByTestId('study-graph-desktop-toolbar');
    expect(toolbar.className).toContain('h-11');
    expect(toolbar.querySelector('h1')).toBeNull();
    expect(toolbar.querySelector('h2')?.textContent).toBe('计算机网络');

    const practiceBtn = await screen.findByRole('button', { name: /专练关联题（1 道）/ });
    fireEvent.click(practiceBtn);
    expect(onSwitchTab).toHaveBeenCalledWith('practice', {
      linkedQuestionIds: [801],
      nodeName: 'TCP 拥塞控制',
      mode: 'smart',
    });

    cleanup();

    // Without onSwitchTab: falls back to /companion/practice route with state
    render(
      <AppProviders queryClient={createAppQueryClient()}>
        <MemoryRouter
          initialEntries={[{ pathname: '/companion/graph', state: { focusDue: true } }]}
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        >
          <Routes>
            <Route path="/companion/graph" element={<StudyGraphPage />} />
            <Route path="/companion/practice" element={<PracticeRouteEcho />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>,
    );

    const fallbackPracticeBtn = await screen.findByRole('button', { name: /专练关联题（1 道）/ });
    fireEvent.click(fallbackPracticeBtn);
    const echo = await screen.findByTestId('practice-echo');
    expect(JSON.parse(echo.textContent || '{}')).toEqual({
      linkedQuestionIds: [801],
      nodeName: 'TCP 拥塞控制',
      mode: 'smart',
    });
  });
});
