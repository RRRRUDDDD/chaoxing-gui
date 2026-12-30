import { memo, type KeyboardEvent, type MouseEvent } from 'react';
import { Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { cn } from '../../lib/utils';
import { CARD_H, CARD_W, MASTERY_STYLES, splitNodeTitleLines } from './layout';
import type { Point2D, StudyGraphEdge, StudyGraphNode } from './types';

export interface GraphEdgesLayerProps {
  edges: readonly StudyGraphEdge[];
  positions: ReadonlyMap<number, Point2D>;
  selectedNodeId: number | null;
}

export const GraphEdgesLayer = memo(function GraphEdgesLayer({
  edges,
  positions,
  selectedNodeId,
}: GraphEdgesLayerProps) {
  return (
    <>
      {edges.map((edge) => {
        const from = positions.get(edge.fromId);
        const to = positions.get(edge.toId);
        if (!from || !to) return null;
        const isRelated = selectedNodeId != null
          && (selectedNodeId === edge.fromId || selectedNodeId === edge.toId);
        const dimmed = selectedNodeId != null && !isRelated;
        const dy = to.y - from.y;
        const startY = from.y + (dy >= 0 ? CARD_H / 2 : -CARD_H / 2);
        const endY = to.y + (dy >= 0 ? -CARD_H / 2 - 4 : CARD_H / 2 + 4);
        const cy = (startY + endY) / 2;
        const d = `M ${from.x} ${startY} C ${from.x} ${cy}, ${to.x} ${cy}, ${to.x} ${endY}`;
        const mx = (from.x + to.x) / 2;

        return (
          <g
            key={edge.id}
            data-edge-id={edge.id}
            data-dimmed={dimmed ? 'true' : 'false'}
            opacity={dimmed ? 0.28 : 1}
          >
            <path
              d={d}
              fill="none"
              stroke={isRelated ? 'var(--graph-edge-active)' : 'var(--graph-edge)'}
              strokeWidth={isRelated ? 2.2 : 1.5}
              markerEnd="url(#md3-graph-arrow)"
            />
            {edge.relation && (
              <g transform={`translate(${mx}, ${cy})`}>
                <rect
                  x="-28"
                  y="-9"
                  width="56"
                  height="18"
                  rx="9"
                  fill="var(--graph-label-bg)"
                  stroke={isRelated ? 'var(--graph-label-border-active)' : 'var(--graph-label-border)'}
                  strokeWidth="1"
                />
                <text
                  y="3.5"
                  textAnchor="middle"
                  fontSize="9.5"
                  fill={isRelated ? 'var(--graph-label-text-active)' : 'var(--graph-label-text)'}
                >
                  {edge.relation.slice(0, 6)}
                </text>
              </g>
            )}
          </g>
        );
      })}
    </>
  );
});

export interface GraphNodesLayerProps {
  nodes: readonly StudyGraphNode[];
  positions: ReadonlyMap<number, Point2D>;
  selectedNodeId: number | null;
  relatedNodeIds: ReadonlySet<number> | null;
  masteryFilter: number | null;
  onClickNode: (
    e: MouseEvent<SVGGElement> | KeyboardEvent<SVGGElement>,
    node: StudyGraphNode,
    fromKeyboard?: boolean,
  ) => void;
  onDoubleClickNode: (
    e: MouseEvent<SVGGElement>,
    node: StudyGraphNode,
    pos: Point2D,
  ) => void;
}

export const GraphNodesLayer = memo(function GraphNodesLayer({
  nodes,
  positions,
  selectedNodeId,
  relatedNodeIds,
  masteryFilter,
  onClickNode,
  onDoubleClickNode,
}: GraphNodesLayerProps) {
  const halfW = CARD_W / 2;
  const halfH = CARD_H / 2;
  const barTrackW = CARD_W - 60;

  return (
    <>
      {nodes.map((node) => {
        const pos = positions.get(node.id);
        if (!pos) return null;
        const mastery = Math.max(0, Math.min(3, Number(node.mastery) || 0));
        const style = MASTERY_STYLES[mastery] || MASTERY_STYLES[0];
        const isSelected = selectedNodeId === node.id;
        const dimmed = Boolean(
          (relatedNodeIds && !relatedNodeIds.has(node.id))
          || (masteryFilter !== null && mastery !== masteryFilter),
        );
        const pct = Math.max(0, Math.min(100, Math.round((node.retention || 0) * 100)));
        const lines = splitNodeTitleLines(node.name);
        const barFillW = Math.min(barTrackW, Math.max(3, Math.round((barTrackW * pct) / 100)));

        return (
          <g
            key={node.id}
            role="button"
            tabIndex={0}
            aria-label={`知识点 ${node.name}，留存率 ${pct}%`}
            data-node-id={node.id}
            data-selected={isSelected ? 'true' : 'false'}
            data-dimmed={dimmed ? 'true' : 'false'}
            opacity={dimmed ? 0.28 : 1}
            transform={`translate(${pos.x}, ${pos.y})`}
            onClick={(e) => onClickNode(e, node)}
            onDoubleClick={(e) => onDoubleClickNode(e, node, pos)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClickNode(e, node, true);
              }
            }}
            className="group cursor-pointer focus:outline-none"
          >
            <title>{node.summary ? `${node.name}：${node.summary}` : node.name}</title>
            <rect
              data-focus-ring="true"
              x={-halfW - 3}
              y={-halfH - 3}
              width={CARD_W + 6}
              height={CARD_H + 6}
              rx="15"
              fill="none"
              stroke="var(--md-sys-color-primary)"
              strokeWidth="2.5"
              className="pointer-events-none opacity-0 transition-opacity group-focus-visible:opacity-100"
            />
            <rect
              x={-halfW}
              y={-halfH}
              width={CARD_W}
              height={CARD_H}
              rx="12"
              fill={style.fill}
              stroke={isSelected ? 'var(--md-sys-color-primary)' : style.stroke}
              strokeWidth={isSelected ? 2.4 : 1.1}
              className="group-focus-visible:stroke-primary group-focus-visible:stroke-[2.4]"
            />
            <rect
              x={-halfW + 4}
              y={-halfH + 8}
              width="4"
              height={CARD_H - 16}
              rx="2"
              fill={style.accent}
            />
            {lines.length === 1 ? (
              <text x={-halfW + 16} y="-4" fontSize="12" fontWeight="600" fill={style.text}>
                {lines[0]}
              </text>
            ) : (
              <>
                <text x={-halfW + 16} y="-11" fontSize="11.5" fontWeight="600" fill={style.text}>
                  {lines[0]}
                </text>
                <text x={-halfW + 16} y="4" fontSize="11.5" fontWeight="600" fill={style.text}>
                  {lines[1]}
                </text>
              </>
            )}
            <rect
              x={-halfW + 16}
              y={halfH - 14}
              width={barTrackW}
              height="4"
              rx="2"
              fill="var(--md-sys-color-surface-container-highest)"
            />
            <rect
              x={-halfW + 16}
              y={halfH - 14}
              width={barFillW}
              height="4"
              rx="2"
              fill={style.accent}
            />
            <text
              x={halfW - 10}
              y={halfH - 9}
              textAnchor="end"
              fontSize="9.5"
              fontWeight="600"
              fill="var(--graph-subtext)"
            >
              {pct}%
            </text>
          </g>
        );
      })}
    </>
  );
});

