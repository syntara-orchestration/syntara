import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useEmbedWorkflow } from './useEmbedWorkflow'
import type { CopyWorkflowGraphResult } from './utils/embed/copyWorkflowGraph'

const batchAddActivitiesAndEdges = vi.fn()
const updateNodePositions = vi.fn()
let storeState: {
  edges: unknown[]
  nodePositions: Record<string, { x: number; y: number }>
  updateNodePositions: typeof updateNodePositions
}

vi.mock('../../stores/useWorkflowStore', () => ({ useWorkflowStore: { getState: () => storeState } }))
vi.mock('../../stores/workflowStoreSelectors', () => ({
  useWorkflowStoreActions: () => ({ batchAddActivitiesAndEdges }),
}))

const makeResult = (
  activityIds: string[],
  edges: Array<{ id: string; source: string; target: string }> = []
): CopyWorkflowGraphResult =>
  ({
    activities: activityIds.map((id) => ({ id })),
    edges,
    positions: {},
    idMap: new Map(),
    droppedEdgeCount: 0,
    resourceReferenceNodes: [],
    subWorkflowNodes: [],
    danglingExpressionRefs: [],
  }) as unknown as CopyWorkflowGraphResult

describe('useEmbedWorkflow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    storeState = { edges: [{ id: 'e0' }], nodePositions: {}, updateNodePositions }
  })

  it('lays the copied graph out as a left-to-right flow, clear of existing nodes', () => {
    storeState.nodePositions = { a: { x: 0, y: 0 }, b: { x: 100, y: 50 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(makeResult(['c1', 'c2'], [{ id: 'e1', source: 'c1', target: 'c2' }]))

    // baseX = existingMaxX(100) + NODE_WIDTH(300) + GAP(120) = 520 ; baseY = existingMinY(0).
    // c1 is rank 0, c2 rank 1 => c2.x = 520 + (NODE_WIDTH 300 + RANK_GAP 120) = 940, same row.
    expect(updateNodePositions).toHaveBeenCalledWith(
      { c1: { x: 520, y: 0 }, c2: { x: 940, y: 0 } },
      { skipTracking: true }
    )
    expect(batchAddActivitiesAndEdges).toHaveBeenCalledWith({
      activities: [{ id: 'c1' }, { id: 'c2' }],
      edges: [{ id: 'e0' }, { id: 'e1', source: 'c1', target: 'c2' }],
    })
  })

  it('lays out from the origin when the canvas has no existing nodes', () => {
    storeState.nodePositions = {}
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(makeResult(['c1']))
    // Anchored off the origin (baseX = NODE_WIDTH + PLACEMENT_GAP) so useNodePositioning doesn't
    // treat the copied step as unplaced and yank it out of the block.
    expect(updateNodePositions).toHaveBeenCalledWith({ c1: { x: 420, y: 0 } }, { skipTracking: true })
  })

  it('stacks sibling (same-rank) copied nodes without overlap, clear of existing nodes', () => {
    storeState.nodePositions = { a: { x: 0, y: 0 }, b: { x: 200, y: 0 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    // Three nodes with no internal edges => all rank 0, stacked vertically.
    result.current.insertEmbeddedGraph(makeResult(['n1', 'n2', 'n3']))

    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    expect(Object.keys(placed).sort()).toEqual(['n1', 'n2', 'n3'])
    const pts = Object.values(placed)
    // Distinct points (no stacking bug), all sharing the first rank's x clear of existing width.
    expect(new Set(pts.map((p) => `${p.x},${p.y}`)).size).toBe(3)
    expect(pts.every((p) => p.x === 200 + 300 + 120)).toBe(true)
    // Vertical pitch must clear an expanded card (header + parameters) so stacked
    // siblings never overlap; guards against regressing to the collapsed-height pitch.
    const ys = pts.map((p) => p.y).sort((m, n) => m - n)
    expect(ys[1] - ys[0]).toBeGreaterThanOrEqual(300)
    expect(ys[2] - ys[1]).toBeGreaterThanOrEqual(300)
  })

  it('reserves the origin so the block clears existing nodes placed at negative coordinates', () => {
    // Every existing node is positioned off to the left (negative X). The origin (0,0) is still
    // reserved because an unpositioned activity or trigger renders there (useNodePositioning's
    // "unplaced" sentinel), so the block anchors at baseX = max(existingX, 0) + NODE_WIDTH + GAP =
    // 420 rather than snug to the right of the negative nodes. baseY tracks the top-most row.
    storeState.nodePositions = { a: { x: -900, y: -200 }, b: { x: -500, y: -40 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(makeResult(['c1']))
    expect(updateNodePositions).toHaveBeenCalledWith({ c1: { x: 420, y: -200 } }, { skipTracking: true })
  })

  it('keeps every copied node — not just the first — off the (0,0) unplaced sentinel', () => {
    // Existing coords mix the origin itself and negatives. A multi-rank, multi-row copied graph must
    // never place ANY node at (0,0), which useNodePositioning would otherwise yank out of the block.
    // baseX is guaranteed >= NODE_WIDTH + GAP (420) > 0, so x > 0 for every rank and row.
    storeState.nodePositions = { a: { x: 0, y: 0 }, b: { x: -300, y: -300 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(
      makeResult(
        ['c1', 'c2', 'c3', 'c4'],
        [
          { id: 'e1', source: 'c1', target: 'c2' },
          { id: 'e2', source: 'c1', target: 'c3' },
          { id: 'e3', source: 'c2', target: 'c4' },
        ]
      )
    )
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    expect(Object.keys(placed)).toHaveLength(4)
    expect(Object.values(placed).every((pt) => !(pt.x === 0 && pt.y === 0))).toBe(true)
    expect(Object.values(placed).every((pt) => pt.x > 0)).toBe(true)
  })

  it('preserves the copied graph\u2019s relative layout regardless of where the block is anchored', () => {
    // Branch: c1 -> c2, c1 -> c3, c2 -> c4. Ranks: c1=0, c2=1, c3=1, c4=2. The inter-node offsets
    // (rank spacing on X, sibling pitch on Y) must be identical on an empty canvas and when placed
    // clear of existing nodes; only the shared anchor shifts.
    const graph = makeResult(
      ['c1', 'c2', 'c3', 'c4'],
      [
        { id: 'e1', source: 'c1', target: 'c2' },
        { id: 'e2', source: 'c1', target: 'c3' },
        { id: 'e3', source: 'c2', target: 'c4' },
      ]
    )

    storeState.nodePositions = {}
    const { result: onEmptyCanvas } = renderHook(() => useEmbedWorkflow())
    onEmptyCanvas.current.insertEmbeddedGraph(graph)
    const onEmpty = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>

    vi.clearAllMocks()
    storeState.nodePositions = { a: { x: 640, y: 80 } }
    const { result: clearOfExisting } = renderHook(() => useEmbedWorkflow())
    clearOfExisting.current.insertEmbeddedGraph(graph)
    const onClear = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>

    for (const layout of [onEmpty, onClear]) {
      expect(layout.c2.x - layout.c1.x).toBe(300 + 120) // one rank: NODE_WIDTH + RANK_GAP
      expect(layout.c3.x).toBe(layout.c2.x) // c2 and c3 share rank 1
      expect(layout.c4.x - layout.c2.x).toBe(300 + 120) // rank 2
      expect(layout.c3.y - layout.c2.y).toBe(340) // SIBLING_PITCH between same-rank siblings
      expect(layout.c1.y).toBe(layout.c2.y) // rank-0 and first rank-1 row share the top row
    }
    // Only the shared anchor differs: empty baseX = 420; clear baseX = 640 + 420 = 1060.
    expect(onClear.c1.x - onEmpty.c1.x).toBe(640)
  })
})
