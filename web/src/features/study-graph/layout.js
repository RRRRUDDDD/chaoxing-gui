export const STAGE_STRENGTH_DAYS = [0.5, 1.0, 2.0, 4.0, 7.0, 15.0, 30.0];

export const MASTERY_STYLES = [
  {
    fill: 'var(--md-sys-color-surface-container-low)',
    stroke: 'var(--md-sys-color-outline-variant)',
    accent: 'var(--md-sys-color-outline)',
    text: 'var(--md-sys-color-on-surface)',
    badgeVariant: 'neutral',
    label: '未学习',
  },
  {
    fill: 'var(--md-sys-color-warning-container)',
    stroke: 'var(--md-sys-color-warning)',
    accent: 'var(--md-sys-color-warning)',
    text: 'var(--md-sys-color-on-warning-container)',
    badgeVariant: 'warning',
    label: '生疏',
  },
  {
    fill: 'var(--md-sys-color-primary-container)',
    stroke: 'var(--md-sys-color-primary)',
    accent: 'var(--md-sys-color-primary)',
    text: 'var(--md-sys-color-on-primary-container)',
    badgeVariant: 'primary',
    label: '熟悉',
  },
  {
    fill: 'var(--md-sys-color-tertiary-container)',
    stroke: 'var(--md-sys-color-tertiary)',
    accent: 'var(--md-sys-color-tertiary)',
    text: 'var(--md-sys-color-on-tertiary-container)',
    badgeVariant: 'success',
    label: '已掌握',
  },
];

export const NODE_W = 148;
export const NODE_H = 52;
export const CARD_W = 166;
export const CARD_H = 66;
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

export function clampStage(stage) {
  const num = Number(stage);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(6, Math.round(num)));
}

export function formatIntervalDays(days) {
  if (days < 1) return `${Math.round(days * 24)}小时后`;
  return `${Math.round(days)}天后`;
}

export function predictNextReviewInterval(stage, quality) {
  const safe = clampStage(stage);
  if (quality === 'poor') {
    const next = Math.max(0, safe - 1);
    return formatIntervalDays(STAGE_STRENGTH_DAYS[next]);
  }
  if (quality === 'fair') {
    return formatIntervalDays(STAGE_STRENGTH_DAYS[safe]);
  }
  const next = Math.min(6, safe + 1);
  return formatIntervalDays(STAGE_STRENGTH_DAYS[next]);
}

export function splitNodeTitleLines(name = '') {
  const text = String(name || '').trim();
  if (text.length <= 10) return [text];
  const clipped = text.length > 18 ? `${text.slice(0, 17)}…` : text;
  const splitAt = Math.min(9, Math.ceil(clipped.length / 2));
  return [clipped.slice(0, splitAt), clipped.slice(splitAt)];
}

export function buildNodeOutlineTree(nodes = []) {
  const map = new Map();
  nodes.forEach((n) => map.set(n.id, { ...n, children: [] }));
  const roots = [];
  map.forEach((node) => {
    if (node.parentId && map.has(node.parentId) && node.parentId !== node.id) {
      map.get(node.parentId).children.push(node);
    } else {
      roots.push(node);
    }
  });
  const flat = [];
  const visited = new Set();
  const walk = (list, depth) => {
    for (const item of list) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      flat.push({ ...item, depth });
      if (item.children.length) walk(item.children, depth + 1);
    }
  };
  walk(roots, 0);
  // Append any cyclic orphans
  for (const node of map.values()) {
    if (!visited.has(node.id)) flat.push({ ...node, depth: 0 });
  }
  return flat;
}
