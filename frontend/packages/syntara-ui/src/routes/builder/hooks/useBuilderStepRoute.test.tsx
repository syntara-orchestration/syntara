import { renderHook, waitFor } from '@testing-library/react'
import type { Node, ReactFlowInstance } from '@xyflow/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { BuilderAction } from '../builderReducer'
import { builderStepNotFoundAlert } from '../utils/builderStepRouteMessages'

import { useBuilderStepRoute } from './useBuilderStepRoute'

const mockNavigate = vi.fn()
const mockFocusWorkflowCanvasStep = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('../utils/builderStepRouteIds', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/builderStepRouteIds')>()
  return {
    ...actual,
    focusWorkflowCanvasStep: (flowNodeId: string) => {
      mockFocusWorkflowCanvasStep(flowNodeId)
    },
  }
})

function makeNode(id: string): Node {
  return { id, position: { x: 0, y: 0 }, data: { name: 'Step' } }
}

function mockGetNodeForSteps(stepMap: Record<string, Node>): ReactFlowInstance['getNode'] {
  return (id: string) => stepMap[id]
}

describe('useBuilderStepRoute', () => {
  beforeEach(() => {
    mockNavigate.mockReset()
    mockFocusWorkflowCanvasStep.mockReset()
  })

  it('returns missingRouteStepId when the route step is not on the canvas', () => {
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(undefined),
    } as unknown as ReactFlowInstance

    const { result } = renderHook(() =>
      useBuilderStepRoute({
        workflowId: 'wf-1',
        isNew: false,
        routeStepId: 'trigger_manualf',
        selectedNode: null,
        stepEditorMode: null,
        isStepEditorOpen: false,
        addStepPanelOpen: false,
        nodesInitialized: true,
        triggers: [{ id: 'trigger_manual' }],
        reactFlowInstance,
        dispatch: vi.fn(),
        onCloseStepEditor: vi.fn(),
      })
    )

    expect(result.current.missingRouteStepId).toBe('trigger_manualf')
    expect(builderStepNotFoundAlert('trigger_manualf').description).toContain('trigger_manualf')
  })

  it('navigates to the step route when the edit panel opens', async () => {
    const dispatch = vi.fn()
    const reactFlowInstance = { getNode: vi.fn() } as unknown as ReactFlowInstance
    const selectedNode = makeNode('task_step')

    const { rerender } = renderHook(
      (props: { selectedNode: Node | null; open: boolean }) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: undefined,
          selectedNode: props.selectedNode,
          stepEditorMode: props.open ? 'edit' : null,
          isStepEditorOpen: props.open,
          nodesInitialized: true,
          addStepPanelOpen: false,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { selectedNode: null as Node | null, open: false } }
    )

    rerender({ selectedNode, open: true })

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '/workflow-builder/$workflowId/steps/$stepId',
          params: { workflowId: 'wf-1', stepId: 'task_step' },
        })
      )
    })
  })

  it('does not reopen the panel while leaving a step route after cancel', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    const { result, rerender } = renderHook<
      ReturnType<typeof useBuilderStepRoute>,
      { routeStepId: string | undefined; open: boolean }
    >(
      (props) => {
        const hook = useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: props.open ? node : null,
          stepEditorMode: props.open ? 'edit' : null,
          isStepEditorOpen: props.open,
          nodesInitialized: true,
          addStepPanelOpen: false,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        })
        return hook
      },
      { initialProps: { routeStepId: 'task_step', open: true } }
    )

    dispatch.mockClear()
    result.current.closeStepEditorWithRoute()
    rerender({ routeStepId: 'task_step', open: false })

    await waitFor(() => {
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'NODE_CLICK' }))
    })
  })

  it('returns focus to the canvas step after cancel clears the step route', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    const { result, rerender } = renderHook<
      ReturnType<typeof useBuilderStepRoute>,
      { routeStepId: string | undefined; open: boolean }
    >(
      (props) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: props.open ? node : null,
          stepEditorMode: props.open ? 'edit' : null,
          isStepEditorOpen: props.open,
          nodesInitialized: true,
          addStepPanelOpen: false,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { routeStepId: 'task_step', open: true } }
    )

    result.current.closeStepEditorWithRoute()
    rerender({ routeStepId: undefined, open: false })

    await waitFor(() => {
      expect(mockFocusWorkflowCanvasStep).toHaveBeenCalledWith('task_step')
    })
  })

  it('dispatches NODE_CLICK when the route includes a valid step id', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    renderHook(() =>
      useBuilderStepRoute({
        workflowId: 'wf-1',
        isNew: false,
        routeStepId: 'task_step',
        selectedNode: null,
        stepEditorMode: null,
        isStepEditorOpen: false,
        nodesInitialized: true,
        addStepPanelOpen: false,
        triggers: [],
        reactFlowInstance,
        dispatch,
        onCloseStepEditor: vi.fn(),
      })
    )

    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({
        type: 'NODE_CLICK',
        payload: { node, isGeneric: false },
      })
    })
  })

  it('does not snap back to the URL step while in-panel navigation is ahead of the route', async () => {
    const dispatch = vi.fn()
    const nodeA = makeNode('step_a')
    const nodeB = makeNode('step_b')
    const reactFlowInstance = {
      getNode: vi.fn(mockGetNodeForSteps({ step_a: nodeA, step_b: nodeB })),
    } as unknown as ReactFlowInstance

    const { rerender } = renderHook(
      (props: { routeStepId: string; selected: Node }) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: props.selected,
          stepEditorMode: 'edit',
          isStepEditorOpen: true,
          addStepPanelOpen: false,
          nodesInitialized: true,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { routeStepId: 'step_a', selected: nodeA } }
    )

    dispatch.mockClear()
    rerender({ routeStepId: 'step_a', selected: nodeB })

    await waitFor(() => {
      const reopenedStepA = dispatch.mock.calls.some((call) => {
        const action = call[0] as BuilderAction
        return action.type === 'NODE_CLICK' && action.payload.node.id === 'step_a'
      })
      expect(reopenedStepA).toBe(false)
    })

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { workflowId: 'wf-1', stepId: 'step_b' },
        })
      )
    })
  })

  it('opens the prior step panel when the browser back changes only the step id', async () => {
    const dispatch = vi.fn()
    const nodeA = makeNode('step_a')
    const nodeB = makeNode('step_b')
    const nodeC = makeNode('step_c')
    const reactFlowInstance = {
      getNode: vi.fn((id: string) => {
        if (id === 'step_a') return nodeA
        if (id === 'step_b') return nodeB
        if (id === 'step_c') return nodeC
        return undefined
      }),
    } as unknown as ReactFlowInstance

    const { rerender } = renderHook(
      (props: { routeStepId: string }) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: nodeC,
          stepEditorMode: 'edit',
          isStepEditorOpen: true,
          addStepPanelOpen: false,
          nodesInitialized: true,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { routeStepId: 'step_c' } }
    )

    dispatch.mockClear()
    mockNavigate.mockClear()
    rerender({ routeStepId: 'step_b' })

    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({
        type: 'NODE_CLICK',
        payload: { node: nodeB, isGeneric: false },
      })
    })
    const lastNavigate = mockNavigate.mock.calls.at(-1)?.[0] as { params?: { stepId?: string } } | undefined
    expect(lastNavigate?.params?.stepId).not.toBe('step_c')
  })

  it('reopens the step panel when navigating back to a step after cancel closed the editor', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    const { rerender } = renderHook<
      ReturnType<typeof useBuilderStepRoute>,
      { routeStepId: string | undefined; open: boolean }
    >(
      (props) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: props.open ? node : null,
          stepEditorMode: props.open ? 'edit' : null,
          isStepEditorOpen: props.open,
          addStepPanelOpen: false,
          nodesInitialized: true,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { routeStepId: 'task_step', open: true } }
    )

    rerender({ routeStepId: undefined, open: false })
    dispatch.mockClear()

    rerender({ routeStepId: 'task_step', open: false })

    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({
        type: 'NODE_CLICK',
        payload: { node, isGeneric: false },
      })
    })
  })

  it('closes the edit panel on browser back without re-pushing the step route', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    const { rerender } = renderHook<ReturnType<typeof useBuilderStepRoute>, { routeStepId: string | undefined }>(
      (props) =>
        useBuilderStepRoute({
          workflowId: 'wf-1',
          isNew: false,
          routeStepId: props.routeStepId,
          selectedNode: node,
          stepEditorMode: 'edit',
          isStepEditorOpen: true,
          addStepPanelOpen: false,
          nodesInitialized: true,
          triggers: [],
          reactFlowInstance,
          dispatch,
          onCloseStepEditor: vi.fn(),
        }),
      { initialProps: { routeStepId: 'task_step' } }
    )

    dispatch.mockClear()
    mockNavigate.mockClear()
    rerender({ routeStepId: undefined })

    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ type: 'CLOSE_NODE_EDITOR' })
    })
    expect(mockNavigate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/workflow-builder/$workflowId/steps/$stepId',
      })
    )
  })

  it('does not reopen the edit panel from the URL while the add-step panel is open', async () => {
    const dispatch = vi.fn()
    const node = makeNode('task_step')
    const reactFlowInstance = {
      getNode: vi.fn().mockReturnValue(node),
    } as unknown as ReactFlowInstance

    renderHook(() =>
      useBuilderStepRoute({
        workflowId: 'wf-1',
        isNew: false,
        routeStepId: 'task_step',
        selectedNode: null,
        stepEditorMode: null,
        isStepEditorOpen: false,
        addStepPanelOpen: true,
        nodesInitialized: true,
        triggers: [],
        reactFlowInstance,
        dispatch,
        onCloseStepEditor: vi.fn(),
      })
    )

    await waitFor(() => {
      expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'NODE_CLICK' }))
    })
  })
})
