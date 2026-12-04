import { describe, expect, it } from 'vitest';
import type { Edge as RFEdge, Node as RFNode } from '@xyflow/react';
import { applyGraphThemePreset } from '@/utils/graphColorHelper';

function node(id: string, title: string, color: string, type: RFNode['type'] = 'concept', extra: Record<string, unknown> = {}): RFNode {
  return { id, position: { x: 0, y: 0 }, type, data: { title, color, fontSize: 'md', ...extra } };
}

describe('applyGraphThemePreset', () => {
  it('colors each top-level branch consistently and leaves image/sticky nodes unchanged', () => {
    const nodes = [
      node('root', 'Root', '#000000'),
      node('branch-a', 'A', '#000000'),
      node('leaf-a', 'A1', '#000000'),
      node('branch-b', 'B', '#000000'),
      node('leaf-b', 'B1', '#000000'),
      node('sticky', 'Note', '#fef08a', 'sticky'),
      node('image', 'Slide', '#ffffff', 'image'),
    ];
    const edges: RFEdge[] = [
      { id: 'e1', source: 'root', target: 'branch-a' },
      { id: 'e2', source: 'branch-a', target: 'leaf-a' },
      { id: 'e3', source: 'root', target: 'branch-b' },
      { id: 'e4', source: 'branch-b', target: 'leaf-b' },
    ];
    const result = applyGraphThemePreset(nodes, edges, 'emerald');
    expect(result.find((item) => item.id === 'branch-a')?.data.color)
      .toBe(result.find((item) => item.id === 'leaf-a')?.data.color);
    expect(result.find((item) => item.id === 'branch-b')?.data.color)
      .toBe(result.find((item) => item.id === 'leaf-b')?.data.color);
    expect(result.find((item) => item.id === 'branch-a')?.data.color)
      .not.toBe(result.find((item) => item.id === 'branch-b')?.data.color);
    expect(result.find((item) => item.id === 'sticky')?.data.color).toBe('#fef08a');
    expect(result.find((item) => item.id === 'image')?.data.color).toBe('#ffffff');
  });
});
