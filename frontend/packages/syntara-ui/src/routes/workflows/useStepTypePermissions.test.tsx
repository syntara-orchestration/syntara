import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { invalidateAuthzCaches } from '../../hooks/invalidateAuthzCaches'
import { accessFetchClient } from '../access/accessClient'

import {
  getStepTypePermissionMessage,
  getStepTypesFromCanvasWorkflow,
  useStepTypePermissions,
} from './useStepTypePermissions'

const STEP_TYPE_DENIAL_MESSAGE =
  "This workflow contains step types that your assigned policies don't allow you to edit."
const SCOPED_DENIAL_MESSAGE =
  "This workflow contains step types that your assigned policies don't allow you to edit in this project."

vi.mock('../access/accessClient', () => ({
  accessFetchClient: { POST: vi.fn() },
}))

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

describe('useStepTypePermissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('checks distinct types in the concrete project and returns display labels', async () => {
    vi.mocked(accessFetchClient.POST).mockImplementation((_path, options) => {
      const body = Reflect.get(options, 'body') as { resource_labels?: { kind?: string } }
      const kind = body.resource_labels?.kind
      return Promise.resolve({ data: { allowed: kind !== 'script_bash' } })
    })

    const { result } = renderHook(() => useStepTypePermissions(['script_bash', 'wait', 'script_bash'], 'project-1'), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isChecking).toBe(false))

    expect(result.current.canAuthor).toBe(false)
    expect(result.current.blockedStepTypes).toEqual([
      { kind: 'script_bash', label: 'Bash Script', is_project_scoped: false },
    ])
    expect(accessFetchClient.POST).toHaveBeenCalledTimes(2)
    expect(accessFetchClient.POST).toHaveBeenCalledWith('/authz/can_i', {
      body: {
        action: 'write',
        resource_type: 'step_type',
        resource_labels: { kind: 'script_bash' },
        resource_project: 'project-1',
      },
    })
  })

  it('treats an empty summary as valid and missing context as an error', async () => {
    const { result: emptyResult } = renderHook(() => useStepTypePermissions([], 'project-1'), {
      wrapper: createWrapper(),
    })

    expect(emptyResult.current.canAuthor).toBe(true)
    expect(accessFetchClient.POST).not.toHaveBeenCalled()

    const retryContext = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useStepTypePermissions(null, 'project-1', { retryContext }), {
      wrapper: createWrapper(),
    })
    expect(result.current.isError).toBe(true)
    expect(result.current.canAuthor).toBe(false)
    await act(async () => result.current.retry())
    expect(retryContext).toHaveBeenCalledOnce()
  })

  it('reports checking, not an error, while the step types are still loading', () => {
    vi.mocked(accessFetchClient.POST).mockResolvedValue({ data: { allowed: true } })
    const { result } = renderHook(
      () => useStepTypePermissions(['script_bash'], 'project-1', { contextLoading: true }),
      { wrapper: createWrapper() }
    )

    expect(result.current.isChecking).toBe(true)
    expect(result.current.isError).toBe(false)
    expect(result.current.canAuthor).toBe(false)
    expect(getStepTypePermissionMessage(result.current)).toBe('Checking step-type permissions.')
  })

  it('can retry a failed permission query', async () => {
    vi.mocked(accessFetchClient.POST)
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue({ data: { allowed: true } })

    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-2'), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    await act(async () => result.current.retry())

    await waitFor(() => expect(result.current.canAuthor).toBe(true))
    expect(accessFetchClient.POST).toHaveBeenCalledTimes(2)
  })
  it.each([
    ['HTTP 503', { error: { detail: 'Unavailable' }, response: new Response(null, { status: 503 }) }],
    ['missing decision', { response: new Response(null, { status: 204 }) }],
  ])('keeps authoring blocked after %s and retries the check', async (_name, response) => {
    vi.mocked(accessFetchClient.POST)
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ data: { allowed: true } })
    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-1'), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.canAuthor).toBe(false)
    expect(result.current.blockedStepTypes).toEqual([])
    await act(async () => result.current.retry())

    await waitFor(() => expect(result.current.canAuthor).toBe(true))
  })

  it.each([
    {
      denial_reason: 'policy_deny',
      denied: true,
      denied_by: 'no-scripts',
      denied_scope: 'project',
      denied_project: 'payments',
    },
    {
      denial_reason: 'policy_deny',
      denied: true,
      denied_by: 'no-scripts',
      denied_scope: 'project',
      is_project_scoped: true,
    },
    { denial_reason: 'policy_deny', denied: true, denied_by: 'no-scripts', denied_scope: 'any' },
    { denied: false, denied_by: '', denial_reason: 'no_matching_allow', denied_project: 'payments' },
  ])('explains a blocked decision without policy details: %j', async (decision) => {
    vi.mocked(accessFetchClient.POST).mockResolvedValue({
      data: { allowed: false, ...decision },
    })
    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-1'), {
      wrapper: createWrapper(),
    })
    await waitFor(() => expect(result.current.isChecking).toBe(false))
    expect(result.current.blockedStepTypes).toEqual([
      { kind: 'script_bash', label: 'Bash Script', is_project_scoped: decision.is_project_scoped === true },
    ])
    expect(getStepTypePermissionMessage(result.current)).toBe(
      decision.is_project_scoped === true ? SCOPED_DENIAL_MESSAGE : STEP_TYPE_DENIAL_MESSAGE
    )
  })

  it('uses generic copy when the workflow has project-scoped and system-wide denials', async () => {
    vi.mocked(accessFetchClient.POST)
      .mockResolvedValueOnce({ data: { allowed: false, is_project_scoped: true } })
      .mockResolvedValueOnce({ data: { allowed: false, is_project_scoped: false } })
    const { result } = renderHook(() => useStepTypePermissions(['script_bash', 'wait'], 'project-1'), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isChecking).toBe(false))
    expect(result.current.blockedStepTypes).toHaveLength(2)
    expect(getStepTypePermissionMessage(result.current)).toBe(STEP_TYPE_DENIAL_MESSAGE)
  })

  it('updates both ways after policy or assignment cache invalidation', async () => {
    let allowed = false
    vi.mocked(accessFetchClient.POST).mockImplementation(() => Promise.resolve({ data: { allowed } }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { result } = renderHook(() => useStepTypePermissions(['script_bash'], 'project-1'), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client: queryClient }, children),
    })
    await waitFor(() => expect(result.current.isChecking).toBe(false))
    expect(result.current.canAuthor).toBe(false)
    allowed = true
    act(() => invalidateAuthzCaches(queryClient))
    await waitFor(() => expect(result.current.canAuthor).toBe(true))
    allowed = false
    act(() => invalidateAuthzCaches(queryClient))
    await waitFor(() => expect(result.current.canAuthor).toBe(false))
  })
})

