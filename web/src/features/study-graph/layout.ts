import type {
  FitTransform,
  LayoutBounds,
  LayoutInputNode,
  LayoutResult,
  MasteryStyle,
  Point2D,
  ReviewQuality,
  StudyGraphNode,
} from './types';

export const STAGE_STRENGTH_DAYS: readonly number[] = [0.5, 1.0, 2.0, 4.0, 7.0, 15.0, 30.0];

export const MASTERY_STYLES: readonly MasteryStyle[] = [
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

export function layoutNodes<T extends LayoutInputNode>(nodes: readonly T[] | null | undefined): LayoutResult {
  if (!nodes || !nodes.length) {
    return { positions: new Map<number, Point2D>(), bounds: { minX: 0, maxX: VIEW_W, minY: 0, maxY: VIEW_H } };
  }
  const byId = new Map<number, T>(nodes.map((n) => [n.id, n]));
  const depthMemo = new Map<number, number>();
  const getDepth = (node: T, seen = new Set<number>()): number => {
    const cached = depthMemo.get(node.id);
    if (cached !== undefined) return cached;
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    if (!parent || seen.has(node.id)) {
      depthMemo.set(node.id, 0);
      return 0;
    }
    seen.add(node.id);
    const d = getDepth(parent, seen) + 1;
    depthMemo.set(node.id, d);
    return d;
  };
  const layers = new Map<number, T[]>();
  for (const n of nodes) {
    const d = getDepth(n);
    const bucket = layers.get(d);
    if (bucket) {
      bucket.push(n);
    } else {
      layers.set(d, [n]);
    }
  }
  const positions = new Map<number, Point2D>();
  const sortedDepths = [...layers.keys()].sort((a, b) => a - b);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  sortedDepths.forEach((d, rowIdx) => {
    const row = layers.get(d) ?? [];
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

export function computeFitTransform(bounds: LayoutBounds): FitTransform {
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

export function clampStage(stage: number | string | null | undefined): number {
  const num = Number(stage);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(6, Math.round(num)));
}

export function formatIntervalDays(days: number): string {
  if (days < 1) return `${Math.round(days * 24)}小时后`;
  return `${Math.round(days)}天后`;
}

export function predictNextReviewInterval(
  stage: number | string | null | undefined,
  quality: ReviewQuality,
): string {
  const safe = clampStage(stage);
  if (quality === 'poor') {
    const next = Math.max(0, safe - 1);
    return formatIntervalDays(STAGE_STRENGTH_DAYS[next] ?? 0.5);
  }
  if (quality === 'fair') {
    return formatIntervalDays(STAGE_STRENGTH_DAYS[safe] ?? 0.5);
  }
  const next = Math.min(6, safe + 1);
  return formatIntervalDays(STAGE_STRENGTH_DAYS[next] ?? 30.0);
}

export function splitNodeTitleLines(name: string | null | undefined = ''): [string] | [string, string] {
  const text = String(name || '').trim();
  if (text.length <= 10) return [text];
  const clipped = text.length > 18 ? `${text.slice(0, 17)}…` : text;
  const splitAt = Math.min(9, Math.ceil(clipped.length / 2));
  return [clipped.slice(0, splitAt), clipped.slice(splitAt)];
}

type TreeNode<T extends StudyGraphNode> = T & { children: TreeNode<T>[] };

export type OutlineTreeNode<T extends StudyGraphNode = StudyGraphNode> = TreeNode<T> & {
  depth: number;
};

export function buildNodeOutlineTree<T extends StudyGraphNode>(nodes: readonly T[] = []): OutlineTreeNode<T>[] {
  const map = new Map<number, TreeNode<T>>();
  nodes.forEach((n) => map.set(n.id, { ...n, children: [] }));
  const roots: TreeNode<T>[] = [];
  map.forEach((node) => {
    const parent = node.parentId ? map.get(node.parentId) : undefined;
    if (parent && node.parentId !== node.id) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  });
  const flat: OutlineTreeNode<T>[] = [];
  const visited = new Set<number>();
  const walk = (list: TreeNode<T>[], depth: number) => {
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
