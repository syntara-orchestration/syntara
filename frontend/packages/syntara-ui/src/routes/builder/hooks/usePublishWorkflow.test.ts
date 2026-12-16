import type { WorkflowAPI } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useWorkflowStore } from '../../../stores/useWorkflowStore'

import { usePublishWorkflow, useUnpublishWorkflow } from './usePublishWorkflow'

const mockPublishMutate = vi.fn()
const mockCheckBreakingChangesMutate = vi.fn()
const mockUnpublishMutate = vi.fn()
const mockShowSuccess = vi.fn()
const mockShowError = vi.fn()
const mockShowWarning = vi.fn()
const mockMarkClean = vi.fn()
const mockBuildWorkflowDefinition = vi.fn()

vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: vi.fn(() => ({
      currentWorkflow: null,
      isDirty: false,
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
      markClean: mockMarkClean,
    })),
  },
}))

vi.mock('../utils/workflowDefinitionBuilder', () => ({
  buildWorkflowDefinition: (...args: unknown[]) => {
    mockBuildWorkflowDefinition(...args)
    return { built: true }
  },
}))

vi.mock('../../../client', () => ({
  workflowClient: {
    useMutation: vi.fn((_method: string, path: string) => {
      if (path.includes('/check_subworkflow_output_contract_changes')) {
        return { mutate: mockCheckBreakingChangesMutate, isPending: false }
      }
      if (path.includes('/publish')) {
        return { mutate: mockPublishMutate, isPending: false }
      }
      if (path.includes('/unpublish')) {
        return { mutate: mockUnpublishMutate, isPending: false }
      }
      return { mutate: vi.fn(), isPending: false }
    }),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({
    showSuccess: mockShowSuccess,
    showError: mockShowError,
    showWarning: mockShowWarning,
  }),
}))

function makeWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

describe('usePublishWorkflow', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckBreakingChangesMutate.mockImplementation(
      (
        _params: unknown,
        callbacks?: {
          onSuccess?: (response: WorkflowAPI.components['schemas']['BreakingChangesResponse']) => void
        }
      ) =>
        callbacks?.onSuccess?.({
          has_breaking_changes: false,
          triggers: [],
          has_contract_changes: false,
          contract_changes: [],
          parent_workflows: [],
        })
    )
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  it('calls publish mutation with correct params', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0')
    })

    expect(mockPublishMutate).toHaveBeenCalledWith(
      {
        params: { path: { workflow_id: 'wf-123', version: 3 }, query: { confirm: false } },
        body: { name: 'v1.0', change_description: null },
      },
      expect.objectContaining({
        onSuccess: expect.any(Function) as unknown,
        onError: expect.any(Function) as unknown,
      })
    )
  })

  it('preserves trigger confirmation when confirming output contract changes', async () => {
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      currentWorkflow: { workflow: { name: 'Child', activities: [] }, triggers: [] },
      isDirty: true,
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
      markClean: mockMarkClean,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)
    mockCheckBreakingChangesMutate.mockImplementation(
      (
        _params: unknown,
        callbacks?: { onSuccess?: (response: WorkflowAPI.components['schemas']['BreakingChangesResponse']) => void }
      ) =>
        callbacks?.onSuccess?.({
          has_breaking_changes: false,
          triggers: [],
          has_contract_changes: true,
          contract_changes: [
            {
              trigger_id: 'child-trigger',
              trigger_name: 'Child trigger',
              changes: [
                {
                  change_type: 'added_output',
                  field_path: 'release.notes',
                  description: 'Added optional output: release.notes',
                  is_breaking: false,
                },
              ],
            },
          ],
          parent_workflows: [
            {
              workflow_id: 'parent-id',
              workflow_name: 'Deploy parent',
              workflow_version: 2,
              step_id: 'invoke-child',
              step_name: 'Invoke child',
            },
          ],
        })
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    await act(async () => {
      result.current.publish('v2.0')
      await Promise.resolve()
    })

    expect(result.current.contractChanges).toHaveLength(1)
    expect(result.current.parentWorkflows).toHaveLength(1)
    expect(mockPublishMutate).not.toHaveBeenCalled()

    act(() => result.current.confirmPublish('v2.0', undefined, undefined, { confirm: true }))

    expect(mockPublishMutate).toHaveBeenCalledOnce()
    expect(mockPublishMutate.mock.calls[0]?.[0]).toEqual({
      params: { path: { workflow_id: 'wf-123', version: 3 }, query: { confirm: true } },
      body: { name: 'v2.0', change_description: null, workflow_definition: { built: true } },
    })
  })

  it('sends null name when no name provided', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 2 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish()
    })

    expect(mockPublishMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { name: null, change_description: null },
      }),
      expect.any(Object)
    )
  })

  it('does not call mutation when workflowId is null', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: null, currentVersion: 1 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish()
    })

    expect(mockPublishMutate).not.toHaveBeenCalled()
  })

  it('does not call mutation when currentVersion is undefined', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: undefined }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish()
    })

    expect(mockPublishMutate).not.toHaveBeenCalled()
  })

  it('shows success alert and invalidates queries on publish success', () => {
    mockPublishMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: { warning?: string | null }) => void }) => {
        callbacks?.onSuccess?.({ warning: null })
      }
    )

    // Pre-populate the query cache with a workflows query so invalidation has something to match
    queryClient.setQueryData(['get', '/workflows'], { resources: [] })

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0', 'release notes')
    })

    expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow published' })
    expect(mockShowWarning).not.toHaveBeenCalled()
  })

  it('shows transient warning alert when publish returns a warning', () => {
    const warningMessage =
      'Scheduled triggers could not be activated because the scheduling service is temporarily unavailable.'
    mockPublishMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: { warning: string }) => void }) => {
        callbacks?.onSuccess?.({ warning: warningMessage })
      }
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0')
    })

    expect(mockShowWarning).toHaveBeenCalledWith({
      title: 'Workflow published with warnings',
      description: warningMessage,
    })
    expect(mockShowSuccess).not.toHaveBeenCalled()
  })

  it('falls back to success toast when warning field is absent from response', () => {
    mockPublishMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: Record<string, unknown>) => void }) => {
        callbacks?.onSuccess?.({})
      }
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0')
    })

    expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow published' })
    expect(mockShowWarning).not.toHaveBeenCalled()
  })

  it('shows error alert on publish failure', () => {
    const mockError = new Error('Publish failed')
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.(mockError)
    })

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0')
    })

    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Failed to publish workflow',
      description: 'Failed to publish workflow: Publish failed',
    })
  })

  it('calls onSettled callback after publish completes', () => {
    const onSettled = vi.fn()
    mockPublishMutate.mockImplementation(
      (
        _params: unknown,
        callbacks?: { onSuccess?: (data: { warning?: string | null }) => void; onSettled?: () => void }
      ) => {
        callbacks?.onSuccess?.({ warning: null })
        callbacks?.onSettled?.()
      }
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0', 'desc', onSettled)
    })

    expect(onSettled).toHaveBeenCalled()
  })

  it('sends description when provided', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 2 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v2.0', 'My description')
    })

    expect(mockPublishMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: { name: 'v2.0', change_description: 'My description' },
      }),
      expect.any(Object)
    )
  })

  it('includes workflow_definition in body when store is dirty', async () => {
    const mockWorkflow = {
      workflow: { name: 'Test WF', description: 'A desc', activities: [{ id: 'a1' }] },
      triggers: [{ id: 't1' }],
    }
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      currentWorkflow: mockWorkflow,
      isDirty: true,
      edges: [{ id: 'e1' }],
      nodePositions: { n1: { x: 10, y: 20 } },
      _positionsUserModified: true,
      markClean: mockMarkClean,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(
      () =>
        usePublishWorkflow({
          workflowId: 'wf-123',
          currentVersion: 3,
          workflowName: 'My WF',
          workflowDescription: 'My Desc',
        }),
      {
        wrapper: makeWrapper(queryClient),
      }
    )

    await act(async () => {
      result.current.publish('v1.0')
      await Promise.resolve()
    })

    expect(mockBuildWorkflowDefinition).toHaveBeenCalledWith({
      workflowName: 'My WF',
      workflowDescription: 'My Desc',
      activities: [{ id: 'a1' }],
      triggers: [{ id: 't1' }],
      edges: [{ id: 'e1' }],
      nodePositions: { n1: { x: 10, y: 20 } },
    })
    const publishCall = mockPublishMutate.mock.calls[0] as unknown[]
    const requestArg = publishCall[0] as { body: Record<string, unknown> }
    expect(requestArg.body).toHaveProperty('workflow_definition', { built: true })
  })

  it('calls markClean on success when workflow_definition was sent', async () => {
    const mockWorkflow = {
      workflow: { name: 'Test WF', description: 'A desc', activities: [] },
      triggers: [],
    }
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      currentWorkflow: mockWorkflow,
      isDirty: true,
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
      markClean: mockMarkClean,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    mockPublishMutate.mockImplementation(
      (_params: unknown, callbacks?: { onSuccess?: (data: { warning?: string | null }) => void }) => {
        callbacks?.onSuccess?.({ warning: null })
      }
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    await act(async () => {
      result.current.publish('v1.0')
      await Promise.resolve()
    })

    expect(mockMarkClean).toHaveBeenCalled()
  })

  it('checks the saved workflow definition before publishing when the store is clean', async () => {
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      currentWorkflow: {
        workflow: { name: 'Test WF', description: 'A desc', activities: [] },
        triggers: [],
      },
      isDirty: false,
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
      markClean: mockMarkClean,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    await act(async () => {
      result.current.publish('v1.0')
      await Promise.resolve()
    })

    expect(mockBuildWorkflowDefinition).toHaveBeenCalledOnce()
    expect(mockCheckBreakingChangesMutate).toHaveBeenCalledOnce()
    const publishCall = mockPublishMutate.mock.calls[0] as unknown[]
    const requestArg = publishCall[0] as { body: Record<string, unknown> }
    expect(requestArg.body).toHaveProperty('workflow_definition', { built: true })
  })

  it('waits for confirmation before publishing breaking output contract changes', async () => {
    const mockWorkflow = {
      workflow: { name: 'Test WF', description: 'A desc', activities: [] },
      triggers: [],
    }
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      currentWorkflow: mockWorkflow,
      isDirty: true,
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
      markClean: mockMarkClean,
    } as unknown as ReturnType<typeof useWorkflowStore.getState>)
    mockCheckBreakingChangesMutate.mockImplementation(
      (
        _params: unknown,
        callbacks?: {
          onSuccess?: (response: {
            has_breaking_changes: boolean
            triggers: [{ trigger_id: string; trigger_name: string | null; changes: [] }]
          }) => void
        }
      ) =>
        callbacks?.onSuccess?.({
          has_breaking_changes: true,
          triggers: [{ trigger_id: 'child-trigger', trigger_name: 'Child Trigger', changes: [] }],
        })
    )

    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    await act(async () => {
      result.current.publish('v2')
      await Promise.resolve()
    })

    expect(result.current.breakingChanges).toHaveLength(1)
    expect(mockPublishMutate).not.toHaveBeenCalled()

    act(() => result.current.confirmPublish())

    expect(mockPublishMutate).toHaveBeenCalledOnce()
  })
})

