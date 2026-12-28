import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BrainCircuit } from 'lucide-react';
import { cn } from '../../lib/utils';
import {
  GraphCanvasOverlays,
  GraphEdgesLayer,
  GraphNodesLayer,
} from './GraphCanvasElements';
import { VIEW_H, VIEW_W } from './layout';

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2.2;

function clampZoom(z) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(z.toFixed(2))));
}

function clientToSvg(svgEl, clientX, clientY) {
  if (!svgEl) return { x: VIEW_W / 2, y: VIEW_H / 2 };
  const rect = svgEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: VIEW_W / 2, y: VIEW_H / 2 };
  return {
    x: ((clientX - rect.left) / rect.width) * VIEW_W,
    y: ((clientY - rect.top) / rect.height) * VIEW_H,
  };
}

function applyViewportTransform(groupEl, nextPan, nextZoom) {
  if (!groupEl) return;
  groupEl.setAttribute('transform', `translate(${nextPan.x}, ${nextPan.y}) scale(${nextZoom})`);
  groupEl.setAttribute('data-pan-x', String(nextPan.x));
  groupEl.setAttribute('data-pan-y', String(nextPan.y));
  groupEl.setAttribute('data-zoom', String(nextZoom));
}

export function GraphCanvas({
  nodes = [],
  edges = [],
  positions = new Map(),
  selectedNodeId = null,
  zoom = 1,
  pan = { x: 0, y: 0 },
  onZoomChange,
  onPanChange,
  onFitView,
  onResetView,
  onSelectNode,
  fillHeight = false,
  className,
}) {
  const containerRef = useRef(null);
  const svgRef = useRef(null);
  const viewportGroupRef = useRef(null);
  const pointersRef = useRef(new Map());
  const singleDragRef = useRef(null);
  const pinchRef = useRef(null);
  const movedRef = useRef(false);
  const pendingDragPanRef = useRef(null);
  const rafIdRef = useRef(null);
  const latestStateRef = useRef({ zoom, pan, onZoomChange, onPanChange, onSelectNode });
  const [masteryFilter, setMasteryFilter] = useState(null);

  useEffect(() => {
    latestStateRef.current = { zoom, pan, onZoomChange, onPanChange, onSelectNode };
  }, [zoom, pan, onZoomChange, onPanChange, onSelectNode]);

  useEffect(() => () => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const scheduleDragTransform = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      const pendingPan = pendingDragPanRef.current;
      if (!pendingPan) return;
      applyViewportTransform(viewportGroupRef.current, pendingPan, latestStateRef.current.zoom);
    });
  }, []);

  const flushPendingDragPan = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const finalPan = pendingDragPanRef.current;
    pendingDragPanRef.current = null;
    if (finalPan) {
      applyViewportTransform(viewportGroupRef.current, finalPan, latestStateRef.current.zoom);
      latestStateRef.current.onPanChange?.(finalPan);
      return finalPan;
    }
    return null;
  }, []);

  // Native non-passive wheel listener so preventDefault() never warns in modern browsers.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const onNativeWheel = (e) => {
      e.preventDefault();
      const { zoom: curZoom, pan: curPan, onZoomChange: setZ, onPanChange: setP } = latestStateRef.current;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextZoom = clampZoom(curZoom * factor);
      if (nextZoom === curZoom) return;
      const cursor = clientToSvg(svgRef.current, e.clientX, e.clientY);
      const worldX = (cursor.x - curPan.x) / curZoom;
      const worldY = (cursor.y - curPan.y) / curZoom;
      setZ?.(nextZoom);
      setP?.({
        x: Math.round(cursor.x - worldX * nextZoom),
        y: Math.round(cursor.y - worldY * nextZoom),
      });
    };
    container.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => container.removeEventListener('wheel', onNativeWheel);
  }, []);

  const relatedNodeIds = useMemo(() => {
    if (selectedNodeId == null) return null;
    const set = new Set([selectedNodeId]);
    for (const edge of edges) {
      if (edge.fromId === selectedNodeId) set.add(edge.toId);
      if (edge.toId === selectedNodeId) set.add(edge.fromId);
    }
    return set;
  }, [selectedNodeId, edges]);

  const handlePointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* synthetic event */ }

    if (pointersRef.current.size === 1) {
      movedRef.current = false;
      pendingDragPanRef.current = null;
      singleDragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      pinchRef.current = null;
    } else if (pointersRef.current.size === 2) {
      const flushedPan = flushPendingDragPan() || pan;
      const [p1, p2] = [...pointersRef.current.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      const midSvg = clientToSvg(svgRef.current, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
      pinchRef.current = {
        startDist: dist,
        startZoom: zoom,
        worldMidX: (midSvg.x - flushedPan.x) / zoom,
        worldMidY: (midSvg.y - flushedPan.y) / zoom,
      };
      singleDragRef.current = null;
      movedRef.current = true;
    }
  };

  const handlePointerMove = (e) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size >= 2 && pinchRef.current) {
      const [p1, p2] = [...pointersRef.current.values()];
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
      const nextZoom = clampZoom(pinchRef.current.startZoom * (dist / pinchRef.current.startDist));
      const midSvg = clientToSvg(svgRef.current, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2);
      onZoomChange?.(nextZoom);
      onPanChange?.({
        x: Math.round(midSvg.x - pinchRef.current.worldMidX * nextZoom),
        y: Math.round(midSvg.y - pinchRef.current.worldMidY * nextZoom),
      });
      return;
    }

    const drag = singleDragRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) movedRef.current = true;
      pendingDragPanRef.current = { x: Math.round(drag.panX + dx), y: Math.round(drag.panY + dy) };
      scheduleDragTransform();
    }
  };

  const handlePointerEnd = (e) => {
    pointersRef.current.delete(e.pointerId);
    const flushedPan = flushPendingDragPan();
    const effectivePan = flushedPan || pan;
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 1) {
      const [[remainingId, pt]] = [...pointersRef.current.entries()];
      singleDragRef.current = {
        pointerId: remainingId,
        startX: pt.x,
        startY: pt.y,
        panX: effectivePan.x,
        panY: effectivePan.y,
      };
    } else if (pointersRef.current.size === 0) {
      singleDragRef.current = null;
    }
  };

  const handleClickNode = useCallback((e, node, fromKeyboard = false) => {
    e.stopPropagation();
    if (!fromKeyboard && movedRef.current) return;
    latestStateRef.current.onSelectNode?.(node.id);
  }, []);

  const handleDoubleClickNode = useCallback((e, node, pos) => {
    e.stopPropagation();
    const { zoom: curZoom, onZoomChange: setZ, onPanChange: setP, onSelectNode: selectNode } = latestStateRef.current;
    const targetZoom = clampZoom(Math.max(curZoom, 1.25));
    setZ?.(targetZoom);
    setP?.({
      x: Math.round(VIEW_W / 2 - pos.x * targetZoom),
      y: Math.round(VIEW_H / 2 - pos.y * targetZoom),
    });
    selectNode?.(node.id);
  }, []);

  return (
    <div className={cn('relative', fillHeight && 'flex min-h-0 flex-1 flex-col', className)}>
      <div
        ref={containerRef}
        data-testid="study-graph-canvas"
        style={{ touchAction: 'none' }}
        className={cn(
          'relative w-full cursor-grab select-none overflow-hidden rounded-[16px] border border-outline-variant/50 bg-app-canvas active:cursor-grabbing',
          fillHeight ? 'min-h-[340px] flex-1' : 'h-[460px] sm:h-[500px]',
        )}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={() => onFitView?.()}
      >
        {nodes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-xs text-on-surface-variant">
            <BrainCircuit className="h-8 w-8 opacity-45" aria-hidden="true" />
            <p>暂无知识点，点击「AI 一键生成」或「添加节点」开始构建知识图谱</p>
          </div>
        ) : (
          <svg ref={svgRef} className="h-full w-full" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} role="img" aria-label="交互式知识图谱画布">
            <defs>
              <pattern id="md3-graph-dots" width="22" height="22" patternUnits="userSpaceOnUse">
                <circle cx="11" cy="11" r="1.15" fill="var(--md-graph-dot)" />
              </pattern>
              <marker id="md3-graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--graph-arrow)" />
              </marker>
            </defs>

            <rect width={VIEW_W} height={VIEW_H} fill="url(#md3-graph-dots)" />

            <g
              ref={viewportGroupRef}
              data-testid="graph-viewport-transform"
              data-zoom={zoom}
              data-pan-x={pan.x}
              data-pan-y={pan.y}
              transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}
            >
              <GraphEdgesLayer edges={edges} positions={positions} selectedNodeId={selectedNodeId} />
              <GraphNodesLayer
                nodes={nodes}
                positions={positions}
                selectedNodeId={selectedNodeId}
                relatedNodeIds={relatedNodeIds}
                masteryFilter={masteryFilter}
                onClickNode={handleClickNode}
                onDoubleClickNode={handleDoubleClickNode}
              />
            </g>
          </svg>
        )}

        {nodes.length > 0 && (
          <GraphCanvasOverlays
            zoom={zoom}
            masteryFilter={masteryFilter}
            onToggleMasteryFilter={(level) => setMasteryFilter((prev) => (prev === level ? null : level))}
            onZoomOut={() => onZoomChange?.(clampZoom(zoom - 0.15))}
            onZoomIn={() => onZoomChange?.(clampZoom(zoom + 0.15))}
            onFitView={onFitView}
            onResetView={onResetView}
          />
        )}
      </div>
    </div>
  );
}

export default GraphCanvas;
