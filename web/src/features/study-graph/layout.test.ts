import { describe, expect, test } from 'vitest';
import {
  NODE_H,
  NODE_W,
  VIEW_H,
  VIEW_W,
  computeFitTransform,
  layoutNodes,
} from './layout';

describe('study-graph layout', () => {
  test('returns empty positions and default bounds for empty node list', () => {
    const res = layoutNodes([]);
    expect(res.positions.size).toBe(0);
    expect(res.bounds).toEqual({ minX: 0, maxX: VIEW_W, minY: 0, maxY: VIEW_H });
  });

  test('places parent and children on successive vertical rows centered horizontally', () => {
    const nodes = [
      { id: 1, name: '极限', parentId: null },
      { id: 2, name: '数列极限', parentId: 1 },
      { id: 3, name: '函数极限', parentId: 1 },
      { id: 4, name: '洛必达法则', parentId: 3 },
    ];
    const { positions, bounds } = layoutNodes(nodes);
    expect(positions.size).toBe(4);
    expect(positions.get(1)).toEqual({ x: VIEW_W / 2, y: 70 });
    const pos2 = positions.get(2);
    const pos3 = positions.get(3);
    const pos4 = positions.get(4);
    expect(pos2).toBeDefined();
    expect(pos3).toBeDefined();
    expect(pos4).toBeDefined();
    if (!pos2 || !pos3 || !pos4) throw new Error('Expected computed positions for nodes 2, 3, and 4');
    expect(pos2.y).toBe(194);
    expect(pos3.y).toBe(194);
    expect(pos2.x).toBeLessThan(pos3.x);
    expect((pos2.x + pos3.x) / 2).toBe(VIEW_W / 2);
    expect(pos4.y).toBe(318);
    expect(bounds.minX).toBe(pos2.x - NODE_W / 2);
    expect(bounds.maxY).toBe(318 + NODE_H / 2);
  });

  test('handles cyclic parent references without infinite recursion', () => {
    const nodes = [
      { id: 10, name: 'A', parentId: 11 },
      { id: 11, name: 'B', parentId: 10 },
    ];
    const { positions } = layoutNodes(nodes);
    expect(positions.size).toBe(2);
    expect(positions.has(10)).toBe(true);
    expect(positions.has(11)).toBe(true);
  });

  test('computeFitTransform clamps zoom into [0.42, 1.15] and centers bounds', () => {
    const compact = computeFitTransform({ minX: 400, maxX: 500, minY: 200, maxY: 260 });
    expect(compact.zoom).toBe(1.15);

    const huge = computeFitTransform({ minX: -2000, maxX: 2000, minY: -1000, maxY: 1000 });
    expect(huge.zoom).toBe(0.42);
    expect(huge.pan).toEqual({ x: Math.round(VIEW_W / 2), y: Math.round(VIEW_H / 2) });
  });
});