describe('usePublishWorkflow — version conflict detection', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  it('calls onConflict when publish returns WORKFLOW_VERSION_CONFLICT', () => {
    const onConflict = vi.fn()
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.({
        code: 'WORKFLOW_VERSION_CONFLICT',
        current_version: 5,
        expected_version: 3,
        created_by_username: 'alice',
        created_at: '2026-01-01',
      })
    })

    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, expectedVersion: 3, onConflict }),
      { wrapper: makeWrapper(queryClient) }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    expect(onConflict).toHaveBeenCalledOnce()
    expect(onConflict).toHaveBeenCalledWith(
      expect.objectContaining({ currentVersion: 5, expectedVersion: 3, createdByUsername: 'alice' })
    )
    expect(mockShowError).not.toHaveBeenCalled()
  })

  it('shows error instead of calling onConflict for non-conflict errors', () => {
    const onConflict = vi.fn()
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.(new Error('Network error'))
    })

    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, expectedVersion: 3, onConflict }),
      { wrapper: makeWrapper(queryClient) }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    expect(onConflict).not.toHaveBeenCalled()
    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Failed to publish workflow',
      description: 'Failed to publish workflow: Network error',
    })
  })

  it('sends expected_version in publish body when provided', () => {
    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, expectedVersion: 7 }),
      {
        wrapper: makeWrapper(queryClient),
      }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    const publishCall = mockPublishMutate.mock.calls[0] as unknown[]
    const requestArg = publishCall[0] as { body: Record<string, unknown> }
    expect(requestArg.body).toHaveProperty('expected_version', 7)
  })

  it('does not send expected_version when not provided', () => {
    const { result } = renderHook(() => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3 }), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.publish('v1.0')
    })

    const publishCall = mockPublishMutate.mock.calls[0] as unknown[]
    const requestArg = publishCall[0] as { body: Record<string, unknown> }
    expect(requestArg.body).not.toHaveProperty('expected_version')
  })

  it('uses expectedVersionOverride from callOptions over hook-level expectedVersion', () => {
    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, expectedVersion: 7 }),
      {
        wrapper: makeWrapper(queryClient),
      }
    )

    act(() => {
      result.current.publish('v1.0', undefined, undefined, { expectedVersionOverride: 10 })
    })

    const publishCall = mockPublishMutate.mock.calls[0] as unknown[]
    const requestArg = publishCall[0] as { body: Record<string, unknown> }
    expect(requestArg.body).toHaveProperty('expected_version', 10)
  })
})

