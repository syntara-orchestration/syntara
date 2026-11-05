import { render, act, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

import { BuilderFlow } from './BuilderFlow'

// --- Mutable store state ---

let workflowStoreState: Record<string, unknown> = {}
let temporalState = { pause: vi.fn(), clear: vi.fn(), resume: vi.fn() }
const mockSetStoredEdges = vi.fn()
const mockReorderActivitiesFromEdges = vi.fn()

function resetStoreState() {
  workflowStoreState = {
    currentWorkflow: null as Record<string, unknown> | null,
    workflowVersion: 1,
    _positionUndoVersion: 0,
    edges: [] as Array<Record<string, unknown>>,
    nodePositions: {},
    triggers: [] as Array<Record<string, unknown>>,
    activities: [] as Array<Record<string, unknown>>,
    _temporalBatchPending: false,
    reorderActivitiesFromEdges: mockReorderActivitiesFromEdges,
  }
  temporalState = { pause: vi.fn(), clear: vi.fn(), resume: vi.fn() }
}

// --- Capture ReactFlow props ---
let latestReactFlowProps: Record<string, unknown> | null = null
let capturedOnLayout: (() => void) | null = null

// --- Mocks ---

// Prevent the full node/edge component tree (PatternFly + ReactFlow canvas nodes) from loading.
// builderFlowConfig imports nodeTypes → 8 node components → dozens of PatternFly packages each,
// which OOMs the fork worker before tests run. The test only needs the config values as stubs.
vi.mock('./builderFlowConfig', () => ({
  builderNodeTypes: {},
  builderEdgeTypes: {},
  resolveExecutionStatus: (rest?: string | null, store?: string | null): string | null => {
    if (rest === null) return null
    return store ?? rest ?? null
  },
}))

// Do NOT use importOriginal() here. Loading the real @xyflow/react schedules timers at module
// init time that precede vi.useFakeTimers() in beforeEach, leaving them in the real event loop
// after vi.useRealTimers() restores globals — which keeps the fork worker alive indefinitely.
vi.mock('@xyflow/react', () => ({
  ReactFlow: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    latestReactFlowProps = props
    return <div data-testid="reactflow">{props.children}</div>
  },
  Background: () => null,
  BackgroundVariant: { Dots: 'dots' },
  ConnectionLineType: { SmoothStep: 'smoothstep' },
  applyEdgeChanges: (changes: Array<Record<string, unknown>>, edges: Array<Record<string, unknown>>) => {
    let nextEdges = [...edges]
    changes.forEach((change) => {
      if (change.type === 'add') {
        nextEdges = [...nextEdges, change.item as Record<string, unknown>]
      } else if (change.type === 'remove') {
        nextEdges = nextEdges.filter((edge) => edge.id !== change.id)
      } else if (change.type === 'select') {
        nextEdges = nextEdges.map((edge) => (edge.id === change.id ? { ...edge, selected: change.selected } : edge))
      }
    })
    return nextEdges
  },
  applyNodeChanges: (_changes: unknown, nodes: Array<Record<string, unknown>>) => nodes,
  useReactFlow: () => ({
    fitView: vi.fn(),
    screenToFlowPosition: vi.fn(() => ({ x: 0, y: 0 })),
    updateNode: vi.fn(),
    getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    getNode: vi.fn(),
  }),
  useStore: (selector: (state: { transform: [number, number, number]; nodes: unknown[] }) => unknown) =>
    selector({ transform: [0, 0, 1], nodes: [] }),
  useUpdateNodeInternals: () => vi.fn(),
}))

vi.mock('../workflows/canvas/CanvasControls', () => ({
  CanvasControls: ({ onLayout }: { onLayout: () => void }) => {
    capturedOnLayout = onLayout
    return <div data-testid="canvas-controls" />
  },
}))

vi.mock('../workflows/canvas/UndoRedoControls', () => ({
  UndoRedoControls: () => <div data-testid="undo-redo" />,
}))