export interface GraphCanvasOverlaysProps {
  zoom: number;
  masteryFilter: number | null;
  onToggleMasteryFilter: (level: number) => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFitView?: () => void;
  onResetView?: () => void;
}

export function GraphCanvasOverlays({
  zoom,
  masteryFilter,
  onToggleMasteryFilter,
  onZoomOut,
  onZoomIn,
  onFitView,
  onResetView,
}: GraphCanvasOverlaysProps) {
  return (
    <>
      <div className="absolute bottom-3 left-3 z-10 flex flex-wrap items-center gap-1 rounded-full bg-app-canvas px-2.5 py-1 shadow-md-1">
        {MASTERY_STYLES.map((m, level) => {
          const active = masteryFilter === level;
          return (
            <button
              key={m.label}
              type="button"
              aria-pressed={active}
              onClick={(e) => {
                e.stopPropagation();
                onToggleMasteryFilter(level);
              }}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] transition-colors',
                active
                  ? 'bg-secondary-container font-medium text-on-secondary-container'
                  : 'text-on-surface-variant hover:bg-surface-container-high',
              )}
            >
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: m.accent }} aria-hidden="true" />
              <span>{m.label}</span>
            </button>
          );
        })}
      </div>

      <div className="absolute right-3 top-3 z-10 flex items-center gap-0.5 rounded-full bg-app-canvas p-1 shadow-md-1 sm:bottom-3 sm:top-auto">
        <button
          type="button"
          onClick={onZoomOut}
          aria-label="缩小画布"
          title="缩小"
          className="md-state-layer inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
        >
          <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <span className="px-1.5 text-[11px] font-medium text-on-surface-variant tnum">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={onZoomIn}
          aria-label="放大画布"
          title="放大"
          className="md-state-layer inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
        >
          <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onFitView}
          aria-label="自适应居中"
          title="自适应居中"
          className="md-state-layer inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
        >
          <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onResetView}
          aria-label="重置视角"
          title="重置视角"
          className="md-state-layer inline-flex h-8 w-8 items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </>
  );
}