describe('usePublishWorkflow \u2014 structured validation findings', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  const validationError = {
    validation_result: {
      findings: [
        { message: 'Step is missing a required input', node_id: 'node-a', severity: 'error', field_path: 'params.x' },
        { message: 'Step is unreachable', node_id: 'node-b', severity: 'error' },
      ],
    },
  }

  it('routes a publish validation 409 to onValidationFindings and a bulleted error toast', () => {
    const onValidationFindings = vi.fn()
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.(validationError)
    })

    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, onValidationFindings }),
      { wrapper: makeWrapper(queryClient) }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    // Every finding reaches the builder validation callback (which drives the canvas ValidationBanner),
    // with node ids preserved and in order \u2014 not collapsed into a flat string.
    expect(onValidationFindings).toHaveBeenCalledOnce()
    const findings = onValidationFindings.mock.calls[0][0] as Array<{ message: string; nodeId: string | null }>
    expect(findings).toHaveLength(2)
    expect(findings.map((f) => f.nodeId)).toEqual(['node-a', 'node-b'])
    expect(findings[0].message).toContain('missing a required input')
    expect(findings[1].message).toContain('unreachable')
    // The toast reuses the Save formatter: a bulleted summary, not a space-joined blob.
    const toast = mockShowError.mock.calls[0][0] as { title: string; description: string }
    expect(toast.title).toBe('Failed to publish workflow')
    expect(toast.description).toContain('\u2022 ')
  })

  it('does not fabricate validation findings for a generic API failure', () => {
    const onValidationFindings = vi.fn()
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.(new Error('Service unavailable'))
    })

    const { result } = renderHook(
      () => usePublishWorkflow({ workflowId: 'wf-123', currentVersion: 3, onValidationFindings }),
      { wrapper: makeWrapper(queryClient) }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    expect(onValidationFindings).not.toHaveBeenCalled()
    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Failed to publish workflow',
      description: 'Failed to publish workflow: Service unavailable',
    })
  })

  it('treats a version-conflict 409 as a conflict, never a validation failure', () => {
    const onConflict = vi.fn()
    const onValidationFindings = vi.fn()
    mockPublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.({
        code: 'WORKFLOW_VERSION_CONFLICT',
        current_version: 5,
        expected_version: 3,
        created_by_username: 'alice',
        created_at: '2026-01-01',
      })
    })

    const { result } = renderHook(
      () =>
        usePublishWorkflow({
          workflowId: 'wf-123',
          currentVersion: 3,
          expectedVersion: 3,
          onConflict,
          onValidationFindings,
        }),
      { wrapper: makeWrapper(queryClient) }
    )

    act(() => {
      result.current.publish('v1.0')
    })

    expect(onConflict).toHaveBeenCalledOnce()
    expect(onValidationFindings).not.toHaveBeenCalled()
    expect(mockShowError).not.toHaveBeenCalled()
  })
})