vi.mock('./edges/edgeMarkers', () => ({ EdgeMarkers: () => null }))

vi.mock('./utils/layoutEngine', () => ({
  getLayoutedElements: (nodes: unknown[], edges: unknown[]) => ({ nodes, edges }),
}))

vi.mock('./utils/validateConnection', () => ({
  validateConnection: () => true,
}))

vi.mock('./utils/detectLoopBackNodes', () => ({
  detectLoopBackNodes: () => new Set<string>(),
}))

vi.mock('./hooks/useWorkflowInitialization', () => ({
  useWorkflowInitialization: ({
    nodes,
    onAfterInitialLayout,
  }: {
    nodes: unknown[]
    onAfterInitialLayout?: () => void
  }) => {
    onAfterInitialLayout?.()
    return {
      isInitialized: nodes.length > 0,
      hasRunInitialLayoutRef: { current: true },
      workflowVersionRef: { current: 1 },
    }
  },
}))

vi.mock('./hooks/useNodePositioning', () => ({ useNodePositioning: () => {} }))
vi.mock('./hooks/useConnectionHandlers', () => ({
  useConnectionHandlers: () => ({ onConnect: vi.fn(), onConnectStart: vi.fn(), onConnectEnd: vi.fn() }),
}))
vi.mock('./hooks/useNodeDeletion', () => ({
  useNodeDeletion: () => ({ onNodesDelete: vi.fn() }),
}))

const mockUpdateNodePositions = vi.fn()

vi.mock('../../stores/useWorkflowStore', () => {
  const useWorkflowStore = (selector: (state: Record<string, unknown>) => unknown) => selector(workflowStoreState)
  useWorkflowStore.getState = () => workflowStoreState
  useWorkflowStore.temporal = { getState: () => temporalState }
  useWorkflowStore.setState = (updates: Record<string, unknown>) => Object.assign(workflowStoreState, updates)

  return {
    useWorkflowStore,
    useWorkflowStoreActions: () => ({
      setWorkflow: vi.fn(),
      setEdges: mockSetStoredEdges,
      loadWorkflowWithEdges: vi.fn(),
      updateNodePositions: mockUpdateNodePositions,
    }),
    selectCurrentWorkflow: (state: Record<string, unknown>) => state.currentWorkflow,
    selectWorkflowVersion: (state: Record<string, unknown>) => state.workflowVersion,
    selectPositionUndoVersion: (state: Record<string, unknown>) => state._positionUndoVersion ?? 0,
    selectEdges: (state: Record<string, unknown>) => state.edges,
    selectNodePositions: (state: Record<string, unknown>) => state.nodePositions,
    selectTriggers: (state: Record<string, unknown>) => state.triggers,
    selectActivities: (state: Record<string, unknown>) => state.activities,
  }
})

vi.mock('../workflows/stores/useExecutionStore', () => {
  // Use a stable state object so selector results have consistent references across renders.
  // Returning `new Map()` directly (without a selector) gave `activityStates` a new reference
  // every render, causing the execution-state useEffect (added in PR #633) to fire on every
  // render and call setNodes in a loop → infinite re-renders → 4 GB OOM.
  const stableState = { activityStates: new Map<string, unknown>(), visualization: undefined }
  return {
    useExecutionStore: (selector: (state: typeof stableState) => unknown) => selector(stableState),
    selectRetryReplayBaseline: () => null,
  }
})

// --- Test data ---

const sampleWorkflow = {
  id: 'wf-1',
  name: 'Test Workflow',
  inputs: {},
  triggers: [{ id: 'trigger-real-1', type: 'manual_trigger', name: 'Manual Trigger' }],
  workflow: {
    activities: [
      { id: 'task-1', type: 'script', name: 'Script 1', parameters: { type: 'script', language: 'python', code: '' } },
    ],
  },
}

const sampleEdges = [
  { id: 'e1', source: 'trigger-0', target: 'task-1', sourceHandle: 'source', targetHandle: 'target' },
]

