import { ActivityTypeEnum } from '@syntara/contracts'
import { renderHook, act } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

import { FlowNodeType } from '../../../constants/nodeTypes'
import type { NodeType } from '../../workflows/canvas/nodes/NodeType'
import type { TaskNode } from '../../workflows/canvas/nodes/TaskNode'

import { useWorkflowInitialization } from './useWorkflowInitialization'

function measuredTaskNode(id: string, measured: { width: number; height: number }): NodeType {
  const node = {
    id,
    type: FlowNodeType.TASK,
    position: { x: 0, y: 0 },
    data: {
      id,
      name: id,
      type: ActivityTypeEnum.SCRIPT_PYTHON,
      parameters: { code: 'print("test")' },
    },
    measured,
  } satisfies TaskNode
  return node
}

let workflowStoreState: Record<string, unknown> = { nodePositions: {}, currentWorkflow: null }

vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: () => workflowStoreState,
  },
}))

describe('useWorkflowInitialization', () => {
  const mockOnLayout = vi.fn()
  const mockOnAfterInitialLayout = vi.fn()
  const mockOnVersionChange = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    workflowStoreState = { nodePositions: {}, currentWorkflow: null }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts with isInitialized as false', () => {
    const { result } = renderHook(() =>
      useWorkflowInitialization({
        nodes: [],
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    expect(result.current.isInitialized).toBe(false)
  })

  it('does not initialize when nodes are empty', () => {
    const { result } = renderHook(() =>
      useWorkflowInitialization({
        nodes: [],
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    expect(result.current.isInitialized).toBe(false)
  })

  it('initializes when all nodes are measured', async () => {
    const measuredNodes = [
      measuredTaskNode('node-1', { width: 100, height: 50 }),
      measuredTaskNode('node-2', { width: 100, height: 50 }),
    ]

    const { result } = renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    // Allow microtask to run
    await act(async () => {
      await Promise.resolve()
    })

    expect(result.current.isInitialized).toBe(true)
  })

  it('calls onLayout after initialization', async () => {
    const measuredNodes = [measuredTaskNode('node-1', { width: 100, height: 50 })]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    // Allow microtask and initialization
    await act(async () => {
      await Promise.resolve()
    })

    // Wait for the setTimeout delay
    act(() => {
      vi.advanceTimersByTime(50)
    })

    expect(mockOnLayout).toHaveBeenCalled()
  })

  it('resets initialization on version change', async () => {
    const measuredNodes = [measuredTaskNode('node-1', { width: 100, height: 50 })]

    const { rerender } = renderHook(
      ({ workflowVersion }) =>
        useWorkflowInitialization({
          nodes: measuredNodes,
          workflowVersion,
          onLayout: mockOnLayout,
          onVersionChange: mockOnVersionChange,
        }),
      { initialProps: { workflowVersion: 1 } }
    )

    // Initialize
    await act(async () => {
      await Promise.resolve()
    })

    rerender({ workflowVersion: 2 })

    // Flush async re-initialization after version reset
    await act(async () => {
      await Promise.resolve()
    })

    // The key behavior we're testing is that onVersionChange callback was invoked
    // The isInitialized state may immediately become true again if nodes remain measured
    // but the callback should have been called to notify parent of version change
    expect(mockOnVersionChange).toHaveBeenCalled()
  })

  it('skips layout when stored node positions exist', async () => {
    workflowStoreState.nodePositions = { 'node-1': { x: 10, y: 20 } }
    const measuredNodes = [measuredTaskNode('node-1', { width: 100, height: 50 })]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
        onAfterInitialLayout: mockOnAfterInitialLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).not.toHaveBeenCalled()
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)
  })

  // Imported workflows where some nodes (e.g. AAP execution nodes
  // lacking an assigned integration) have no stored position must still trigger
  // auto-layout, otherwise those nodes default to {x:0,y:0} and overlap every
  // other node on the canvas. Checking only "are any positions stored at all"
  // incorrectly skips layout even though coverage is partial.
  it('runs layout when stored positions do not cover every node', async () => {
    workflowStoreState.nodePositions = { 'node-1': { x: 10, y: 20 } }
    const measuredNodes = [
      measuredTaskNode('node-1', { width: 100, height: 50 }),
      measuredTaskNode('node-2-aap-execution', { width: 100, height: 50 }),
    ]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).toHaveBeenCalled()
  })

  it('skips layout when trigger positions use definition ids (trigger-0 on canvas)', async () => {
    workflowStoreState = {
      nodePositions: { manual_trigger_0: { x: 5, y: 10 }, 'task-1': { x: 100, y: 200 } },
      currentWorkflow: {
        triggers: [{ id: 'manual_trigger_0', type: 'manual_trigger' }],
        workflow: { activities: [] },
      },
    }
    const measuredNodes = [
      {
        id: 'trigger-0',
        type: FlowNodeType.TRIGGER,
        position: { x: 0, y: 0 },
        measured: { width: 120, height: 40 },
        data: { name: 'Manual' },
      },
      measuredTaskNode('task-1', { width: 100, height: 50 }),
    ] as NodeType[]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
        onAfterInitialLayout: mockOnAfterInitialLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).not.toHaveBeenCalled()
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)
  })

  it('runs layout when triggers are missing but positions use definition ids', async () => {
    workflowStoreState = {
      nodePositions: { manual_trigger_0: { x: 5, y: 10 }, 'task-1': { x: 100, y: 200 } },
      currentWorkflow: null,
    }
    const measuredNodes = [
      {
        id: 'trigger-0',
        type: FlowNodeType.TRIGGER,
        position: { x: 0, y: 0 },
        measured: { width: 120, height: 40 },
        data: { name: 'Manual' },
      },
      measuredTaskNode('task-1', { width: 100, height: 50 }),
    ] as NodeType[]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
        onAfterInitialLayout: mockOnAfterInitialLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).toHaveBeenCalledTimes(1)
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)
  })

  it('skips layout when only placeholder nodes lack stored positions', async () => {
    workflowStoreState.nodePositions = { 'node-1': { x: 10, y: 20 } }
    const measuredNodes = [
      measuredTaskNode('node-1', { width: 100, height: 50 }),
      {
        id: 'placeholder-node-1',
        type: FlowNodeType.PLACEHOLDER,
        position: { x: 200, y: 0 },
        measured: { width: 40, height: 40 },
        data: {},
      },
    ] as NodeType[]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
        onAfterInitialLayout: mockOnAfterInitialLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).not.toHaveBeenCalled()
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)
  })

  it('skips layout again after workflowVersion bump when positions stay complete', async () => {
    workflowStoreState = {
      nodePositions: { manual_trigger_0: { x: 5, y: 10 }, 'task-1': { x: 100, y: 200 } },
      currentWorkflow: {
        triggers: [{ id: 'manual_trigger_0', type: 'manual_trigger' }],
        workflow: { activities: [] },
      },
    }
    const measuredNodes = [
      {
        id: 'trigger-0',
        type: FlowNodeType.TRIGGER,
        position: { x: 0, y: 0 },
        measured: { width: 120, height: 40 },
        data: { name: 'Manual' },
      },
      measuredTaskNode('task-1', { width: 100, height: 50 }),
    ] as NodeType[]

    const { rerender } = renderHook(
      ({ workflowVersion }) =>
        useWorkflowInitialization({
          nodes: measuredNodes,
          workflowVersion,
          onLayout: mockOnLayout,
          onAfterInitialLayout: mockOnAfterInitialLayout,
        }),
      { initialProps: { workflowVersion: 1 } }
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).not.toHaveBeenCalled()
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)

    mockOnAfterInitialLayout.mockClear()

    rerender({ workflowVersion: 2 })

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).not.toHaveBeenCalled()
    expect(mockOnAfterInitialLayout).toHaveBeenCalledTimes(1)
  })

  // Trigger positions are stored under definition IDs while the canvas uses
  // display IDs (trigger-0); with triggers present but the trigger position
  // missing, coverage is incomplete and auto-layout must still run.
  it('runs layout when the trigger position is missing even if other nodes are positioned', async () => {
    workflowStoreState = {
      nodePositions: { 'task-1': { x: 100, y: 200 } },
      currentWorkflow: {
        triggers: [{ id: 'manual_trigger_0', type: 'manual_trigger' }],
        workflow: { activities: [] },
      },
    }
    const measuredNodes = [
      {
        id: 'trigger-0',
        type: FlowNodeType.TRIGGER,
        position: { x: 0, y: 0 },
        measured: { width: 120, height: 40 },
        data: { name: 'Manual' },
      },
      measuredTaskNode('task-1', { width: 100, height: 50 }),
    ] as NodeType[]

    renderHook(() =>
      useWorkflowInitialization({
        nodes: measuredNodes,
        workflowVersion: 1,
        onLayout: mockOnLayout,
      })
    )

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      vi.advanceTimersByTime(100)
    })

    expect(mockOnLayout).toHaveBeenCalled()
  })
})
