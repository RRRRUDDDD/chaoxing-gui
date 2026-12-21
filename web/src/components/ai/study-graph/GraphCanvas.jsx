import { useRef } from 'react';
import { BrainCircuit, Maximize2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { MASTERY_STYLES, NODE_H, NODE_W, VIEW_H, VIEW_W } from './layout';

export default function GraphCanvas({
  nodes,
  edges,
  positions,
  selectedNodeId,
  zoom,
  pan,
  onZoomChange,
  onPanChange,
  onFitView,
  onResetView,
  onSelectNode,
}) {
  const dragRef = useRef(null);

  const handleWheel = (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.12 : -0.12;
    onZoomChange((z) => Math.max(0.35, Math.min(2.2, Number((z + delta).toFixed(2)))));
  };

  return (
    <div className="relative">
      {nodes.length > 0 && (
        <div className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-xl border border-line bg-surface/95 p-1 shadow-card backdrop-blur-sm">
          <button
            type="button"
            onClick={() => onZoomChange((z) => Math.max(0.35, +(z - 0.15).toFixed(2)))}
            title="缩小"
            className="rounded-lg p-1.5 text-body hover:bg-soft hover:text-ink"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="px-1 text-[11px] font-medium text-faint tnum">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => onZoomChange((z) => Math.min(2.2, +(z + 0.15).toFixed(2)))}
            title="放大"
            className="rounded-lg p-1.5 text-body hover:bg-soft hover:text-ink"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onFitView}
            title="自适应居中"
            className="rounded-lg p-1.5 text-body hover:bg-soft hover:text-ink"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onResetView}
            title="重置视角"
            className="rounded-lg p-1.5 text-body hover:bg-soft hover:text-ink"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div
        className="relative h-[480px] w-full cursor-grab select-none overflow-hidden rounded-xl border border-line bg-canvas active:cursor-grabbing"
        onWheel={handleWheel}
        onMouseDown={(e) => {
          dragRef.current = { startX: e.clientX, startY: e.clientY, panX: pan.x, panY: pan.y, moved: false };
        }}
        onMouseMove={(e) => {
          if (!dragRef.current) return;
          const dx = e.clientX - dragRef.current.startX;
          const dy = e.clientY - dragRef.current.startY;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragRef.current.moved = true;
          onPanChange({ x: dragRef.current.panX + dx, y: dragRef.current.panY + dy });
        }}
        onMouseUp={() => { dragRef.current = null; }}
        onMouseLeave={() => { dragRef.current = null; }}
      >
        {nodes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-faint">
            <BrainCircuit className="h-8 w-8 text-faint/40" />
            <p>暂无知识点，点击右上角「AI 一键生成」或「添加节点」开始构建</p>
          </div>
        ) : (
          <svg className="h-full w-full" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}>
            <defs>
              <marker id="ai-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--graph-arrow)" />
              </marker>
            </defs>
            <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
              {edges.map((edge) => {
                const from = positions.get(edge.fromId);
                const to = positions.get(edge.toId);
                if (!from || !to) return null;
                const isRelated = selectedNodeId === edge.fromId || selectedNodeId === edge.toId;
                const dy = to.y - from.y;
                const startY = from.y + (dy >= 0 ? NODE_H / 2 : -NODE_H / 2);
                const endY = to.y + (dy >= 0 ? -NODE_H / 2 - 4 : NODE_H / 2 + 4);
                const cy = (startY + endY) / 2;
                const d = `M ${from.x} ${startY} C ${from.x} ${cy}, ${to.x} ${cy}, ${to.x} ${endY}`;
                const mx = (from.x + to.x) / 2;
                const my = cy;
                return (
                  <g key={edge.id}>
                    <path
                      d={d}
                      fill="none"
                      stroke={isRelated ? 'var(--graph-edge-active)' : 'var(--graph-edge)'}
                      strokeWidth={isRelated ? 2.2 : 1.6}
                      markerEnd="url(#ai-arrow)"
                    />
                    {edge.relation && (
                      <g transform={`translate(${mx}, ${my})`}>
                        <rect x="-24" y="-9" width="48" height="18" rx="9" fill="var(--graph-label-bg)" stroke={isRelated ? 'var(--graph-label-border-active)' : 'var(--graph-label-border)'} strokeWidth="1" />
                        <text y="3.5" textAnchor="middle" fontSize="9.5" fill={isRelated ? 'var(--graph-label-text-active)' : 'var(--graph-label-text)'}>
                          {edge.relation.slice(0, 5)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}

              {nodes.map((node) => {
                const pos = positions.get(node.id);
                if (!pos) return null;
                const style = MASTERY_STYLES[node.mastery] || MASTERY_STYLES[0];
                const isSelected = selectedNodeId === node.id;
                const pct = Math.round((node.retention || 0) * 100);
                return (
                  <g
                    key={node.id}
                    transform={`translate(${pos.x}, ${pos.y})`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (dragRef.current?.moved) return;
                      onSelectNode(node.id);
                    }}
                    className="cursor-pointer"
                  >
                    <rect
                      x={-NODE_W / 2}
                      y={-NODE_H / 2}
                      width={NODE_W}
                      height={NODE_H}
                      rx="12"
                      fill={style.fill}
                      stroke={isSelected ? 'var(--graph-edge-active)' : style.stroke}
                      strokeWidth={isSelected ? 2.6 : 1.4}
                    />
                    <text y="-4" textAnchor="middle" fontSize="12" fontWeight="600" fill={style.text}>
                      {node.name.length > 10 ? `${node.name.slice(0, 9)}…` : node.name}
                    </text>
                    <text y="13" textAnchor="middle" fontSize="10" fill="var(--graph-subtext)">
                      阶段 {node.forgettingStage}/6 · 留存 {pct}%
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        )}
        <span className="pointer-events-none absolute bottom-2.5 left-3 rounded-md bg-surface/85 px-2 py-0.5 text-[11px] text-faint">
          滚轮缩放 · 拖拽画布 · 点击节点复习、联题与问助教
        </span>
      </div>
    </div>
  );
}