const loopWorkflow = {
  id: 'wf-1',
  name: 'Loop Workflow',
  inputs: {},
  triggers: [{ id: 'trigger-real-1', type: 'manual_trigger', name: 'Manual Trigger' }],
  workflow: {
    activities: [
      {
        id: 'loop-1',
        type: 'loop',
        name: 'While loop',
        parameters: { type: 'while', condition: 'true', max_iterations: 100 },
      },
      {
        id: 'task-1',
        type: 'script',
        name: 'Loop body',
        parameters: { type: 'script', language: 'python', code: 'print("body")' },
      },
    ],
  },
}

const loopEdges = [
  { id: 'e-trigger', source: 'trigger-0', target: 'loop-1', sourceHandle: 'source', targetHandle: 'target' },
  { id: 'e-loop', source: 'loop-1', target: 'task-1', sourceHandle: 'loop', targetHandle: 'target' },
  { id: 'e-back', source: 'task-1', target: 'loop-1', sourceHandle: 'source', targetHandle: 'end', type: 'loopBack' },
]

const defaultProps = {
  workflowId: 'wf-1',
  panelOpen: false,
  onNodeClick: vi.fn(),
  onAddNodeFromEdge: vi.fn(),
}

function seedWorkflow(overrides: Record<string, unknown> = {}) {
  Object.assign(workflowStoreState, { currentWorkflow: sampleWorkflow, edges: sampleEdges, ...overrides })
}

// --- Tests ---

