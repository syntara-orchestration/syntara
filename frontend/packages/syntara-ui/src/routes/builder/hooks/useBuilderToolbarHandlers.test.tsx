import { ActivityTypeEnum, EdgeHandleEnum, TriggerTypeEnum, type Activity } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook as baseRenderHook, waitFor } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach, type MockedFunction } from 'vitest'

import { createEmptyFormDefinition } from '../../../components/forms/formFieldBuilder/createDefaultField'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { expectStringContaining } from '../../../test/test-helpers'
import { detachPromise } from '../../../utils/detachPromise'
import type { BuilderAction } from '../builderReducer'
import type { ResponderEligibilitySnapshot } from '../step-forms/responderEligibilityQueries'

import type { UseBuilderSaveWorkflowParams } from './useBuilderSaveWorkflow'
import { useBuilderSaveWorkflow } from './useBuilderSaveWorkflow'
import type { UseBuilderToolbarHandlersOptions } from './useBuilderToolbarHandlers'
import { useBuilderToolbarHandlers } from './useBuilderToolbarHandlers'

function renderHook<TResult>(callback: () => TResult) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return baseRenderHook(callback, { wrapper })
}

const mockWorkflowFetchClientGET = vi.fn()
const mockResolveResponderEligibility = vi.fn<(...args: unknown[]) => Promise<unknown>>()

vi.mock('../../../client', () => ({
  workflowFetchClient: { GET: (...args: unknown[]): unknown => mockWorkflowFetchClientGET(...args) },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../step-forms/useMaxWaitDuration', () => ({
  DEFAULT_MAX_WAIT_SECONDS: 2_592_000,
  fetchMaxWaitDuration: () => Promise.resolve(2_592_000),
}))

vi.mock('../step-forms/responderEligibilityQueries', () => {
  const resolveForActivities = (...args: unknown[]) => {
    const activities = args[2]
    const hasResponders =
      Array.isArray(activities) &&
      activities.some((activity: unknown) => {
        if (
          typeof activity !== 'object' ||
          activity === null ||
          Array.isArray(activity) ||
          !('parameters' in activity)
        ) {
          return false
        }
        const parameters = activity.parameters
        return (
          typeof parameters === 'object' &&
          parameters !== null &&
          !Array.isArray(parameters) &&
          (('responder_users' in parameters &&
            Array.isArray(parameters.responder_users) &&
            parameters.responder_users.length > 0) ||
            ('responder_groups' in parameters &&
              Array.isArray(parameters.responder_groups) &&
              parameters.responder_groups.length > 0))
        )
      })
    return args[1] && hasResponders ? mockResolveResponderEligibility(...args) : undefined
  }

  return {
    resolveResponderEligibility: (...args: unknown[]) => mockResolveResponderEligibility(...args),
    resolveResponderEligibilityForActivities: resolveForActivities,
    resolveResponderEligibilityForRun: (...args: unknown[]) => {
      const snapshot = args[3]
      if (typeof snapshot === 'object' && snapshot !== null && 'eligibility' in snapshot) {
        return Promise.resolve(snapshot.eligibility)
      }
      return resolveForActivities(...args.slice(0, 3))
    },
  }
})

vi.mock('./useWorkflowEngineDefaults', () => ({
  useWorkflowEngineDefaults: () => ({ defaults: { continueOnFailure: false }, isLoading: false }),
}))

vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: vi.fn(),
    temporal: { getState: vi.fn(() => ({ clear: vi.fn() })) },
  },
}))

type ExecuteWorkflow = UseBuilderToolbarHandlersOptions['executeWorkflow']
type DeleteWorkflow = UseBuilderToolbarHandlersOptions['deleteWorkflow']
type ReactFlowInstanceParam = UseBuilderToolbarHandlersOptions['reactFlowInstance']

/** Minimal `@xyflow/react` instance for tests — full type is large; only `setNodes` is used by the hook. */
function createMockReactFlowInstance(overrides: { setNodes?: ReturnType<typeof vi.fn> } = {}): ReactFlowInstanceParam {
  return {
    setNodes: overrides.setNodes ?? vi.fn(),
  } as unknown as ReactFlowInstanceParam
}

function minimalWorkflow(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    schema_version: '2.1.0',
    name: 'test-wf',
    description: 'd',
    workflow: {
      activities: [
        { type: 'script_python', id: 'task-1', name: 'Task 1', parameters: { code: 'print("hello")' } },
      ] as Activity[],
    },
    triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
    ...overrides,
  }
}

function buildOptions(overrides: Partial<UseBuilderToolbarHandlersOptions> = {}): UseBuilderToolbarHandlersOptions {
  return {
    workflow: { id: 'wf-1' },
    workflowName: 'My workflow',
    detailsOpen: false,
    historyCardOpen: false,
    reactFlowInstance: createMockReactFlowInstance(),
    executionsQuery: { refetch: vi.fn().mockResolvedValue({}) },
    dispatch: vi.fn(),
    executeWorkflow: vi.fn(),
    deleteWorkflow: vi.fn(),
    showSuccess: vi.fn(),
    showError: vi.fn(),
    setLocation: vi.fn(),
    handleSaveWorkflow: vi.fn().mockResolvedValue(true),
    currentWorkflow: minimalWorkflow(),
    loadedVersion: null,
    ...overrides,
  }
}

