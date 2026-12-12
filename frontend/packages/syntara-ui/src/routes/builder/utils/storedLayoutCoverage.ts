import { toPositionKey } from '../../../utils/triggerNodeIds'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'

import { filterRealNodes } from './filterHelpers'

/**
 * True when every real canvas node has a matching entry in the position map.
 *
 * Trigger nodes use display ids on the canvas (`trigger-0`) while `nodePositions`
 * keys use definition ids via {@link toPositionKey}; callers must pass `triggers`
 * from the same `currentWorkflow` snapshot as `nodePositions` (as
 * `loadWorkflowWithEdges` does). If `triggers` is empty or out of sync, trigger
 * lookups fall back to display ids and definition-keyed positions will not match.
 */
export function nodesHaveCompleteStoredPositions(
  nodes: NodeType[],
  nodePositions: Record<string, { x: number; y: number }>,
  triggers: Array<{ id: string }>
): boolean {
  if (Object.keys(nodePositions).length === 0) return false
  const nodesNeedingPositions = filterRealNodes(nodes)
  if (nodesNeedingPositions.length === 0) return false
  return nodesNeedingPositions.every((node) => nodePositions[toPositionKey(node.id, triggers)] != null)
}