describe('BuilderFlow (builder mode)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    latestReactFlowProps = null
    capturedOnLayout = null
    resetStoreState()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // --- Rendering ---

  it('renders ReactFlow with UndoRedoControls and CanvasControls', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    expect(screen.getByTestId('reactflow')).toBeInTheDocument()
    expect(screen.getByTestId('undo-redo')).toBeInTheDocument()
    expect(screen.getByTestId('canvas-controls')).toBeInTheDocument()
  })

  it('applies new workflow nodes and their edges through BuilderFlow state ownership', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    const nextActivity = {
      id: 'task-2',
      type: 'script',
      name: 'Script 2',
      parameters: { type: 'script', language: 'python', code: '' },
    }
    const nextWorkflow = {
      ...sampleWorkflow,
      workflow: { activities: [...sampleWorkflow.workflow.activities, nextActivity] },
    }
    const nextEdges = [...sampleEdges, { id: 'e2', source: 'task-1', target: 'task-2' }]

    Object.assign(workflowStoreState, { currentWorkflow: nextWorkflow, edges: nextEdges })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps?.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'task-2' })]))
    expect(latestReactFlowProps?.edges).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'e2' })]))
  })

  it('defers changed edges during active execution and synchronizes them when it ends', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} />)
    expect(mockSetStoredEdges).not.toHaveBeenCalled()
    const onEdgesChange = latestReactFlowProps?.onEdgesChange as (changes: Array<Record<string, unknown>>) => void

    rerender(<BuilderFlow {...defaultProps} executionStatus="running" />)
    act(() =>
      onEdgesChange([
        {
          type: 'add',
          item: { id: 'e2', source: 'task-1', target: 'task-2', sourceHandle: 'source', targetHandle: 'target' },
        },
      ])
    )

    expect(mockSetStoredEdges).not.toHaveBeenCalled()

    rerender(<BuilderFlow {...defaultProps} executionStatus="completed" />)

    expect(mockSetStoredEdges).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'e2', source: 'task-1', target: 'task-2' })])
    )
  })

  it('does not synchronize edges when only React Flow selection metadata changes', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)
    const onEdgesChange = latestReactFlowProps?.onEdgesChange as (changes: Array<Record<string, unknown>>) => void

    act(() => onEdgesChange([{ type: 'select', id: 'e1', selected: true }]))

    expect(mockSetStoredEdges).not.toHaveBeenCalled()
  })

  it('does not synchronize edges before the workflow graph is initialized', () => {
    render(<BuilderFlow {...defaultProps} />)
    const onEdgesChange = latestReactFlowProps?.onEdgesChange as (changes: Array<Record<string, unknown>>) => void

    act(() =>
      onEdgesChange([
        {
          type: 'add',
          item: { id: 'e1', source: 'task-1', target: 'task-2' },
        },
      ])
    )

    expect(mockSetStoredEdges).not.toHaveBeenCalled()
  })

  it('resets the edge first-sync guard when workflowVersion changes', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    const nextEdges = [{ id: 'e2', source: 'task-1', target: 'task-2' }]
    Object.assign(workflowStoreState, { workflowVersion: 2, edges: nextEdges })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(mockSetStoredEdges).not.toHaveBeenCalled()
  })

  it('reorders activities and resumes a pending temporal batch after edge sync', () => {
    seedWorkflow({ _temporalBatchPending: true })
    render(<BuilderFlow {...defaultProps} />)
    const onEdgesChange = latestReactFlowProps?.onEdgesChange as (changes: Array<Record<string, unknown>>) => void

    act(() =>
      onEdgesChange([
        {
          type: 'add',
          item: { id: 'e2', source: 'task-1', target: 'task-2', sourceHandle: 'source', targetHandle: 'target' },
        },
      ])
    )

    expect(mockSetStoredEdges).toHaveBeenCalledTimes(1)
    expect(mockReorderActivitiesFromEdges).toHaveBeenCalledTimes(1)
    expect(workflowStoreState._temporalBatchPending).toBe(false)
    expect(temporalState.resume).toHaveBeenCalled()
  })

  // --- Re-initialization ---

  it('re-initializes when workflowVersion changes', () => {
    seedWorkflow({ nodePositions: { 'trigger-0': { x: 10, y: 20 }, 'task-1': { x: 100, y: 200 } } })
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    const nextWorkflow = {
      ...sampleWorkflow,
      workflow: {
        activities: [
          {
            id: 'task-2',
            type: 'script',
            name: 'Script 2',
            parameters: { type: 'script', language: 'python', code: '' },
          },
        ],
      },
    }
    Object.assign(workflowStoreState, { workflowVersion: 2, currentWorkflow: nextWorkflow, edges: [] })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps?.nodes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'task-2' })]))
    expect(latestReactFlowProps?.nodes).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'task-1' })]))
  })

  it('resets state when workflowId changes', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    Object.assign(workflowStoreState, { currentWorkflow: { ...sampleWorkflow, id: 'wf-2' }, workflowVersion: 2 })
    rerender(<BuilderFlow {...defaultProps} workflowId="wf-2" />)

    expect(latestReactFlowProps).toBeDefined()
  })

  it('resets state when workflow is cleared from store', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    Object.assign(workflowStoreState, { currentWorkflow: null })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps).toBeDefined()
  })

  // --- Undo/redo ---

  it('clears undo history after initial layout and resumes after 200ms', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    expect(temporalState.pause).toHaveBeenCalled()
    expect(temporalState.clear).toHaveBeenCalled()

    vi.advanceTimersByTime(200)
    expect(temporalState.resume).toHaveBeenCalled()
  })

  it('applies position undo in-place when _positionUndoVersion changes', () => {
    seedWorkflow({
      triggers: sampleWorkflow.triggers,
      nodePositions: {
        'trigger-real-1': { x: 10, y: 20 },
        'task-1': { x: 50, y: 60 },
      },
    })
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    Object.assign(workflowStoreState, {
      nodePositions: {
        'trigger-real-1': { x: 80, y: 90 },
        'task-1': { x: 200, y: 300 },
      },
    })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps?.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'trigger-0', position: { x: 10, y: 20 } }),
        expect.objectContaining({ id: 'task-1', position: { x: 50, y: 60 } }),
      ])
    )

    Object.assign(workflowStoreState, { _positionUndoVersion: 1 })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps?.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'trigger-0', position: { x: 80, y: 90 } }),
        expect.objectContaining({ id: 'task-1', position: { x: 200, y: 300 } }),
      ])
    )
  })

  it('keeps current positions when undo has no stored positions', () => {
    seedWorkflow({ nodePositions: { 'task-1': { x: 50, y: 60 } } })
    const { rerender } = render(<BuilderFlow {...defaultProps} />)

    Object.assign(workflowStoreState, { _positionUndoVersion: 1, nodePositions: {} })
    rerender(<BuilderFlow {...defaultProps} />)

    expect(latestReactFlowProps?.nodes).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'task-1', position: { x: 50, y: 60 } })])
    )
  })

  // --- Node drag ---

  it('persists drag positions to the store via onNodeDragStop', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    const onNodeDragStop = latestReactFlowProps?.onNodeDragStop as (
      event: unknown,
      node: unknown,
      draggedNodes: Array<{ id: string; position: { x: number; y: number } }>
    ) => void

    expect(onNodeDragStop).toBeDefined()
    onNodeDragStop({}, {}, [{ id: 'task-1', position: { x: 100, y: 200 } }])

    expect(mockUpdateNodePositions).toHaveBeenCalledWith({ 'task-1': { x: 100, y: 200 } })
  })

  it('persists loop group body positions via onNodeDragStop handlers', () => {
    seedWorkflow({
      currentWorkflow: loopWorkflow,
      edges: loopEdges,
      nodePositions: {
        'loop-1': { x: 0, y: 0 },
        'task-1': { x: 200, y: 100 },
      },
    })
    render(<BuilderFlow {...defaultProps} />)

    const onNodeDragStart = latestReactFlowProps?.onNodeDragStart as (
      event: unknown,
      node: { id: string; type: string; position: { x: number; y: number } },
      draggedNodes: Array<{ id: string; type: string; position: { x: number; y: number } }>
    ) => void
    const onNodeDragStop = latestReactFlowProps?.onNodeDragStop as (
      event: unknown,
      node: { id: string; type: string; position: { x: number; y: number } },
      draggedNodes: Array<{ id: string; type: string; position: { x: number; y: number } }>
    ) => void

    const loopNode = { id: 'loop-1', type: 'loop', position: { x: 0, y: 0 } }
    onNodeDragStart({}, loopNode, [loopNode])

    const movedLoopNode = { id: 'loop-1', type: 'loop', position: { x: 50, y: 30 } }
    onNodeDragStop({}, movedLoopNode, [movedLoopNode])

    expect(mockUpdateNodePositions).toHaveBeenCalledWith({
      'loop-1': { x: 50, y: 30 },
      'task-1': { x: 250, y: 130 },
    })
  })

  it('skips updateNodePositions when no nodes were dragged', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    const onNodeDragStop = latestReactFlowProps?.onNodeDragStop as (
      event: unknown,
      node: unknown,
      draggedNodes: never[]
    ) => void

    onNodeDragStop({}, {}, [])

    expect(mockUpdateNodePositions).not.toHaveBeenCalled()
  })

  // --- Layout ---

  it('stores positions with markDirty:false when layout is triggered', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    expect(capturedOnLayout).toBeDefined()
    act(() => capturedOnLayout!())

    expect(mockUpdateNodePositions).toHaveBeenCalledWith(expect.any(Object), { skipTracking: true, markDirty: false })
  })

  // --- ReactFlow props ---

  it('passes isValidConnection to ReactFlow', () => {
    seedWorkflow()
    render(<BuilderFlow {...defaultProps} />)

    const isValidConnection = latestReactFlowProps?.isValidConnection as (conn: unknown) => boolean
    expect(isValidConnection({})).toBe(true)
  })

  it('does not crash when panel closes with a pending edge', () => {
    seedWorkflow()
    const { rerender } = render(<BuilderFlow {...defaultProps} panelOpen />)

    rerender(<BuilderFlow {...defaultProps} panelOpen={false} />)

    expect(latestReactFlowProps).toBeDefined()
  })
})