describe('useUnpublishWorkflow', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  it('calls unpublish mutation with correct params', () => {
    const { result } = renderHook(() => useUnpublishWorkflow('wf-456'), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.unpublish()
    })

    expect(mockUnpublishMutate).toHaveBeenCalledWith(
      { params: { path: { workflow_id: 'wf-456' } } },
      expect.objectContaining({
        onSuccess: expect.any(Function) as unknown,
        onError: expect.any(Function) as unknown,
      })
    )
  })

  it('does not call mutation when workflowId is null', () => {
    const { result } = renderHook(() => useUnpublishWorkflow(null), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.unpublish()
    })

    expect(mockUnpublishMutate).not.toHaveBeenCalled()
  })

  it('shows success alert and invalidates queries on unpublish success', () => {
    mockUnpublishMutate.mockImplementation((_params: unknown, callbacks?: { onSuccess?: () => void }) => {
      callbacks?.onSuccess?.()
    })

    const { result } = renderHook(() => useUnpublishWorkflow('wf-456'), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.unpublish()
    })

    expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow unpublished' })
  })

  it('shows error alert on unpublish failure', () => {
    const mockError = new Error('Unpublish failed')
    mockUnpublishMutate.mockImplementation((_params: unknown, callbacks?: { onError?: (error: unknown) => void }) => {
      callbacks?.onError?.(mockError)
    })

    const { result } = renderHook(() => useUnpublishWorkflow('wf-456'), {
      wrapper: makeWrapper(queryClient),
    })

    act(() => {
      result.current.unpublish()
    })

    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Failed to unpublish workflow',
      description: 'Unpublish failed',
    })
  })
})