describe('useBuilderToolbarHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveResponderEligibility.mockResolvedValue(undefined)
    // Default to clean state with edges for validation
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
      setValidationErrorCount: vi.fn(),
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)
  })

  it('handleRunWorkflow does not call executeWorkflow when workflow is missing', async () => {
    const executeWorkflow = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ workflow: undefined, executeWorkflow }))
    )

    await result.current.handleRunWorkflow()

    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow saves workflow but shows error when workflow has no triggers', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const currentWorkflow = minimalWorkflow({ triggers: undefined })

    // Mock dirty state so save is called
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
      setValidationErrorCount: vi.fn(),
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(
        buildOptions({ executeWorkflow, showError, dispatch, currentWorkflow, handleSaveWorkflow })
      )
    )

    await result.current.handleRunWorkflow()

    // Save should be called first
    expect(handleSaveWorkflow).toHaveBeenCalled()
    // Then validation error shown
    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: expectStringContaining('at least one trigger'),
    })
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    // But execution should not happen
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow saves workflow but shows error when workflow has no activities', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const currentWorkflow = minimalWorkflow({ workflow: { activities: [] } })

    // Mock dirty state so save is called
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
      setValidationErrorCount: vi.fn(),
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(
        buildOptions({ executeWorkflow, showError, dispatch, currentWorkflow, handleSaveWorkflow })
      )
    )

    await result.current.handleRunWorkflow()

    // Save should be called first
    expect(handleSaveWorkflow).toHaveBeenCalled()
    // Then validation error shown
    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: expectStringContaining('at least one step'),
    })
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    // But execution should not happen
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow saves workflow but shows error when workflow has no connections', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const setValidationErrorCount = vi.fn()

    // Mock dirty state with no edges
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [],
      setValidationErrorCount,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ executeWorkflow, showError, dispatch, handleSaveWorkflow }))
    )

    await result.current.handleRunWorkflow()

    // Save should be called first
    expect(handleSaveWorkflow).toHaveBeenCalled()
    // Then validation error shown
    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: expectStringContaining('at least one connection'),
    })
    const validationDispatch = dispatch.mock.calls
      .map((call) => call[0] as BuilderAction)
      .find((action) => action.type === 'SET_VALIDATION_ERRORS')
    expect(validationDispatch?.type).toBe('SET_VALIDATION_ERRORS')
    if (validationDispatch?.type !== 'SET_VALIDATION_ERRORS') {
      throw new Error('expected SET_VALIDATION_ERRORS dispatch')
    }
    expect(validationDispatch.source).toBe('verify')
    expect(validationDispatch.payload[0]?.message).toContain('at least one connection')
    expect(validationDispatch.payload[0]?.severity).toBe('error')
    expect(setValidationErrorCount).toHaveBeenCalledWith(1)
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    // But execution should not happen
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow invokes executeWorkflow and navigates to execution on success', async () => {
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      const options = args[1]
      options?.onSuccess?.({ id: 'exec-99' })
    }) as MockedFunction<ExecuteWorkflow>
    const setLocation = vi.fn()
    const dispatch = vi.fn()
    const showSuccess = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ executeWorkflow, setLocation, dispatch, showSuccess }))
    )

    await result.current.handleRunWorkflow(undefined, 'trigger-1')

    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    const [variables, options] = executeWorkflow.mock.calls[0]
    expect(variables).toEqual({ body: { workflow_id: 'wf-1', input_data: {}, trigger_node_id: 'trigger-1' } })
    expect(options?.onSuccess).toEqual(expect.any(Function))
    expect(options?.onError).toEqual(expect.any(Function))
    expect(showSuccess).not.toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(setLocation).toHaveBeenCalledWith('/executions/exec-99?history=closed')
  })

  it('handleRunWorkflow shows error on failure', async () => {
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      const options = args[1]
      options?.onError?.(new Error('boom'))
    }) as MockedFunction<ExecuteWorkflow>
    const showError = vi.fn()
    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow, showError })))

    await result.current.handleRunWorkflow()

    expect(showError).toHaveBeenCalledWith({
      title: 'Failed to run workflow',
      description: 'Failed to start workflow "My workflow": boom',
    })
  })

  it('handleRunWorkflow passes blockOnWarnings: true to handleSaveWorkflow', async () => {
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-1' })
    }) as MockedFunction<ExecuteWorkflow>
    const dispatch = vi.fn()

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow, dispatch }))
    )

    await result.current.handleRunWorkflow()

    expect(handleSaveWorkflow).toHaveBeenCalledWith({ blockOnWarnings: true })
  })

  it('handleRunWorkflow saves workflow first when isDirty', async () => {
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-1' })
    }) as MockedFunction<ExecuteWorkflow>
    const dispatch = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow, dispatch }))
    )

    await result.current.handleRunWorkflow()

    expect(handleSaveWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    expect(handleSaveWorkflow.mock.invocationCallOrder[0]).toBeLessThan(executeWorkflow.mock.invocationCallOrder[0])
  })

  it('handleRunWorkflow does not execute when save fails and isDirty', async () => {
    const handleSaveWorkflow = vi.fn().mockResolvedValue(false)
    const executeWorkflow = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow }))
    )

    await result.current.handleRunWorkflow()

    expect(handleSaveWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow always saves before executing (even when not isDirty)', async () => {
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-99' })
    }) as MockedFunction<ExecuteWorkflow>

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow }))
    )

    await result.current.handleRunWorkflow()

    expect(handleSaveWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
  })

  it('handleDeleteWorkflow does not call deleteWorkflow when workflow is missing', () => {
    const deleteWorkflow = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ workflow: undefined, deleteWorkflow }))
    )

    result.current.handleDeleteWorkflow()

    expect(deleteWorkflow).not.toHaveBeenCalled()
  })

  it('handleDeleteWorkflow invokes deleteWorkflow on success', () => {
    const deleteWorkflow = vi.fn((...args: Parameters<DeleteWorkflow>) => {
      const options = args[1]
      options?.onSuccess?.()
    }) as MockedFunction<DeleteWorkflow>
    const setLocation = vi.fn()
    const showSuccess = vi.fn()
    const dispatch = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ deleteWorkflow, setLocation, showSuccess, dispatch }))
    )

    result.current.handleDeleteWorkflow()

    expect(deleteWorkflow).toHaveBeenCalledTimes(1)
    const [variables, options] = deleteWorkflow.mock.calls[0]
    expect(variables).toEqual({ params: { path: { workflow_id: 'wf-1' } } })
    expect(options?.onSuccess).toEqual(expect.any(Function))
    expect(options?.onError).toEqual(expect.any(Function))
    expect(showSuccess).toHaveBeenCalledWith({
      title: 'Workflow deleted',
      description: 'Workflow "My workflow" has been deleted.',
    })
    expect(setLocation).toHaveBeenCalledWith('/workflows')
  })

  it('handleToggleDetails dispatches and clears node selection when opening', () => {
    const setNodes = vi.fn()
    const dispatch = vi.fn()
    const reactFlowInstance = createMockReactFlowInstance({ setNodes })
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ detailsOpen: false, dispatch, reactFlowInstance }))
    )

    result.current.handleToggleDetails()

    expect(dispatch).toHaveBeenCalledWith({ type: 'TOGGLE_DETAILS' })
    expect(setNodes).toHaveBeenCalled()
  })

  it('handleToggleDetails only dispatches when panel already open', () => {
    const setNodes = vi.fn()
    const reactFlowInstance = createMockReactFlowInstance({ setNodes })
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ detailsOpen: true, reactFlowInstance }))
    )

    result.current.handleToggleDetails()

    expect(setNodes).not.toHaveBeenCalled()
  })

  it('handleToggleHistory refetches when opening history', () => {
    const refetch = vi.fn().mockResolvedValue({})
    const dispatch = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ historyCardOpen: false, executionsQuery: { refetch }, dispatch }))
    )

    result.current.handleToggleHistory()

    expect(dispatch).toHaveBeenCalledWith({ type: 'TOGGLE_HISTORY' })
    expect(refetch).toHaveBeenCalled()
  })

  it('handleToggleHistory does not refetch when history already open', () => {
    const refetch = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ historyCardOpen: true, executionsQuery: { refetch } }))
    )

    result.current.handleToggleHistory()

    expect(refetch).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow dispatches SET_CONFIRM_DIALOG:false when save throws', async () => {
    const handleSaveWorkflow = vi.fn().mockRejectedValue(new Error('network'))
    const executeWorkflow = vi.fn()
    const dispatch = vi.fn()

    // Mock isDirty state with edges for validation
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow, dispatch }))
    )
    await result.current.handleRunWorkflow()

    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow saves and executes when isDirty', async () => {
    const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-1' })
    }) as MockedFunction<ExecuteWorkflow>

    // Mock isDirty state with edges for validation
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: true,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ handleSaveWorkflow, executeWorkflow }))
    )

    await result.current.handleRunWorkflow()

    // Verify save was called before execute
    expect(handleSaveWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).toHaveBeenCalledTimes(1)

    // Verify order: handleSaveWorkflow should be called before executeWorkflow
    const saveCallOrder = handleSaveWorkflow.mock.invocationCallOrder[0]
    const executeCallOrder = executeWorkflow.mock.invocationCallOrder[0]
    expect(saveCallOrder).toBeLessThan(executeCallOrder)
  })

  it('handleRunWorkflow handles onSuccess without data.id', async () => {
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({})
    }) as MockedFunction<ExecuteWorkflow>
    const dispatch = vi.fn()

    // Clean state already set in beforeEach with edges
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [
        {
          id: 'trigger-1-task-1',
          source: 'trigger-1',
          target: 'task-1',
          sourceHandle: 'source',
          targetHandle: 'target',
        },
      ],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow, dispatch })))

    await result.current.handleRunWorkflow()

    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'SET_MOST_RECENT_EXECUTION' }))
  })

  it('handleRunWorkflow passes triggerNodeId in the execution body', async () => {
    const executeWorkflow: MockedFunction<ExecuteWorkflow> = vi.fn()

    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow })))
    await result.current.handleRunWorkflow({ key: 'val' }, 'trigger-node-1')

    const [variables] = executeWorkflow.mock.calls[0]
    expect(variables.body.trigger_node_id).toBe('trigger-node-1')
    expect(variables.body.input_data).toEqual({ key: 'val' })
  })

  it('handleRunWorkflow always sends trigger_node_id in body', async () => {
    const executeWorkflow: MockedFunction<ExecuteWorkflow> = vi.fn()

    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow })))
    await result.current.handleRunWorkflow()

    const [variables] = executeWorkflow.mock.calls[0]
    expect(variables.body).toHaveProperty('trigger_node_id')
    expect(variables.body.input_data).toEqual({})
  })

  it('handleRunWorkflow shows error when currentWorkflow is null', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ executeWorkflow, showError, dispatch, currentWorkflow: null }))
    )

    await result.current.handleRunWorkflow()

    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: 'No workflow data available',
    })
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow handles wait node with no name (falls back to Untitled)', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()
    const currentWorkflow = minimalWorkflow({
      workflow: {
        activities: [
          { type: ActivityTypeEnum.WAIT, id: 'wait-1', name: '', parameters: { duration: 99_999_999 } },
        ] as Activity[],
      },
      triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
    })

    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [{ id: 'e1', source: 'trigger-1', target: 'wait-1', sourceHandle: 'source', targetHandle: 'target' }],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ executeWorkflow, showError, dispatch, currentWorkflow }))
    )

    await result.current.handleRunWorkflow()

    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: expectStringContaining('Untitled'),
    })
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow shows error when wait node exceeds max duration', async () => {
    const executeWorkflow = vi.fn()
    const showError = vi.fn()
    const dispatch = vi.fn()
    const currentWorkflow = minimalWorkflow({
      workflow: {
        activities: [
          {
            type: ActivityTypeEnum.WAIT,
            id: 'wait-1',
            name: 'Long Wait',
            parameters: { duration: 99_999_999 },
          },
        ] as Activity[],
      },
      triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
    })

    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [{ id: 'e1', source: 'trigger-1', target: 'wait-1', sourceHandle: 'source', targetHandle: 'target' }],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ executeWorkflow, showError, dispatch, currentWorkflow }))
    )

    await result.current.handleRunWorkflow()

    expect(showError).toHaveBeenCalledWith({
      title: 'Cannot run workflow',
      description: expectStringContaining('exceeds maximum allowed'),
    })
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  it('handleRunWorkflow passes validation when wait node is within max duration', async () => {
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-1' })
    }) as MockedFunction<ExecuteWorkflow>
    const currentWorkflow = minimalWorkflow({
      workflow: {
        activities: [
          { type: ActivityTypeEnum.WAIT, id: 'wait-1', name: 'Short Wait', parameters: { duration: 300 } },
        ] as Activity[],
      },
      triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
    })

    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [{ id: 'e1', source: 'trigger-1', target: 'wait-1', sourceHandle: 'source', targetHandle: 'target' }],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow, currentWorkflow })))

    await result.current.handleRunWorkflow()

    expect(executeWorkflow).toHaveBeenCalled()
  })

  it('handleRunWorkflow handles wait node with missing config gracefully', async () => {
    const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
      args[1]?.onSuccess?.({ id: 'exec-1' })
    }) as MockedFunction<ExecuteWorkflow>
    const currentWorkflow = minimalWorkflow({
      workflow: {
        activities: [{ type: ActivityTypeEnum.WAIT, id: 'wait-1', name: 'No Config', parameters: {} }] as Activity[],
      },
      triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
    })

    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      isDirty: false,
      edges: [{ id: 'e1', source: 'trigger-1', target: 'wait-1', sourceHandle: 'source', targetHandle: 'target' }],
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() => useBuilderToolbarHandlers(buildOptions({ executeWorkflow, currentWorkflow })))

    await result.current.handleRunWorkflow()

    expect(executeWorkflow).toHaveBeenCalled()
  })

  describe('form definition validation on run', () => {
    const triggerToTaskEdge = {
      id: 'trigger-1-task-1',
      source: 'trigger-1',
      target: 'task-1',
      sourceHandle: 'source',
      targetHandle: 'target',
    }

    it('blocks run when form trigger form_definition is incomplete', async () => {
      const executeWorkflow = vi.fn()
      const showError = vi.fn()
      const dispatch = vi.fn()
      const setValidationErrorCount = vi.fn()
      const handleSaveWorkflow = vi.fn().mockResolvedValue(true)

      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        edges: [triggerToTaskEdge],
        setValidationErrorCount,
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      const currentWorkflow = minimalWorkflow({
        triggers: [
          {
            type: TriggerTypeEnum.FORM_TRIGGER,
            id: 'trigger-1',
            name: 'Intake',
            parameters: { form_definition: { fields: [] } },
          },
        ],
      })

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(
          buildOptions({ executeWorkflow, showError, dispatch, handleSaveWorkflow, currentWorkflow })
        )
      )

      await result.current.handleRunWorkflow(undefined, 'trigger-1')

      expect(handleSaveWorkflow).toHaveBeenCalledWith({ blockOnWarnings: true })
      expect(executeWorkflow).not.toHaveBeenCalled()
      expect(showError).toHaveBeenCalledWith({
        title: 'Cannot run workflow',
        description: expectStringContaining('Intake'),
      })
      const validationDispatch = dispatch.mock.calls
        .map((call) => call[0] as BuilderAction)
        .find((action) => action.type === 'SET_VALIDATION_ERRORS')
      expect(validationDispatch?.payload.some((finding) => finding.nodeId === 'trigger-1')).toBe(true)
      expect(setValidationErrorCount).toHaveBeenCalledWith(1)
      expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    })

    it('blocks run when form step form_definition is incomplete', async () => {
      const executeWorkflow = vi.fn()
      const showError = vi.fn()
      const dispatch = vi.fn()
      const setValidationErrorCount = vi.fn()
      const handleSaveWorkflow = vi.fn().mockResolvedValue(true)

      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        edges: [{ ...triggerToTaskEdge, target: 'form-1', id: 'trigger-1-form-1' }],
        setValidationErrorCount,
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      const currentWorkflow = minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: { form_definition: { fields: [] } },
            },
          ] as Activity[],
        },
        triggers: [{ type: TriggerTypeEnum.MANUAL_TRIGGER, id: 'trigger-1', parameters: {} }],
      })

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(
          buildOptions({ executeWorkflow, showError, dispatch, handleSaveWorkflow, currentWorkflow })
        )
      )

      await result.current.handleRunWorkflow(undefined, 'trigger-1')

      expect(executeWorkflow).not.toHaveBeenCalled()
      expect(showError).toHaveBeenCalledWith({
        title: 'Cannot run workflow',
        description: expectStringContaining('Survey'),
      })
      const validationDispatch = dispatch.mock.calls
        .map((call) => call[0] as BuilderAction)
        .find((action) => action.type === 'SET_VALIDATION_ERRORS')
      expect(validationDispatch?.payload.some((finding) => finding.nodeId === 'form-1')).toBe(true)
      expect(setValidationErrorCount.mock.calls[0]?.[0]).toBeGreaterThan(0)
    })

    it('waits for fresh eligibility using the selected project before blocking a new workflow run', async () => {
      const executeWorkflow = vi.fn()
      const showError = vi.fn()
      const dispatch = vi.fn()
      const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
      const setValidationErrorCount = vi.fn()
      const eligibility = {
        eligibleUsernames: new Set<string>(),
        knownUsernames: new Set(['known-user']),
        knownGroupNames: new Set<string>(),
      }
      let resolveEligibility: ((value: unknown) => void) | undefined
      mockResolveResponderEligibility.mockReturnValue(
        new Promise((resolve) => {
          resolveEligibility = resolve
        })
      )

      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        edges: [{ ...triggerToTaskEdge, target: 'form-1', id: 'trigger-1-form-1' }],
        setValidationErrorCount,
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      const currentWorkflow = minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: {
                form_definition: createEmptyFormDefinition(),
                responder_users: ['known-user'],
                responder_groups: [],
              },
            },
            { type: ActivityTypeEnum.SCRIPT_PYTHON, id: 'task-1', name: 'After form', parameters: { code: 'pass' } },
          ] as Activity[],
        },
        triggers: [{ type: TriggerTypeEnum.MANUAL_TRIGGER, id: 'trigger-1', parameters: {} }],
      })
      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(
          buildOptions({
            executeWorkflow,
            showError,
            dispatch,
            handleSaveWorkflow,
            currentWorkflow,
            projectId: 'selected-project',
          })
        )
      )

      const runRequest = result.current.handleRunWorkflow(undefined, 'trigger-1')
      await waitFor(() => expect(mockResolveResponderEligibility).toHaveBeenCalledOnce())
      expect(mockResolveResponderEligibility).toHaveBeenCalledWith(
        expect.any(Object),
        'selected-project',
        currentWorkflow.workflow.activities
      )
      expect(executeWorkflow).not.toHaveBeenCalled()

      resolveEligibility?.(eligibility)
      await runRequest

      expect(executeWorkflow).not.toHaveBeenCalled()
      expect(showError).toHaveBeenCalledWith({
        title: 'Cannot run workflow',
        description: expectStringContaining('Survey'),
      })
    })

    it('shares one in-flight Run while responder eligibility is pending', async () => {
      const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
        args[1]?.onSuccess?.({ id: 'exec-1' })
      }) as MockedFunction<ExecuteWorkflow>
      const handleSaveWorkflow = vi.fn().mockResolvedValue(true)
      const currentWorkflow = minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: {
                form_definition: createEmptyFormDefinition(),
                responder_users: ['allowed-user'],
                responder_groups: [],
              },
            },
            { type: ActivityTypeEnum.SCRIPT_PYTHON, id: 'task-1', name: 'After form', parameters: { code: 'pass' } },
          ] as Activity[],
        },
        triggers: [{ type: TriggerTypeEnum.MANUAL_TRIGGER, id: 'trigger-1', parameters: {} }],
      })
      const edges = [
        { id: 'trigger-1-form-1', source: 'trigger-1', target: 'form-1' },
        {
          id: 'form-1-task-1',
          source: 'form-1',
          target: 'task-1',
          sourceHandle: EdgeHandleEnum.SUBMITTED,
          targetHandle: 'target',
        },
      ]
      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        edges,
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      let resolveEligibility: ((value: unknown) => void) | undefined
      mockResolveResponderEligibility.mockReturnValue(
        new Promise((resolve) => {
          resolveEligibility = resolve
        })
      )
      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(
          buildOptions({ executeWorkflow, handleSaveWorkflow, currentWorkflow, projectId: 'project-1' })
        )
      )

      const firstRun = result.current.handleRunWorkflow(undefined, 'trigger-1')
      const duplicateRun = result.current.handleRunWorkflow(undefined, 'trigger-1')

      await waitFor(() => expect(mockResolveResponderEligibility).toHaveBeenCalledOnce())
      expect(handleSaveWorkflow).toHaveBeenCalledOnce()
      expect(executeWorkflow).not.toHaveBeenCalled()

      resolveEligibility?.({
        eligibleUsernames: new Set(['allowed-user']),
        knownUsernames: new Set(['allowed-user']),
        knownGroupNames: new Set<string>(),
      })
      await Promise.all([firstRun, duplicateRun])

      expect(handleSaveWorkflow).toHaveBeenCalledOnce()
      expect(mockResolveResponderEligibility).toHaveBeenCalledOnce()
      expect(executeWorkflow).toHaveBeenCalledOnce()
    })

    it('blocks Run when an in-flight regular Save returns backend findings', async () => {
      const executeWorkflow = vi.fn()
      const currentWorkflow = minimalWorkflow()
      const edges = [
        { id: 'trigger-0-task-1', source: 'trigger-0', target: 'task-1', sourceHandle: 'source', targetHandle: 'target' },
      ]
      const setValidationErrorCount = vi.fn()
      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        projectId: 'project-1',
        edges,
        nodePositions: {},
        currentWorkflow,
        setValidationErrorCount,
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      type UpdateWorkflow = UseBuilderSaveWorkflowParams['updateWorkflow']
      type UpdateResponse = Parameters<NonNullable<NonNullable<Parameters<UpdateWorkflow>[1]>['onSuccess']>>[0]
      let finishUpdate: (() => void) | undefined
      const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
        finishUpdate = () => {
          const result = args[1]?.onSuccess?.({
            has_validation_issues: true,
          } as UpdateResponse)
          if (result instanceof Promise) detachPromise(result)
        }
      }) as MockedFunction<UpdateWorkflow>
      const saveParams: UseBuilderSaveWorkflowParams = {
        currentWorkflow,
        workflowName: currentWorkflow.name ?? 'test-wf',
        workflowDescription: currentWorkflow.description ?? 'd',
        workflowId: 'wf-1',
        isNew: false,
        projectId: 'project-1',
        selectedProject: { id: 'project-1' },
        workflowsListResources: [],
        queryClient: { invalidateQueries: vi.fn().mockResolvedValue(undefined) } as unknown as QueryClient,
        setLocation: vi.fn(),
        showSuccess: vi.fn(),
        showWarning: vi.fn(),
        showError: vi.fn(),
        markClean: vi.fn(),
        expectedVersion: null,
        createWorkflow: vi.fn(),
        updateWorkflow,
      }
      const { result } = renderHook(() => {
        const save = useBuilderSaveWorkflow(saveParams)
        const handlers = useBuilderToolbarHandlers(
          buildOptions({ currentWorkflow, executeWorkflow, handleSaveWorkflow: save })
        )
        return { save, handlers }
      })

      const regularSave = result.current.save()
      await waitFor(() => expect(updateWorkflow).toHaveBeenCalledOnce())

      const run = result.current.handlers.handleRunWorkflow(undefined, 'trigger-1')
      expect(updateWorkflow).toHaveBeenCalledOnce()
      expect(executeWorkflow).not.toHaveBeenCalled()

      finishUpdate?.()
      await Promise.all([regularSave, run])

      expect(executeWorkflow).not.toHaveBeenCalled()
    })

    it('reports a disabled responder when Run performs its automatic save', async () => {
      const executeWorkflow = vi.fn()
      const dispatch = vi.fn()
      const onValidationFindings = vi.fn()
      const showError = vi.fn()
      const eligibility = {
        eligibleUsernames: new Set<string>(),
        knownUsernames: new Set(['disabled-user-a', 'disabled-user-b']),
        knownGroupNames: new Set<string>(),
      }
      mockResolveResponderEligibility.mockResolvedValue(eligibility)

      const currentWorkflow = minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: {
                form_definition: createEmptyFormDefinition(),
                responder_users: ['disabled-user-a', 'disabled-user-b'],
                responder_groups: [],
              },
            },
            { type: ActivityTypeEnum.SCRIPT_PYTHON, id: 'task-1', name: 'After form', parameters: { code: 'pass' } },
          ] as Activity[],
        },
        triggers: [{ type: TriggerTypeEnum.MANUAL_TRIGGER, id: 'trigger-1', parameters: {} }],
      })
      const edges = [
        { ...triggerToTaskEdge, source: 'trigger-0', target: 'form-1', id: 'trigger-0-form-1' },
        {
          id: 'form-1-task-1',
          source: 'form-1',
          target: 'task-1',
          sourceHandle: EdgeHandleEnum.SUBMITTED,
          targetHandle: 'target',
        },
      ]
      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: true,
        projectId: 'project-1',
        edges,
        nodePositions: {},
        currentWorkflow,
        setValidationErrorCount: vi.fn(),
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      type UpdateWorkflow = UseBuilderSaveWorkflowParams['updateWorkflow']
      type UpdateResponse = Parameters<NonNullable<NonNullable<Parameters<UpdateWorkflow>[1]>['onSuccess']>>[0]
      const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
        const onSuccessResult = args[1]?.onSuccess?.({} as UpdateResponse)
        if (onSuccessResult instanceof Promise) detachPromise(onSuccessResult)
      }) as MockedFunction<UpdateWorkflow>
      const eligibilitySnapshotRef: { current: ResponderEligibilitySnapshot | null } = { current: null }
      const saveParams: UseBuilderSaveWorkflowParams = {
        currentWorkflow,
        workflowName: 'Survey workflow',
        workflowDescription: 'Collect a survey response',
        workflowId: 'wf-1',
        isNew: false,
        responderEligibilitySnapshotRef: eligibilitySnapshotRef,
        selectedProject: { id: 'project-1' },
        workflowsListResources: [],
        queryClient: { invalidateQueries: vi.fn().mockResolvedValue(undefined) } as unknown as QueryClient,
        setLocation: vi.fn(),
        showSuccess: vi.fn(),
        showWarning: vi.fn(),
        showError,
        markClean: vi.fn(),
        expectedVersion: null,
        onValidationFindings,
        createWorkflow: vi.fn(),
        updateWorkflow,
      }
      let saveResult: boolean | undefined
      let saveError: unknown
      let saveCallCount = 0

      const { result } = renderHook(() => {
        const save = useBuilderSaveWorkflow(saveParams)
        const handleSaveWorkflow = async (options?: {
          expectedVersionOverride?: number
          blockOnWarnings?: boolean
        }) => {
          saveCallCount += 1
          try {
            saveResult = await save(options)
            return saveResult
          } catch (error) {
            saveError = error
            throw error
          }
        }
        const handlers = useBuilderToolbarHandlers(
          buildOptions({
            executeWorkflow,
            dispatch,
            currentWorkflow,
            responderEligibilitySnapshotRef: eligibilitySnapshotRef,
            handleSaveWorkflow,
          })
        )
        return { handlers, handleSaveWorkflow }
      })

      await result.current.handlers.handleRunWorkflow(undefined, 'trigger-0')

      expect(saveCallCount).toBe(1)
      expect(saveError).toBeUndefined()
      expect(saveResult).toBe(false)
      expect(mockResolveResponderEligibility).toHaveBeenCalledOnce()
      expect(mockResolveResponderEligibility).toHaveBeenCalledWith(
        expect.any(Object),
        'project-1',
        currentWorkflow.workflow.activities
      )
      expect(showError).not.toHaveBeenCalled()
      expect(updateWorkflow).toHaveBeenCalledOnce()
      expect(onValidationFindings).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            rule: 'form-prompt-responder-eligibility',
            nodeId: 'form-1',
          }),
        ])
      )
      expect(executeWorkflow).not.toHaveBeenCalled()
    })

    it('reuses the eligibility snapshot from automatic Save for Run validation', async () => {
      const executeWorkflow = vi.fn()
      const eligibility = {
        eligibleUsernames: new Set(['allowed-user']),
        knownUsernames: new Set(['allowed-user']),
        knownGroupNames: new Set<string>(),
      }
      mockResolveResponderEligibility.mockResolvedValue(eligibility)

      const currentWorkflow = minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: {
                form_definition: createEmptyFormDefinition(),
                responder_users: ['allowed-user'],
                responder_groups: [],
              },
            },
            { type: ActivityTypeEnum.SCRIPT_PYTHON, id: 'task-1', name: 'After form', parameters: { code: 'pass' } },
          ] as Activity[],
        },
        triggers: [{ type: TriggerTypeEnum.MANUAL_TRIGGER, id: 'trigger-1', parameters: {} }],
      })
      const edges = [
        { ...triggerToTaskEdge, source: 'trigger-0', target: 'form-1', id: 'trigger-0-form-1' },
        {
          id: 'form-1-task-1',
          source: 'form-1',
          target: 'task-1',
          sourceHandle: EdgeHandleEnum.SUBMITTED,
          targetHandle: 'target',
        },
      ]
      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        projectId: 'project-1',
        edges,
        nodePositions: {},
        currentWorkflow,
        setValidationErrorCount: vi.fn(),
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      type UpdateWorkflow = UseBuilderSaveWorkflowParams['updateWorkflow']
      type UpdateResponse = Parameters<NonNullable<NonNullable<Parameters<UpdateWorkflow>[1]>['onSuccess']>>[0]
      const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
        const onSuccessResult = args[1]?.onSuccess?.({} as UpdateResponse)
        if (onSuccessResult instanceof Promise) detachPromise(onSuccessResult)
      }) as MockedFunction<UpdateWorkflow>
      const eligibilitySnapshotRef: { current: ResponderEligibilitySnapshot | null } = { current: null }
      const saveParams: UseBuilderSaveWorkflowParams = {
        currentWorkflow,
        workflowName: 'Survey workflow',
        workflowDescription: 'Collect a survey response',
        workflowId: 'wf-1',
        isNew: false,
        projectId: 'project-1',
        responderEligibilitySnapshotRef: eligibilitySnapshotRef,
        selectedProject: { id: 'project-1' },
        workflowsListResources: [],
        queryClient: { invalidateQueries: vi.fn().mockResolvedValue(undefined) } as unknown as QueryClient,
        setLocation: vi.fn(),
        showSuccess: vi.fn(),
        showWarning: vi.fn(),
        showError: vi.fn(),
        markClean: vi.fn(),
        expectedVersion: null,
        createWorkflow: vi.fn(),
        updateWorkflow,
      }

      const { result } = renderHook(() => {
        const save = useBuilderSaveWorkflow(saveParams)
        return useBuilderToolbarHandlers(
          buildOptions({
            executeWorkflow,
            currentWorkflow,
            projectId: 'project-1',
            responderEligibilitySnapshotRef: eligibilitySnapshotRef,
            handleSaveWorkflow: save,
          })
        )
      })

      await result.current.handleRunWorkflow(undefined, 'trigger-0')

      expect(updateWorkflow).toHaveBeenCalledOnce()
      expect(mockResolveResponderEligibility).toHaveBeenCalledOnce()
      expect(executeWorkflow).toHaveBeenCalledOnce()
    })

    it('does not execute when pre-run save is blocked by validation warnings', async () => {
      const executeWorkflow = vi.fn()
      const dispatch = vi.fn()
      const handleSaveWorkflow = vi.fn().mockResolvedValue(false)

      vi.mocked(useWorkflowStore.getState).mockReturnValue({
        isDirty: false,
        edges: [triggerToTaskEdge],
      } as unknown as ReturnType<typeof useWorkflowStore.getState>)

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(buildOptions({ executeWorkflow, dispatch, handleSaveWorkflow }))
      )

      await result.current.handleRunWorkflow()

      expect(handleSaveWorkflow).toHaveBeenCalledWith({ blockOnWarnings: true })
      expect(executeWorkflow).not.toHaveBeenCalled()
      expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    })
  })

  describe('pre-flight version conflict check', () => {
    it('calls onRunConflict when server has a newer version', async () => {
      const onRunConflict = vi.fn()
      const executeWorkflow = vi.fn()
      const dispatch = vi.fn()

      mockWorkflowFetchClientGET.mockResolvedValue({
        data: { current_version: 5, updated_at: '2026-06-25T12:00:00Z' },
      })

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(buildOptions({ executeWorkflow, dispatch, loadedVersion: 3, onRunConflict }))
      )

      await result.current.handleRunWorkflow()

      expect(onRunConflict).toHaveBeenCalledWith(expect.objectContaining({ currentVersion: 5, expectedVersion: 3 }))
      expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
      expect(executeWorkflow).not.toHaveBeenCalled()
    })

    it('proceeds with run when server version matches loaded version', async () => {
      const onRunConflict = vi.fn()
      const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
        args[1]?.onSuccess?.({ id: 'exec-1' })
      }) as MockedFunction<ExecuteWorkflow>

      mockWorkflowFetchClientGET.mockResolvedValue({
        data: { current_version: 3, updated_at: '2026-06-25T12:00:00Z' },
      })

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(buildOptions({ executeWorkflow, loadedVersion: 3, onRunConflict }))
      )

      await result.current.handleRunWorkflow()

      expect(onRunConflict).not.toHaveBeenCalled()
      expect(executeWorkflow).toHaveBeenCalled()
    })

    it('skips pre-flight check when skipPreflightCheck is true', async () => {
      const onRunConflict = vi.fn()
      const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
        args[1]?.onSuccess?.({ id: 'exec-1' })
      }) as MockedFunction<ExecuteWorkflow>

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(buildOptions({ executeWorkflow, loadedVersion: 3, onRunConflict }))
      )

      await result.current.handleRunWorkflow(undefined, undefined, { skipPreflightCheck: true })

      expect(mockWorkflowFetchClientGET).not.toHaveBeenCalled()
      expect(onRunConflict).not.toHaveBeenCalled()
      expect(executeWorkflow).toHaveBeenCalled()
    })

    it('skips pre-flight check when loadedVersion is null', async () => {
      const onRunConflict = vi.fn()
      const executeWorkflow = vi.fn((...args: Parameters<ExecuteWorkflow>) => {
        args[1]?.onSuccess?.({ id: 'exec-1' })
      }) as MockedFunction<ExecuteWorkflow>

      const { result } = renderHook(() =>
        useBuilderToolbarHandlers(buildOptions({ executeWorkflow, loadedVersion: null, onRunConflict }))
      )

      await result.current.handleRunWorkflow()

      expect(mockWorkflowFetchClientGET).not.toHaveBeenCalled()
      expect(executeWorkflow).toHaveBeenCalled()
    })
  })

  it('handleDeleteWorkflow shows error and dispatches SET_DELETE_DIALOG on failure', () => {
    const deleteWorkflow = vi.fn((...args: Parameters<DeleteWorkflow>) => {
      args[1]?.onError?.(new Error('delete failed'))
    }) as MockedFunction<DeleteWorkflow>
    const showError = vi.fn()
    const dispatch = vi.fn()
    const { result } = renderHook(() =>
      useBuilderToolbarHandlers(buildOptions({ deleteWorkflow, showError, dispatch }))
    )

    result.current.handleDeleteWorkflow()

    expect(showError).toHaveBeenCalledWith({
      title: 'Failed to delete workflow',
      description: 'Failed to delete workflow "My workflow": delete failed',
    })
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_DELETE_DIALOG', payload: false })
  })
})
