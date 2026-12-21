export const MASTERY_STYLES = [
  { fill: 'var(--graph-node-0-fill)', stroke: 'var(--graph-node-0-stroke)', text: 'var(--graph-node-0-text)', badge: 'bg-soft text-body', label: '未学习' },
  { fill: 'var(--graph-node-1-fill)', stroke: 'var(--graph-node-1-stroke)', text: 'var(--graph-node-1-text)', badge: 'bg-warning-soft text-warning-ink', label: '生疏' },
  { fill: 'var(--graph-node-2-fill)', stroke: 'var(--graph-node-2-stroke)', text: 'var(--graph-node-2-text)', badge: 'bg-brand-soft text-brand', label: '熟悉' },
  { fill: 'var(--graph-node-3-fill)', stroke: 'var(--graph-node-3-stroke)', text: 'var(--graph-node-3-text)', badge: 'bg-success-soft text-success-ink', label: '已掌握' },
];

export const NODE_W = 148;
export const NODE_H = 52;
export const VIEW_W = 900;
export const VIEW_H = 500;

export function layoutNodes(nodes) {
  if (!nodes || !nodes.length) {
    return { positions: new Map(), bounds: { minX: 0, maxX: VIEW_W, minY: 0, maxY: VIEW_H } };
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthMemo = new Map();
  const getDepth = (node, seen = new Set()) => {
    if (depthMemo.has(node.id)) return depthMemo.get(node.id);
    if (!node.parentId || !byId.has(node.parentId) || seen.has(node.id)) {
      depthMemo.set(node.id, 0);
      return 0;
    }
    seen.add(node.id);
    const d = getDepth(byId.get(node.parentId), seen) + 1;
    depthMemo.set(node.id, d);
    return d;
  };
  const layers = new Map();
  for (const n of nodes) {
    const d = getDepth(n);
    if (!layers.has(d)) layers.set(d, []);
    layers.get(d).push(n);
  }
  const positions = new Map();
  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  sortedDepths.forEach((d, rowIdx) => {
    const row = layers.get(d);
    const spacingX = 188;
    const totalW = (row.length - 1) * spacingX;
    const startX = VIEW_W / 2 - totalW / 2;
    row.forEach((n, colIdx) => {
      const x = startX + colIdx * spacingX;
      const y = 70 + rowIdx * 124;
      positions.set(n.id, { x, y });
      minX = Math.min(minX, x - NODE_W / 2);
      maxX = Math.max(maxX, x + NODE_W / 2);
      minY = Math.min(minY, y - NODE_H / 2);
      maxY = Math.max(maxY, y + NODE_H / 2);
    });
  });
  return { positions, bounds: { minX, maxX, minY, maxY } };
}

export function computeFitTransform(bounds) {
  const pad = 48;
  const contentW = Math.max(120, bounds.maxX - bounds.minX);
  const contentH = Math.max(80, bounds.maxY - bounds.minY);
  const scaleX = (VIEW_W - pad * 2) / contentW;
  const scaleY = (VIEW_H - pad * 2) / contentH;
  const zoom = Math.max(0.42, Math.min(1.15, Number(Math.min(scaleX, scaleY).toFixed(2))));
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  return {
    zoom,
    pan: {
      x: Math.round(VIEW_W / 2 - cx * zoom),
      y: Math.round(VIEW_H / 2 - cy * zoom),
    },
  };
}
