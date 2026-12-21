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
  edges: Array<{ id: string; source: string; target: string }> = [],
  positions: Record<string, { x: number; y: number }> = {}
): CopyWorkflowGraphResult =>
  ({
    activities: activityIds.map((id) => ({ id })),
    edges,
    positions,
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

  it('appends the copied activities and merges their edges in one transaction', () => {
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(
      makeResult(['c1', 'c2'], [{ id: 'e1', source: 'c1', target: 'c2' }], {
        c1: { x: 0, y: 0 },
        c2: { x: 300, y: 0 },
      })
    )
    expect(batchAddActivitiesAndEdges).toHaveBeenCalledWith({
      activities: [{ id: 'c1' }, { id: 'c2' }],
      edges: [{ id: 'e0' }, { id: 'e1', source: 'c1', target: 'c2' }],
    })
  })

  it('reproduces the source relative layout, shifted clear of existing nodes', () => {
    storeState.nodePositions = { a: { x: 0, y: 0 }, b: { x: 100, y: 50 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    // Source block: s1 top-left, s2/s3 one rank right with s2 above s3 (a condition-like branch).
    result.current.insertEmbeddedGraph(
      makeResult(['s1', 's2', 's3'], [], {
        s1: { x: 1000, y: 200 },
        s2: { x: 1400, y: 100 },
        s3: { x: 1400, y: 400 },
      })
    )
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>

    // baseX = maxExistingX(100) + NODE_WIDTH(300) + GAP(120) = 520 ; baseY = min(existing, origin) = 0.
    // Source top-left = (1000, 100); every node is translated by the same delta, so the shape is kept.
    expect(placed.s1).toEqual({ x: 520, y: 100 })
    expect(placed.s2).toEqual({ x: 920, y: 0 })
    expect(placed.s3).toEqual({ x: 920, y: 300 })
    // Relative offsets are identical to the source (rigid translation).
    expect(placed.s2.x - placed.s1.x).toBe(1400 - 1000)
    expect(placed.s3.y - placed.s2.y).toBe(400 - 100)
  })

  it('anchors the block off the origin on an empty canvas', () => {
    storeState.nodePositions = {}
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(makeResult(['s1', 's2'], [], { s1: { x: 50, y: 50 }, s2: { x: 350, y: 50 } }))
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    // Origin is reserved, so baseX = max(0) + 300 + 120 = 420; source top-left = (50, 50).
    expect(placed.s1).toEqual({ x: 420, y: 0 })
    expect(placed.s2).toEqual({ x: 720, y: 0 })
    expect(placed.s2.x - placed.s1.x).toBe(300)
  })

  it('clears existing nodes and never places a node on the (0,0) sentinel', () => {
    // Every existing node is off to the left (negative X). The origin is still reserved because an
    // unpositioned activity/trigger renders at (0,0), so the block anchors at baseX = max(x, 0) + 420.
    storeState.nodePositions = { a: { x: -900, y: -200 }, b: { x: -500, y: -40 } }
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(makeResult(['s1'], [], { s1: { x: 10, y: 10 } }))
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    expect(placed.s1).toEqual({ x: 420, y: -200 })
    expect(placed.s1.x === 0 && placed.s1.y === 0).toBe(false)
  })

  it("keeps a branch's true step above its false step, as in the source (DEF-003)", () => {
    // A condition whose TRUE target sits above its FALSE target in the source. The activities are
    // listed false-first on purpose: order must follow the source coordinates, not the array order,
    // so the embedded copy keeps the original arrangement and the true/false edges do not cross.
    storeState.nodePositions = {}
    const { result } = renderHook(() => useEmbedWorkflow())
    result.current.insertEmbeddedGraph(
      makeResult(
        ['cond', 'falseTarget', 'trueTarget'],
        [
          { id: 'e1', source: 'cond', target: 'trueTarget' },
          { id: 'e2', source: 'cond', target: 'falseTarget' },
        ],
        {
          cond: { x: 0, y: 100 },
          trueTarget: { x: 400, y: 0 }, // above in the source
          falseTarget: { x: 400, y: 260 }, // below in the source
        }
      )
    )
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    expect(placed.trueTarget.x).toBe(placed.falseTarget.x)
    expect(placed.trueTarget.y).toBeLessThan(placed.falseTarget.y)
  })

  it('stacks a source-unpositioned copied node below the preserved block without overlap', () => {
    storeState.nodePositions = {}
    const { result } = renderHook(() => useEmbedWorkflow())
    // 'orphan' has no source position (the source never positioned it).
    result.current.insertEmbeddedGraph(
      makeResult(['s1', 's2', 'orphan'], [], { s1: { x: 0, y: 0 }, s2: { x: 0, y: 200 } })
    )
    const placed = updateNodePositions.mock.calls[0][0] as Record<string, { x: number; y: number }>
    expect(Object.keys(placed).sort()).toEqual(['orphan', 's1', 's2'])
    const lowestPositionedY = Math.max(placed.s1.y, placed.s2.y)
    expect(placed.orphan.y).toBeGreaterThan(lowestPositionedY)
    expect(placed.orphan.x).toBeGreaterThan(0)
  })
})
