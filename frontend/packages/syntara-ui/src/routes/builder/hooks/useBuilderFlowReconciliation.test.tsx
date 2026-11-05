import { renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { EdgeType } from '../utils/workflowToGraph'

import { useBuilderFlowReconciliation } from './useBuilderFlowReconciliation'

const setStoredEdges = vi.hoisted(() => vi.fn())
vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStoreActions: () => ({ setEdges: setStoredEdges }),
  useWorkflowStore: { getState: () => ({ currentWorkflow: null }) },
}))

const initialEdges: EdgeType[] = []
const initialNode = { id: 'task', type: 'script', position: { x: 10, y: 20 }, data: { name: 'Before' } } as NodeType

describe('useBuilderFlowReconciliation', () => {
  it('updates node data without losing the existing position', async () => {
    const { result, rerender } = renderHook(
      ({ sourceNodes }: { sourceNodes: NodeType[] }) => {
        const [nodes, setNodes] = useState(sourceNodes)
        const [edges, setEdges] = useState<EdgeType[]>([])
        useBuilderFlowReconciliation({
          initialNodes: sourceNodes,
          initialEdges,
          edges,
          isInitialized: true,
          isActiveExecution: false,
          setNodes,
          setEdges,
          workflowVersion: 1,
        })
        return nodes
      },
      { initialProps: { sourceNodes: [initialNode] } }
    )

    rerender({ sourceNodes: [{ ...initialNode, position: { x: 0, y: 0 }, data: { name: 'After' } }] })
    await waitFor(() =>
      expect(result.current[0]).toMatchObject({ position: { x: 10, y: 20 }, data: { name: 'After' } })
    )
  })
})
