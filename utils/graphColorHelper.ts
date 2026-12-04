import type { Edge as RFEdge, Node as RFNode } from '@xyflow/react';
import { type GraphThemePresetId } from '@/types/graphTypes';
import { getGraphThemePreset } from '@/constants/graphThemes';

/** Apply a complete preset while keeping each top-level branch visually coherent. */
export function applyGraphThemePreset(
  nodes: RFNode[],
  edges: RFEdge[],
  presetId: GraphThemePresetId,
): RFNode[] {
  if (nodes.length === 0) return [];
  const conceptNodes = nodes.filter((node) => node.type !== 'sticky' && node.type !== 'image');
  if (conceptNodes.length === 0) return nodes;

  const conceptIds = new Set(conceptNodes.map((node) => node.id));
  const outgoing = new Map(conceptNodes.map((node) => [node.id, [] as string[]]));
  const inDegree = new Map(conceptNodes.map((node) => [node.id, 0]));
  for (const edge of edges) {
    if (edge.source === edge.target || !conceptIds.has(edge.source) || !conceptIds.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
  }

  const root = conceptNodes
    .filter((node) => (inDegree.get(node.id) ?? 0) === 0)
    .sort((left, right) => (outgoing.get(right.id)?.length ?? 0) - (outgoing.get(left.id)?.length ?? 0))[0]
    ?? conceptNodes[0];
  const preset = getGraphThemePreset(presetId);
  const assigned = new Map<string, string>([[root.id, preset.colors[0]]]);
  const rootChildren = outgoing.get(root.id) ?? [];
  const queue: Array<{ id: string; color: string }> = rootChildren.map((id, index) => ({
    id,
    color: preset.colors[(index % (preset.colors.length - 1)) + 1],
  }));
  let queueIndex = 0;
  while (queueIndex < queue.length) {
    const current = queue[queueIndex];
    queueIndex += 1;
    if (assigned.has(current.id)) continue;
    assigned.set(current.id, current.color);
    for (const child of outgoing.get(current.id) ?? []) {
      if (!assigned.has(child)) queue.push({ id: child, color: current.color });
    }
  }

  let fallbackIndex = 1;
  return nodes.map((node) => {
    if (node.type === 'sticky' || node.type === 'image') return node;
    const color = assigned.get(node.id) ?? preset.colors[(fallbackIndex++ % (preset.colors.length - 1)) + 1];
    return { ...node, data: { ...node.data, color, customColor: false } };
  });
}
