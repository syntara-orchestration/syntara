/**
 * Inserts an embedded (design-time copied) subgraph into the current workflow as a
 * single undoable operation.
 *
 * The caller computes the copy with copyWorkflowGraph() (so the confirmation dialog can
 * preview counts, excluded triggers, resource references and sub-workflow references first);
 * this hook performs the atomic store insertion. Ordinary copied steps execute as parent
 * steps; a copied sub_workflow step keeps its reference and runs the referenced workflow as a
 * child (Used-By applies). No reference to the source workflow is introduced.
 */
import { useCallback } from 'react'

import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { useWorkflowStoreActions } from '../../stores/workflowStoreSelectors'

import type { CopyWorkflowGraphResult } from './utils/embed/copyWorkflowGraph'

/** Card width (px); mirrors the builder's default node width, used only to clear existing nodes. */
const NODE_WIDTH = 300
/** Gap between the farthest-right existing node and the embedded block. */
const PLACEMENT_GAP = 120
/** Vertical pitch for a copied node the source never positioned (rare; keeps it from stacking). */
const FALLBACK_PITCH = 340

/**
 * Place the copied block so it reproduces the SOURCE workflow's exact relative layout — the same
 * coordinates the steps had in the parent — translated as one rigid block to sit clear of the
 * existing nodes (to the right, top-aligned) and off the (0,0) "unplaced" sentinel.
 *
 * Preserving the source coordinates (rather than re-laying the block out) is deliberate: the
 * embedded copy should look exactly like the steps did in the parent, including a condition's
 * branches and any manual arrangement. Every node is shifted by the same (dx, dy), so relative
 * distances — and therefore the whole shape — are untouched. A copied node the source never
 * positioned is stacked below the block so it stays visible and never overlaps the rest.
 */
function placePreservingSourceCoords(
  copiedIds: string[],
  sourcePositions: Record<string, { x: number; y: number }>,
  existing: Record<string, { x: number; y: number }>
): Record<string, { x: number; y: number }> {
  if (copiedIds.length === 0) return {}

  const positioned = copiedIds.filter((id) => sourcePositions[id])
  const unpositioned = copiedIds.filter((id) => !sourcePositions[id])

  // Existing nodes not yet in nodePositions render at (0,0) — useNodePositioning's "unplaced"
  // sentinel — so anchor the occupied region on the origin too. This clears those unpositioned
  // nodes AND guarantees the block never lands on (0,0) itself (baseX is always >= NODE_WIDTH +
  // PLACEMENT_GAP > 0), which useNodePositioning would otherwise yank to the viewport.
  const existingVals = [...Object.values(existing), { x: 0, y: 0 }]
  const baseX = Math.max(...existingVals.map((p) => p.x)) + NODE_WIDTH + PLACEMENT_GAP
  const baseY = Math.min(...existingVals.map((p) => p.y))

  // Normalize the source block to its own top-left, then translate it rigidly to (baseX, baseY) so
  // relative distances (the parent's shape) are preserved exactly.
  const srcMinX = positioned.length > 0 ? Math.min(...positioned.map((id) => sourcePositions[id].x)) : 0
  const srcMinY = positioned.length > 0 ? Math.min(...positioned.map((id) => sourcePositions[id].y)) : 0

  const placed: Record<string, { x: number; y: number }> = {}
  for (const id of positioned) {
    placed[id] = {
      x: baseX + (sourcePositions[id].x - srcMinX),
      y: baseY + (sourcePositions[id].y - srcMinY),
    }
  }

  // Any node the source never positioned: stack it below the preserved block so it stays visible.
  let blockMaxY = baseY
  for (const p of Object.values(placed)) blockMaxY = Math.max(blockMaxY, p.y)
  unpositioned.forEach((id, i) => {
    placed[id] = { x: baseX, y: blockMaxY + (i + 1) * FALLBACK_PITCH }
  })

  return placed
}

export function useEmbedWorkflow() {
  const { batchAddActivitiesAndEdges } = useWorkflowStoreActions()

  const insertEmbeddedGraph = useCallback(
    (result: CopyWorkflowGraphResult) => {
      const { edges, nodePositions } = useWorkflowStore.getState()
      // Atomic: append copied activities and merge their edges in one transaction
      // (single undo entry via the store's temporal batch). batchAddActivitiesAndEdges
      // replaces the edges array, so we pass existing + new.
      batchAddActivitiesAndEdges({
        activities: result.activities,
        edges: [...edges, ...result.edges],
      })
      // Preserve the source coordinates, shifted clear of existing nodes, folded into the same
      // undo entry so insert + placement are one undoable step.
      const copiedIds = result.activities.map((a) => a.id)
      const positions = placePreservingSourceCoords(copiedIds, result.positions, nodePositions)
      useWorkflowStore.getState().updateNodePositions(positions, { skipTracking: true })
    },
    [batchAddActivitiesAndEdges]
  )

  return { insertEmbeddedGraph }
}