describe('getStepTypePermissionMessage', () => {
  it.each([
    {
      scenario: 'one blocked step type',
      blockedStepTypes: [{ kind: 'wait', label: 'Wait' }],
    },
    {
      scenario: 'multiple blocked step types',
      blockedStepTypes: [
        { kind: 'http_request', label: 'REST API' },
        { kind: 'script_bash', label: 'Bash Script' },
      ],
    },
  ])('uses the same message for $scenario', ({ blockedStepTypes }) => {
    expect(getStepTypePermissionMessage({ blockedStepTypes, isChecking: false, isError: false })).toBe(
      STEP_TYPE_DENIAL_MESSAGE
    )
  })

  it.each([
    [{ isChecking: false, isError: true }, 'Unable to check step-type permissions. Retry the check.'],
    [{ isChecking: true, isError: false }, 'Checking step-type permissions.'],
    [{ isChecking: false, isError: false }, 'Step-type permission is required.'],
  ])('preserves the permission-check message: %j', (status, message) => {
    expect(getStepTypePermissionMessage({ blockedStepTypes: [], ...status })).toBe(message)
  })
})

describe('getStepTypesFromCanvasWorkflow', () => {
  it('collects the distinct step types of the canvas activities and triggers', () => {
    expect(
      getStepTypesFromCanvasWorkflow({
        schema_version: '2.1.0',
        name: 'canvas',
        workflow: {
          activities: [
            { id: 'a1', name: 'a1', type: 'wait', parameters: {} },
            { id: 'a2', name: 'a2', type: 'script_python', parameters: {} },
            { id: 'a3', name: 'a3', type: 'wait', parameters: {} },
          ],
        },
        triggers: [{ id: 't1', name: 't1', type: 'manual_trigger', parameters: {} }],
      })
    ).toEqual(['manual_trigger', 'script_python', 'wait'])
  })

  it('returns undefined while the canvas is not loaded', () => {
    expect(getStepTypesFromCanvasWorkflow(null)).toBeUndefined()
  })

  it('returns an empty list for a canvas with no steps', () => {
    expect(
      getStepTypesFromCanvasWorkflow({
        schema_version: '2.1.0',
        name: 'empty',
        workflow: { activities: [] },
      })
    ).toEqual([])
  })
})
