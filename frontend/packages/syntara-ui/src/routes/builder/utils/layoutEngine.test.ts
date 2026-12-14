import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { NodeType } from '../../workflows/canvas/nodes/NodeType'

import { getLayoutedElements } from './layoutEngine'
import type { EdgeType } from './workflowToGraph'

// Create mocks that can be accessed in tests
const mockSetGraph = vi.fn()
const mockSetEdge = vi.fn()
const mockSetNode = vi.fn()
const mockNode = vi.fn()

vi.mock('@dagrejs/dagre', () => {
  // Create a proper mock class for Graph
  const MockGraph = function (this: Record<string, unknown>) {
    this.setDefaultEdgeLabel = vi.fn().mockReturnThis()
    this.setGraph = mockSetGraph
    this.setEdge = mockSetEdge
    this.setNode = mockSetNode
    this.node = mockNode
    return this
  }

  return {
    default: {
      graphlib: {
        Graph: MockGraph,
      },
      layout: vi.fn(),
    },
  }
})

describe('layoutEngine', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Default mock for node positions
    mockNode.mockImplementation(() => ({
      x: 100,
      y: 100,
    }))
  })

  describe('getLayoutedElements', () => {
    it('returns layouted nodes and edges', () => {
      const nodes: NodeType[] = [
        { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'trigger-1-task-1', source: 'trigger-1', target: 'task-1', type: 'default' },
      ] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      expect(result.nodes).toHaveLength(2)
      expect(result.edges).toHaveLength(1)
      expect(mockSetGraph).toHaveBeenCalledWith({ rankdir: 'TB', ranksep: 120, nodesep: 90, ranker: 'network-simplex' })
    })

    it('filters out placeholder nodes from layout', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        {
          id: 'placeholder-1',
          type: 'placeholder',
          position: { x: 0, y: 0 },
          measured: { width: 50, height: 50 },
          data: {},
        },
      ] as NodeType[]

      const edges: EdgeType[] = [] as EdgeType[]

      getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Placeholder should not be added to the graph
      expect(mockSetNode).toHaveBeenCalledTimes(1)
      expect(mockSetNode).toHaveBeenCalledWith('task-1', expect.any(Object))
    })

    it('filters out button edges from layout', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        { id: 'task-2', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'task-1-task-2', source: 'task-1', target: 'task-2', type: 'default' },
        { id: 'button-task-2', source: 'task-2', target: 'placeholder-1', type: 'buttonEdge' },
      ] as EdgeType[]

      getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Only real edge should be added (with empty edge config since no special handles)
      expect(mockSetEdge).toHaveBeenCalledTimes(1)
      expect(mockSetEdge).toHaveBeenCalledWith('task-1', 'task-2', {})
    })

    it('excludes loop-back edges from layout', () => {
      const nodes: NodeType[] = [
        { id: 'loop-1', type: 'loop', position: { x: 0, y: 0 }, measured: { width: 300, height: 100 }, data: {} },
        { id: 'task-in-loop', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'loop-1-task', source: 'loop-1', target: 'task-in-loop', sourceHandle: 'loop', type: 'loopOutgoing' },
        { id: 'task-loop-1', source: 'task-in-loop', target: 'loop-1', targetHandle: 'end', type: 'loopBack' },
      ] as EdgeType[]

      getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Loop-back edge (targetHandle: 'end') should not be added
      // Loop edge (sourceHandle: 'loop') gets weight 1
      expect(mockSetEdge).toHaveBeenCalledTimes(1)
      expect(mockSetEdge).toHaveBeenCalledWith('loop-1', 'task-in-loop', { weight: 1 })
    })

    it('preserves placeholder nodes position', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 50, y: 50 }, measured: { width: 200, height: 80 }, data: {} },
        {
          id: 'placeholder-1',
          type: 'placeholder',
          position: { x: 100, y: 200 },
          measured: { width: 50, height: 50 },
          data: {},
        },
      ] as NodeType[]

      const edges: EdgeType[] = [] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      const placeholderNode = result.nodes.find((n) => n.id === 'placeholder-1')
      // Placeholder should keep its original position
      expect(placeholderNode?.position).toEqual({ x: 100, y: 200 })
    })

    it('adds markerEnd to all edges', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        { id: 'task-2', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'task-1-task-2', source: 'task-1', target: 'task-2', type: 'default' },
      ] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      expect(result.edges[0].markerEnd).toEqual({ type: 'arrowclosed' })
    })

    it('handles LR direction', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [] as EdgeType[]

      getLayoutedElements(nodes, edges, { direction: 'LR' })

      expect(mockSetGraph).toHaveBeenCalledWith({ rankdir: 'LR', ranksep: 120, nodesep: 90, ranker: 'network-simplex' })
    })

    it('handles nodes without measured dimensions', () => {
      const nodes: NodeType[] = [{ id: 'task-1', type: 'task', position: { x: 0, y: 0 }, data: {} }] as NodeType[]

      const edges: EdgeType[] = [] as EdgeType[]

      // Should not throw
      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      expect(result.nodes).toHaveLength(1)
    })

    it('identifies loop body nodes correctly', () => {
      mockNode.mockImplementation((id: string) => {
        if (id === 'loop-1') return { x: 100, y: 100 }
        if (id === 'task-in-loop') return { x: 200, y: 100 }
        return { x: 0, y: 0 }
      })

      const nodes: NodeType[] = [
        { id: 'loop-1', type: 'loop', position: { x: 0, y: 0 }, measured: { width: 300, height: 100 }, data: {} },
        { id: 'task-in-loop', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'loop-1-task', source: 'loop-1', target: 'task-in-loop', sourceHandle: 'loop', type: 'loopOutgoing' },
        { id: 'task-loop-1', source: 'task-in-loop', target: 'loop-1', targetHandle: 'end', type: 'loopBack' },
      ] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Loop body node should have special className
      const loopBodyNode = result.nodes.find((n) => n.id === 'task-in-loop')
      expect(loopBodyNode?.className).toBe('min-w-[300px]')
    })

    it('handles empty nodes array', () => {
      const result = getLayoutedElements([], [], { direction: 'TB' })

      expect(result.nodes).toEqual([])
      expect(result.edges).toEqual([])
    })

    it('handles empty edges array', () => {
      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const result = getLayoutedElements(nodes, [], { direction: 'TB' })

      expect(result.nodes).toHaveLength(1)
      expect(result.edges).toEqual([])
    })

    it('calculates correct node positions based on Dagre output', () => {
      mockNode.mockImplementation((id: string) => {
        if (id === 'task-1') return { x: 150, y: 100 }
        if (id === 'task-2') return { x: 150, y: 250 }
        return { x: 0, y: 0 }
      })

      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        { id: 'task-2', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'task-1-task-2', source: 'task-1', target: 'task-2', type: 'default' },
      ] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Position should be Dagre position minus half the node dimensions
      const task1 = result.nodes.find((n) => n.id === 'task-1')
      expect(task1?.position.x).toBe(150 - 100) // 150 - (200/2)
      expect(task1?.position.y).toBe(100 - 40) // 100 - (80/2)

      const task2 = result.nodes.find((n) => n.id === 'task-2')
      expect(task2?.position.x).toBe(150 - 100)
      expect(task2?.position.y).toBe(250 - 40)
    })

    it('re-anchors placeholder nodes to their relaid-out source node', () => {
      mockNode.mockImplementation((id: string) => {
        if (id === 'approval-1') return { x: 400, y: 200 }
        return { x: 0, y: 0 }
      })

      const nodes: NodeType[] = [
        {
          id: 'approval-1',
          type: 'approval',
          position: { x: 0, y: 0 },
          measured: { width: 300, height: 210 },
          data: {},
        },
        // Stale placeholder: created when the node sat 200px to the left, and inside the
        // 300px-wide node (over its header Edit control) under the old +200px rule.
        {
          id: 'placeholder-approval-1-rejected',
          type: 'placeholder',
          position: { x: 200, y: 30 },
          data: {},
        },
        {
          id: 'placeholder-approval-1',
          type: 'placeholder',
          position: { x: 200, y: 0 },
          data: {},
        },
      ] as unknown as NodeType[]

      const result = getLayoutedElements(nodes, [], { direction: 'LR' })

      const approval = result.nodes.find((n) => n.id === 'approval-1')
      expect(approval?.position).toEqual({ x: 400 - 150, y: 200 - 105 })

      // Each placeholder follows its source node, past its right edge (300px, not the
      // old fixed 200px) at the branch handle's height.
      const rejected = result.nodes.find((n) => n.id === 'placeholder-approval-1-rejected')
      expect(rejected?.position).toEqual({ x: 400 - 150 + 300, y: 200 - 105 + 30 })

      const plain = result.nodes.find((n) => n.id === 'placeholder-approval-1')
      expect(plain?.position).toEqual({ x: 400 - 150 + 300, y: 200 - 105 })
    })

    it('keeps an unanchored placeholder where it was', () => {
      mockNode.mockImplementation(() => ({
        x: 100,
        y: 100,
      }))

      const nodes: NodeType[] = [
        { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        {
          id: 'placeholder-switch-1-case_2',
          type: 'placeholder',
          position: { x: 999, y: 42 },
          data: {},
        },
      ] as NodeType[]

      const result = getLayoutedElements(nodes, [], { direction: 'TB' })

      // A switch case port has no static handle offset, so the placeholder keeps its position.
      const placeholder = result.nodes.find((n) => n.id === 'placeholder-switch-1-case_2')
      expect(placeholder?.position).toEqual({ x: 999, y: 42 })
    })

    it('positions multiple nodes in loop body', () => {
      mockNode.mockImplementation((id: string) => {
        if (id === 'loop-1') return { x: 100, y: 100 }
        if (id === 'task-1-in-loop') return { x: 250, y: 100 }
        if (id === 'task-2-in-loop') return { x: 400, y: 100 }
        return { x: 0, y: 0 }
      })

      const nodes: NodeType[] = [
        { id: 'loop-1', type: 'loop', position: { x: 0, y: 0 }, measured: { width: 300, height: 100 }, data: {} },
        {
          id: 'task-1-in-loop',
          type: 'task',
          position: { x: 0, y: 0 },
          measured: { width: 200, height: 80 },
          data: {},
        },
        {
          id: 'task-2-in-loop',
          type: 'task',
          position: { x: 0, y: 0 },
          measured: { width: 200, height: 80 },
          data: {},
        },
      ] as NodeType[]

      const edges: EdgeType[] = [
        { id: 'loop-1-task-1', source: 'loop-1', target: 'task-1-in-loop', sourceHandle: 'loop', type: 'loopOutgoing' },
        {
          id: 'task-1-task-2',
          source: 'task-1-in-loop',
          target: 'task-2-in-loop',
          sourceHandle: 'source',
          type: 'default',
        },
        { id: 'task-2-loop-1', source: 'task-2-in-loop', target: 'loop-1', targetHandle: 'end', type: 'loopBack' },
      ] as EdgeType[]

      const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

      // Both loop body nodes should have special className
      const task1 = result.nodes.find((n) => n.id === 'task-1-in-loop')
      const task2 = result.nodes.find((n) => n.id === 'task-2-in-loop')
      expect(task1?.className).toBe('min-w-[300px]')
      expect(task2?.className).toBe('min-w-[300px]')
    })

    describe('branch node ordering', () => {
      it('assigns edge weights for condition nodes (true=2, false=1)', () => {
        const nodes: NodeType[] = [
          {
            id: 'condition-1',
            type: 'condition',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
          { id: 'task-true', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-false', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'condition-1', target: 'task-true', sourceHandle: 'true', type: 'default' },
          { id: 'e2', source: 'condition-1', target: 'task-false', sourceHandle: 'false', type: 'default' },
        ] as EdgeType[]

        getLayoutedElements(nodes, edges, { direction: 'TB' })

        expect(mockSetEdge).toHaveBeenCalledWith('condition-1', 'task-true', { weight: 2 })
        expect(mockSetEdge).toHaveBeenCalledWith('condition-1', 'task-false', { weight: 1 })
      })

      it('assigns edge weights for approval nodes (approved=2, rejected=1)', () => {
        const nodes: NodeType[] = [
          {
            id: 'approval-1',
            type: 'approval',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
          {
            id: 'task-approved',
            type: 'task',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
          {
            id: 'task-rejected',
            type: 'task',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'approval-1', target: 'task-approved', sourceHandle: 'approved', type: 'default' },
          { id: 'e2', source: 'approval-1', target: 'task-rejected', sourceHandle: 'rejected', type: 'default' },
        ] as EdgeType[]

        getLayoutedElements(nodes, edges, { direction: 'TB' })

        expect(mockSetEdge).toHaveBeenCalledWith('approval-1', 'task-approved', { weight: 2 })
        expect(mockSetEdge).toHaveBeenCalledWith('approval-1', 'task-rejected', { weight: 1 })
      })

      it('assigns descending edge weights for switch nodes', () => {
        const nodes: NodeType[] = [
          { id: 'switch-1', type: 'switch', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-case0', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-case1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-case2', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          {
            id: 'task-default',
            type: 'task',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'switch-1', target: 'task-case0', sourceHandle: 'case_0', type: 'default' },
          { id: 'e2', source: 'switch-1', target: 'task-case1', sourceHandle: 'case_1', type: 'default' },
          { id: 'e3', source: 'switch-1', target: 'task-case2', sourceHandle: 'case_2', type: 'default' },
          { id: 'e4', source: 'switch-1', target: 'task-default', sourceHandle: 'default', type: 'default' },
        ] as EdgeType[]

        getLayoutedElements(nodes, edges, { direction: 'TB' })

        expect(mockSetEdge).toHaveBeenCalledWith('switch-1', 'task-case0', { weight: 50 })
        expect(mockSetEdge).toHaveBeenCalledWith('switch-1', 'task-case1', { weight: 49 })
        expect(mockSetEdge).toHaveBeenCalledWith('switch-1', 'task-case2', { weight: 48 })
        expect(mockSetEdge).toHaveBeenCalledWith('switch-1', 'task-default', { weight: 1 })
      })

      it('assigns edge weights for loop nodes (done=2, loop=1)', () => {
        const nodes: NodeType[] = [
          { id: 'loop-1', type: 'loop', position: { x: 0, y: 0 }, measured: { width: 300, height: 100 }, data: {} },
          { id: 'task-done', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-loop', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'loop-1', target: 'task-done', sourceHandle: 'done', type: 'default' },
          { id: 'e2', source: 'loop-1', target: 'task-loop', sourceHandle: 'loop', type: 'default' },
        ] as EdgeType[]

        getLayoutedElements(nodes, edges, { direction: 'TB' })

        expect(mockSetEdge).toHaveBeenCalledWith('loop-1', 'task-done', { weight: 2 })
        expect(mockSetEdge).toHaveBeenCalledWith('loop-1', 'task-loop', { weight: 1 })
      })

      it('corrects vertical order for condition branches when Dagre swaps them', () => {
        mockNode.mockImplementation((id: string) => {
          if (id === 'condition-1') return { x: 100, y: 100 }
          if (id === 'task-true') return { x: 200, y: 300 } // Dagre placed true below false (wrong order)
          if (id === 'task-false') return { x: 200, y: 100 } // Dagre placed false above true (wrong order)
          return { x: 0, y: 0 }
        })

        const nodes: NodeType[] = [
          {
            id: 'condition-1',
            type: 'condition',
            position: { x: 0, y: 0 },
            measured: { width: 200, height: 80 },
            data: {},
          },
          { id: 'task-true', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 100 }, data: {} },
          { id: 'task-false', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 100 }, data: {} },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'condition-1', target: 'task-true', sourceHandle: 'true', type: 'default' },
          { id: 'e2', source: 'condition-1', target: 'task-false', sourceHandle: 'false', type: 'default' },
        ] as EdgeType[]

        const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

        // Positions should be corrected: true should be above false
        const taskTrue = result.nodes.find((n) => n.id === 'task-true')
        const taskFalse = result.nodes.find((n) => n.id === 'task-false')
        expect(taskTrue?.position.y).toBeLessThan(taskFalse?.position.y ?? Infinity)
      })

      it('handles multiple switch paths pointing to the same target', () => {
        mockNode.mockImplementation((id: string) => {
          if (id === 'switch-1') return { x: 100, y: 100 }
          if (id === 'task-shared') return { x: 200, y: 200 }
          return { x: 0, y: 0 }
        })

        const nodes: NodeType[] = [
          { id: 'switch-1', type: 'switch', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-shared', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'switch-1', target: 'task-shared', sourceHandle: 'case_0', type: 'default' },
          { id: 'e2', source: 'switch-1', target: 'task-shared', sourceHandle: 'case_1', type: 'default' },
          { id: 'e3', source: 'switch-1', target: 'task-shared', sourceHandle: 'case_2', type: 'default' },
        ] as EdgeType[]

        const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

        // Should not throw, and shared task should appear only once
        expect(result.nodes.filter((n) => n.id === 'task-shared')).toHaveLength(1)

        // Verify position is correctly calculated (anchored to switch node)
        const sharedTask = result.nodes.find((n) => n.id === 'task-shared')
        // Switch is at y=100, shared task is first target (index 0)
        // y = sourceY + index * spacing - height/2 = 100 + 0 * 120 - 40 = 60
        expect(sharedTask?.position.y).toBe(60)
      })

      it('prevents overlapping when Dagre places targets at same Y', () => {
        mockNode.mockImplementation((id: string) => {
          if (id === 'switch-1') return { x: 100, y: 500 }
          // All targets at same Y (Dagre didn't spread them)
          if (id === 'task-1') return { x: 200, y: 500 }
          if (id === 'task-2') return { x: 200, y: 500 }
          if (id === 'task-3') return { x: 200, y: 500 }
          return { x: 0, y: 0 }
        })

        const nodes: NodeType[] = [
          { id: 'switch-1', type: 'switch', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-1', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-2', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
          { id: 'task-3', type: 'task', position: { x: 0, y: 0 }, measured: { width: 200, height: 80 }, data: {} },
        ] as NodeType[]

        const edges: EdgeType[] = [
          { id: 'e1', source: 'switch-1', target: 'task-1', sourceHandle: 'case_0', type: 'default' },
          { id: 'e2', source: 'switch-1', target: 'task-2', sourceHandle: 'case_1', type: 'default' },
          { id: 'e3', source: 'switch-1', target: 'task-3', sourceHandle: 'case_2', type: 'default' },
        ] as EdgeType[]

        const result = getLayoutedElements(nodes, edges, { direction: 'TB' })

        // Tasks should be centered as a group around switch Y with gaps between
        const task1 = result.nodes.find((n) => n.id === 'task-1')
        const task2 = result.nodes.find((n) => n.id === 'task-2')
        const task3 = result.nodes.find((n) => n.id === 'task-3')

        // Switch at y=500 (center), 3 targets with height=80, gap=20
        // Total height = 3*80 + 2*20 = 280
        // Group starts at 500 - 280/2 = 360
        expect(task1?.position.y).toBe(360) // 360 + 0*(80+20)
        expect(task2?.position.y).toBe(460) // 360 + 1*(80+20)
        expect(task3?.position.y).toBe(560) // 360 + 2*(80+20)

        // Verify no overlap and proper spacing (80px tall + 20px gap = 100px between starts)
        expect(task2!.position.y - task1!.position.y).toBe(100)
        expect(task3!.position.y - task2!.position.y).toBe(100)
      })
    })
  })
})
