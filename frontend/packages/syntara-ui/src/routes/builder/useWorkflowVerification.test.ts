import { ActivityTypeEnum } from '@syntara/contracts'
import { renderHook, act, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import {
  useWorkflowVerification,
  extractValidationErrors,
  extractValidationErrorsFromUnknown,
} from './useWorkflowVerification'

const mockShowError = vi.fn()
const mockShowSuccess = vi.fn()
const mockDispatch = vi.fn()
const mockPost = vi.fn()
const mockBuildDefinition = vi.fn<(...args: unknown[]) => Record<string, unknown>>()
const mockGetState = vi.fn<() => Record<string, unknown>>()
const mockSetValidationErrorCount = vi.fn()

vi.mock('../../client', () => ({
  workflowFetchClient: { POST: (...args: unknown[]) => mockPost(...args) as Promise<unknown> },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({ showError: mockShowError, showSuccess: mockShowSuccess }),
}))

vi.mock('../../stores/useWorkflowStore', () => {
  const store = (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ validationErrorCount: mockGetState().validationErrorCount ?? 0 })
  store.getState = () => ({ ...mockGetState(), setValidationErrorCount: mockSetValidationErrorCount })
  return { useWorkflowStore: store }
})

vi.mock('../../utils/apiErrors', () => ({
  getErrorMessage: (err: unknown) => (err instanceof Error ? err.message : 'Unknown error'),
}))

const mockValidateWorkflow =
  vi.fn<
    (...args: unknown[]) => { errors: Array<{ message: string; nodeId?: string; severity?: string; rule?: string }> }
  >()
const mockValidateMinimum = vi.fn<() => Array<{ message: string; nodeId?: string; severity?: string }>>()

vi.mock('./utils/validation/validateWorkflow', () => ({
  validateWorkflow: (...args: unknown[]) => mockValidateWorkflow(...args),
}))

vi.mock('./utils/validation/rules/validateMinimumWorkflow', () => ({
  validateMinimumWorkflow: () => mockValidateMinimum(),
}))

vi.mock('./hooks/useWorkflowEngineDefaults', () => ({
  useWorkflowEngineDefaults: () => ({ defaults: { continueOnFailure: false }, isLoading: false }),
}))

vi.mock('./utils/workflowDefinitionBuilder', () => ({
  buildWorkflowDefinition: (...args: unknown[]) => mockBuildDefinition(...args),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mockGetState.mockReturnValue({
    currentWorkflow: null,
    edges: [],
  })
  mockValidateWorkflow.mockReturnValue({ errors: [] })
  mockValidateMinimum.mockReturnValue([])
})

describe('useWorkflowVerification', () => {
  function renderVerificationHook(options?: { beforeVerify?: () => Promise<boolean> }) {
    return renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, beforeVerify: options?.beforeVerify }))
  }

  const workflowState = {
    currentWorkflow: {
      name: 'Test',
      description: 'desc',
      workflow: {
        activities: [{ type: 'script_python', id: 'n1', name: 'Step 1', parameters: { code: 'print(1)' } }],
      },
      triggers: [{ type: 'manual_trigger', id: 't1' }],
    },
    edges: [{ id: 'e1', source: 't1', target: 'n1', sourceHandle: 'source', targetHandle: 'target' }],
    nodePositions: {},
    _positionsUserModified: false,
  }

  it('explicit Verify passes the current workflow id into the validation context and propagates the self-reference finding with its node id', async () => {
    mockGetState.mockReturnValue(workflowState)
    // A saved Reference Mode Sub-workflow draft routes to the contextual endpoint.
    mockBuildDefinition.mockReturnValue({
      nodes: [{ id: 'call_self', type: ActivityTypeEnum.SUB_WORKFLOW, parameters: { workflow_id: 'wf-1' } }],
      edges: [],
      triggers: [],
    })
    // Simulate the registered self-reference rule firing for the current workflow id.
    mockValidateWorkflow.mockReturnValue({
      errors: [
        {
          message:
            'Sub-workflow step "Call myself" references the workflow it belongs to, which would make the workflow call itself.',
          nodeId: 'call_self',
          severity: 'error',
        },
      ],
    })
    mockPost.mockResolvedValue({ data: { is_valid: true, findings: [] }, error: undefined, response: { ok: true } })

    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())

    expect(mockPost).toHaveBeenCalledWith(
      '/workflows/{workflow_id}/validate',
      expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
    )

    // (a) the explicit Verify action supplies the current workflow id to the validation context
    const context = mockValidateWorkflow.mock.calls[0]?.[2] as { currentWorkflowId?: string } | undefined
    expect(context).toMatchObject({ currentWorkflowId: 'wf-1' })

    // (b)+(c) the finding is propagated through verification result handling, retaining the node id
    await waitFor(() => {
      const setErrors = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      expect(setErrors).toBeDefined()
      const payload = (setErrors![0] as { payload: Array<{ nodeId: string | null }> }).payload
      expect(payload.some((e) => e.nodeId === 'call_self')).toBe(true)
    })
  })

  it('reports a stale child output at the call step and each step that consumes it', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        workflow: {
          activities: [
            { id: 'call_child', name: 'Invoke child', type: 'sub_workflow', parameters: {} },
            {
              id: 'deploy',
              name: 'Deploy',
              type: 'script',
              parameters: { language: 'python', code: 'print("${call_child.outputs.release_tag}")' },
            },
            {
              id: 'notify',
              name: 'Notify',
              type: 'script',
              parameters: { language: 'python', code: 'print("${call_child.outputs.release_tag}")' },
            },
          ],
        },
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        validation_result: {
          findings: [
            {
              message:
                "Parent references child output 'release_tag' which is not declared by the selected Subworkflow Trigger",
              node_id: 'call_child',
              field_path: 'outputs.release_tag',
              severity: 'error',
            },
          ],
        },
      },
      response: { ok: false },
    })

    const { result } = renderHook(() =>
      useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'parent' })
    )
    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(
        mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')
      ).toBe(true)
    })

    const action = mockDispatch.mock.calls.find(
      (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
    )
    const findings = (action?.[0] as { payload: Array<{ nodeId: string | null; nodeName?: string; message: string }> })
      .payload
    expect(findings.map((finding) => finding.nodeId)).toEqual(['call_child', 'deploy', 'notify'])
    expect(findings.map((finding) => finding.nodeName)).toEqual(['Invoke child', 'Deploy', 'Notify'])
    expect(findings[1].message).toContain('Deploy')
    expect(findings[1].message).toContain('release_tag')
    expect(findings[1].message).toContain('Invoke child')
    expect(findings[2].message).toContain('Notify')
    expect(findings[2].message).toContain('release_tag')
    expect(mockSetValidationErrorCount).toHaveBeenCalledWith(3)
    expect(mockShowSuccess).not.toHaveBeenCalled()
  })

  it('names the source Sub-workflow call for each consumer of a stale child output', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        workflow: {
          activities: [
            { id: 'call_staging', name: 'Invoke staging', type: 'sub_workflow', parameters: {} },
            { id: 'call_production', name: 'Invoke production', type: 'sub_workflow', parameters: {} },
            {
              id: 'deploy',
              name: 'Deploy',
              type: 'script',
              parameters: {
                language: 'python',
                code: 'print("${call_staging.outputs.release_tag} ${call_production.outputs.release_tag}")',
              },
            },
          ],
        },
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        validation_result: {
          findings: [
            {
              message:
                "Parent references child output 'release_tag' which is not declared by the selected Subworkflow Trigger",
              node_id: 'call_staging',
              field_path: 'outputs.release_tag',
              severity: 'error',
            },
            {
              message:
                "Parent references child output 'release_tag' which is not declared by the selected Subworkflow Trigger",
              node_id: 'call_production',
              field_path: 'outputs.release_tag',
              severity: 'error',
            },
          ],
        },
      },
      response: { ok: false },
    })

    const { result } = renderHook(() =>
      useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'parent' })
    )
    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(
        mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')
      ).toBe(true)
    })

    const action = mockDispatch.mock.calls.find(
      (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
    )
    const findings = (action?.[0] as { payload: Array<{ nodeId: string | null; message: string }> }).payload
    const deployMessages = findings.filter((finding) => finding.nodeId === 'deploy').map((finding) => finding.message)
    expect(deployMessages).toEqual([
      'Step "Deploy" uses child output "release_tag" from "Invoke staging", which is not declared by the selected Subworkflow Trigger.',
      'Step "Deploy" uses child output "release_tag" from "Invoke production", which is not declared by the selected Subworkflow Trigger.',
    ])
  })

  it('leaves only the remaining consumer linked after another step no longer references the output', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        workflow: {
          activities: [
            { id: 'call_child', name: 'Invoke child', type: 'sub_workflow', parameters: {} },
            {
              id: 'deploy',
              name: 'Deploy',
              type: 'script',
              parameters: { language: 'python', code: 'print("ready")' },
            },
            {
              id: 'notify',
              name: 'Notify',
              type: 'script',
              parameters: { language: 'python', code: 'print("${call_child.outputs.release_tag}")' },
            },
          ],
        },
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        validation_result: {
          findings: [
            {
              message:
                "Parent references child output 'release_tag' which is not declared by the selected Subworkflow Trigger",
              node_id: 'call_child',
              field_path: 'outputs.release_tag',
              severity: 'error',
            },
          ],
        },
      },
      response: { ok: false },
    })

    const { result } = renderHook(() =>
      useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'parent' })
    )
    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(
        mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')
      ).toBe(true)
    })

    const action = mockDispatch.mock.calls.find(
      (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
    )
    const findings = (action?.[0] as { payload: Array<{ nodeId: string | null }> }).payload
    expect(findings.map((finding) => finding.nodeId)).toEqual(['call_child', 'notify'])
  })

  it('closes kebab when no current workflow', () => {
    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_KEBAB_OPEN', payload: false })
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('skips verification when beforeVerify returns false', async () => {
    const beforeVerify = vi.fn().mockResolvedValue(false)
    mockGetState.mockReturnValue(workflowState)
    const { result } = renderVerificationHook({ beforeVerify })

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(beforeVerify).toHaveBeenCalledOnce()
    })
    expect(mockPost).not.toHaveBeenCalled()
    expect(mockDispatch).toHaveBeenCalledWith({ type: 'SET_KEBAB_OPEN', payload: false })
  })

  it('runs verification after beforeVerify returns true', async () => {
    const beforeVerify = vi.fn().mockResolvedValue(true)
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })
    const { result } = renderVerificationHook({ beforeVerify })

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(beforeVerify).toHaveBeenCalledOnce()
      expect(mockPost).toHaveBeenCalled()
    })
  })

  it('preserves previous findings while verification is pending and when the request fails', async () => {
    mockGetState.mockReturnValue({ ...workflowState, validationErrorCount: 1 })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    let rejectRequest: ((error: Error) => void) | undefined
    mockPost.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRequest = reject
      })
    )
    mockDispatch({
      type: 'SET_VALIDATION_ERRORS',
      payload: [
        {
          message: "Parent references child output 'release_tag' which is not declared",
          nodeId: 'invoke_child',
          severity: 'error',
          fieldPath: 'outputs.release_tag',
        },
      ],
    })
    mockDispatch.mockClear()
    mockSetValidationErrorCount.mockClear()

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    expect(result.current.validationErrorCount).toBe(1)
    expect(mockDispatch).not.toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })

    act(() => rejectRequest?.(new Error('Network error')))
    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Verification failed',
        description: 'Network error',
      })
    })
    expect(result.current.validationErrorCount).toBe(1)
    expect(
      mockDispatch.mock.calls.some((call) =>
        ['SET_VALIDATION_ERRORS', 'CLEAR_VALIDATION_ERRORS'].includes((call[0] as { type: string }).type)
      )
    ).toBe(false)
    expect(mockSetValidationErrorCount).not.toHaveBeenCalled()
  })

  it('clears validation errors and shows success alert when workflow is valid', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
      expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow verified' })
    })
  })

  it('dispatches validation errors when workflow is invalid via 200', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [
          { message: 'Node A is disconnected', node_id: 'node-1' },
          { message: 'Missing condition branch', node_id: null },
        ],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          { message: 'Node A is disconnected', nodeId: 'node-1', severity: 'error', fieldPath: null },
          { message: 'Missing condition branch', nodeId: null, severity: 'error', fieldPath: null },
        ],
      })
      expect(mockShowError).not.toHaveBeenCalled()
    })
  })

  it('dispatches validation errors from 400 response with validation_result', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        type: 'https://api.example.com/errors/validation-error',
        title: 'Workflow Definition Invalid',
        detail: 'The workflow definition failed validation',
        code: 'WORKFLOW_DEFINITION_INVALID',
        retryable: false,
        validation_result: {
          findings: [
            { message: 'Workflow must have at least one trigger', node_id: null },
            { message: 'Node config invalid', node_id: 'node-2' },
          ],
        },
      },
      response: { ok: false },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          { message: 'Workflow must have at least one trigger', nodeId: null, severity: 'error', fieldPath: null },
          { message: 'Node config invalid', nodeId: 'node-2', severity: 'error', fieldPath: null },
        ],
      })
    })
  })

  it('shows error toast when 400 response has no validation_result', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        title: 'Server Error',
        detail: 'Internal server error',
      },
      response: { ok: false },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Verification failed',
        description: 'Unknown error',
      })
    })
  })

  it('shows error when build definition throws', () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockImplementation(() => {
      throw new Error('Name is required')
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Verification failed',
      description: 'Name is required',
    })
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('shows error when fetch rejects', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockRejectedValue(new Error('Network error'))

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Verification failed',
        description: 'Network error',
      })
    })
  })

  it('uses fallback defaults when workflow has no triggers, name, or description', async () => {
    mockGetState.mockReturnValue({
      currentWorkflow: {
        workflow: { activities: [] },
      },
      edges: [],
      nodePositions: {},
      _positionsUserModified: false,
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockBuildDefinition).toHaveBeenCalledWith({
        workflowName: 'workflow',
        workflowDescription: '',
        activities: [],
        triggers: [],
        edges: [],
        nodePositions: {},
      })
    })
  })

  it('passes nodePositions when _positionsUserModified is true', async () => {
    const positions = { 'node-1': { x: 100, y: 200 } }
    mockGetState.mockReturnValue({
      ...workflowState,
      nodePositions: positions,
      _positionsUserModified: true,
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockBuildDefinition).toHaveBeenCalledWith({
        workflowName: 'Test',
        workflowDescription: 'desc',
        activities: workflowState.currentWorkflow.workflow.activities,
        triggers: workflowState.currentWorkflow.triggers,
        edges: workflowState.edges,
        nodePositions: positions,
      })
    })
  })

  it('includes nodeName in dispatched errors when activity matches store', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [
          { message: 'Node is disconnected', node_id: 'n1' },
          { message: 'Missing trigger', node_id: null },
        ],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          { message: 'Node is disconnected', nodeId: 'n1', nodeName: 'Step 1', severity: 'error', fieldPath: null },
          { message: 'Missing trigger', nodeId: null, severity: 'error', fieldPath: null },
        ],
      })
    })
  })

  it('includes nodeName in dispatched errors when webhook trigger matches store', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        triggers: [{ type: 'webhook_trigger', id: 'snow_trigger', name: 'Webhook Trigger' }],
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [{ message: "'' should be non-empty", node_id: 'snow_trigger' }],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: "'' should be non-empty",
            nodeId: 'snow_trigger',
            nodeName: 'Webhook Trigger',
            severity: 'error',
            fieldPath: null,
          },
        ],
      })
    })
  })

  it('falls back to the step-type label (not the activity id) on verify findings when the activity has no name', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        workflow: {
          activities: [{ type: 'script_python', id: 'script_no_name', parameters: { code: 'print(1)' } }],
        },
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [{ message: 'Invalid configuration', node_id: 'script_no_name' }],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: 'Invalid configuration',
            nodeId: 'script_no_name',
            nodeName: 'Python Script',
            severity: 'error',
            fieldPath: null,
          },
        ],
      })
    })
  })

  it('falls back to trigger id when the webhook trigger has no name', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        triggers: [{ type: 'eda_trigger', id: 'eda_trigger_1' }],
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [{ message: "'authorized_service_account_ids' is a required property", node_id: 'eda_trigger_1' }],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: "'authorized_service_account_ids' is a required property",
            nodeId: 'eda_trigger_1',
            nodeName: 'eda_trigger_1',
            severity: 'error',
            fieldPath: null,
          },
        ],
      })
    })
  })

  it('maps frontend canvas errors with nodeName and fieldPath for banner display', async () => {
    mockGetState.mockReturnValue({
      ...workflowState,
      currentWorkflow: {
        ...workflowState.currentWorkflow,
        triggers: [{ type: 'webhook_trigger', id: 'snow_trigger', name: 'Webhook Trigger' }],
      },
    })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [
        {
          rule: 'webhook-path',
          message: 'Webhook path required',
          nodeId: 'snow_trigger',
          severity: 'error',
        },
      ],
    })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: 'Webhook path required',
            nodeId: 'snow_trigger',
            nodeName: 'Webhook Trigger',
            severity: 'error',
            fieldPath: null,
            rule: 'webhook-path',
          },
        ],
      })
    })
  })

  describe('onValid callback', () => {
    it('calls onValid callback when workflow is valid', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })

      const onValid = vi.fn()
      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify(onValid))

      await waitFor(() => {
        expect(onValid).toHaveBeenCalledTimes(1)
        expect(mockShowSuccess).not.toHaveBeenCalled()
      })
    })

    it('shows success toast when no onValid callback provided', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })

      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify())

      await waitFor(() => {
        expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow verified' })
      })
    })

    it('does not call onValid when workflow is invalid', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: {
          is_valid: false,
          findings: [{ message: 'Error', node_id: null }],
        },
        error: undefined,
        response: { ok: true },
      })

      const onValid = vi.fn()
      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify(onValid))

      await waitFor(() => {
        expect(onValid).not.toHaveBeenCalled()
      })
    })
  })

  describe('validationErrorCount store updates', () => {
    it('sets validationErrorCount to 0 on valid response', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })

      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify())

      await waitFor(() => {
        expect(mockSetValidationErrorCount).toHaveBeenCalledWith(0)
      })
    })

    it.each([
      {
        message: 'The selected child workflow has no published version',
        fieldPath: 'parameters.workflow_id',
      },
      {
        message:
          "Parent references child output 'release.tag' which is not declared by the selected Subworkflow Trigger",
        fieldPath: 'outputs.release.tag',
      },
    ])(
      'blocks publish when a known Sub-workflow reference is invalid at $fieldPath',
      async ({ message, fieldPath }) => {
        mockGetState.mockReturnValue({
          ...workflowState,
          currentWorkflow: {
            ...workflowState.currentWorkflow,
            workflow: {
              ...workflowState.currentWorkflow.workflow,
              activities: [
                { id: 'child-step', name: 'Invoke child', type: ActivityTypeEnum.SUB_WORKFLOW, parameters: {} },
              ],
            },
          },
        })
        mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
        mockPost.mockResolvedValue({
          data: {
            is_valid: false,
            findings: [{ message, node_id: 'child-step', severity: 'error', field_path: fieldPath }],
          },
          error: undefined,
          response: { ok: true },
        })

        const onValid = vi.fn()
        const { result } = renderVerificationHook()

        act(() => result.current.handleVerify(onValid))

        await waitFor(() => {
          expect(mockDispatch).toHaveBeenCalledWith({
            type: 'SET_VALIDATION_ERRORS',
            payload: [{ message, nodeId: 'child-step', nodeName: 'Invoke child', severity: 'error', fieldPath }],
          })
          expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
          expect(onValid).not.toHaveBeenCalled()
        })
      }
    )

    it('blocks publish validation when a required Sub-workflow input is known to be missing', async () => {
      mockGetState.mockReturnValue({
        ...workflowState,
        currentWorkflow: {
          ...workflowState.currentWorkflow,
          workflow: {
            ...workflowState.currentWorkflow.workflow,
            activities: [
              { id: 'child-step', name: 'Invoke child', type: ActivityTypeEnum.SUB_WORKFLOW, parameters: {} },
            ],
          },
        },
      })
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: {
          is_valid: false,
          findings: [
            {
              message: "The selected child workflow requires input 'release_tag', not provided in input_mapping",
              node_id: 'child-step',
              severity: 'error',
              field_path: 'parameters.input_mapping.release_tag',
            },
          ],
        },
        error: undefined,
        response: { ok: true },
      })

      const onValid = vi.fn()
      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify(onValid))

      await waitFor(() => {
        expect(mockDispatch).toHaveBeenCalledWith({
          type: 'SET_VALIDATION_ERRORS',
          payload: [
            {
              message: "The selected child workflow requires input 'release_tag', not provided in input_mapping",
              nodeId: 'child-step',
              nodeName: 'Invoke child',
              severity: 'error',
              fieldPath: 'parameters.input_mapping.release_tag',
            },
          ],
        })
        expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
        expect(onValid).not.toHaveBeenCalled()
      })
    })

    it('keeps definition warnings blocking publish', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: {
          is_valid: true,
          findings: [{ message: 'Approval fallback has no effect', node_id: 'n1', severity: 'warning' }],
        },
        error: undefined,
        response: { ok: true },
      })

      const onValid = vi.fn()
      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify(onValid))

      await waitFor(() => {
        expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
        expect(onValid).not.toHaveBeenCalled()
      })
    })

    it('sets validationErrorCount on invalid response', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: {
          is_valid: false,
          findings: [{ message: 'Error', node_id: null }],
        },
        error: undefined,
        response: { ok: true },
      })

      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify())

      await waitFor(() => {
        expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
      })
    })

    it('sets validationErrorCount on error with validation_result', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: undefined,
        error: {
          validation_result: {
            findings: [{ message: 'Error', node_id: null }],
          },
        },
        response: { ok: false },
      })

      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify())

      await waitFor(() => {
        expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
      })
    })

    it('shows error and returns early on error without validation_result', async () => {
      mockGetState.mockReturnValue(workflowState)
      mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
      mockPost.mockResolvedValue({
        data: undefined,
        error: {
          title: 'Server Error',
          detail: 'Internal server error',
        },
        response: { ok: false },
      })

      const { result } = renderVerificationHook()

      act(() => result.current.handleVerify())

      await waitFor(() => {
        expect(mockShowError).toHaveBeenCalledWith({
          title: 'Verification failed',
          description: 'Unknown error',
        })
      })
      expect(mockShowSuccess).not.toHaveBeenCalled()
    })

    it('returns validationErrorCount from the store', () => {
      const { result } = renderVerificationHook()

      expect(result.current.validationErrorCount).toBe(0)
    })
  })
})

describe('silent mode', () => {
  function renderVerificationHook() {
    return renderHook(() => useWorkflowVerification({ dispatch: mockDispatch }))
  }

  const workflowState = {
    currentWorkflow: {
      name: 'Test',
      description: 'desc',
      workflow: { activities: [] },
      triggers: [{ type: 'manual_trigger', id: 't1' }],
    },
    edges: [],
    nodePositions: {},
    _positionsUserModified: false,
  }

  it('does not show error toast in silent mode when backend returns error without validation_result', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: undefined,
      error: { title: 'Server Error', detail: 'Internal server error' },
      response: { ok: false },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerifySilent())

    await waitFor(() => {
      expect(mockShowError).not.toHaveBeenCalled()
      expect(mockShowSuccess).not.toHaveBeenCalled()
    })
  })

  it('does not show success toast in silent mode when workflow is valid', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerifySilent())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
      expect(mockShowSuccess).not.toHaveBeenCalled()
    })
  })

  it('does not show error toast in silent mode when fetch rejects', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockRejectedValue(new Error('Network error'))

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerifySilent())

    await waitFor(() => {
      expect(mockShowError).not.toHaveBeenCalled()
    })
  })
})

describe('frontend and backend error merging', () => {
  function renderVerificationHook() {
    return renderHook(() => useWorkflowVerification({ dispatch: mockDispatch }))
  }

  const workflowState = {
    currentWorkflow: {
      name: 'Test',
      description: 'desc',
      workflow: {
        activities: [{ type: 'script_python', id: 'n1', name: 'Step 1', parameters: {} }],
      },
      triggers: [{ type: 'manual_trigger', id: 't1' }],
    },
    edges: [{ id: 'e1', source: 't1', target: 'n1' }],
    nodePositions: {},
    _positionsUserModified: false,
  }

  it('merges frontend errors with backend errors', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [{ message: 'Dangling node', nodeId: 'n1', severity: 'error' }],
    })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [{ message: 'Graph cycle detected', node_id: null }],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      const setCall = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      expect(setCall).toBeDefined()
      const payload = (setCall![0] as { payload: Array<{ message: string }> }).payload
      expect(payload).toHaveLength(2)
      expect(payload[0].message).toBe('Dangling node')
      expect(payload[1].message).toBe('Graph cycle detected')
    })
  })

  it('preserves previous child-contract findings when backend verification fails without validation_result', async () => {
    mockGetState.mockReturnValue({ ...workflowState, validationErrorCount: 1 })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [{ message: 'Dangling node', nodeId: 'n1', severity: 'error' }],
    })
    mockPost.mockResolvedValue({
      data: undefined,
      error: { title: 'Server Error', detail: 'Internal server error' },
      response: { ok: false },
    })
    mockDispatch({
      type: 'SET_VALIDATION_ERRORS',
      payload: [
        {
          message: "Parent references child output 'release_tag' which is not declared",
          nodeId: 'call_child',
          severity: 'error',
          fieldPath: 'outputs.release_tag',
        },
      ],
    })
    mockDispatch.mockClear()
    mockSetValidationErrorCount.mockClear()

    const { result } = renderVerificationHook()
    expect(result.current.validationErrorCount).toBe(1)

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Verification failed',
        description: 'Unknown error',
      })
    })
    expect(result.current.validationErrorCount).toBe(1)
    expect(mockDispatch).not.toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
    expect(mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')).toBe(
      false
    )
    expect(mockSetValidationErrorCount).not.toHaveBeenCalled()
  })

  it('applies frontend findings on a cold verify when the backend fails without validation_result', async () => {
    mockGetState.mockReturnValue({ ...workflowState, validationErrorCount: 0 })
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [{ message: 'Dangling node', nodeId: 'n1', severity: 'error' }],
    })
    mockPost.mockResolvedValue({
      data: undefined,
      error: { title: 'Server Error', detail: 'Internal server error' },
      response: { ok: false },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Verification failed',
        description: 'Unknown error',
      })
    })
    expect(mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')).toBe(
      true
    )
    const setCall = mockDispatch.mock.calls.find(
      (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
    )
    const payload = (setCall![0] as { payload: Array<{ message: string }> }).payload
    expect(payload.some((finding) => finding.message === 'Dangling node')).toBe(true)
  })

  it('handleVerifySilent records form step findings for the Run gate', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [
        {
          message: 'Form "Survey": Value name is required',
          nodeId: 'form-1',
          severity: 'error',
          rule: 'form-prompt-form-definition',
        },
      ],
    })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerifySilent())

    await waitFor(() => {
      expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
      const setCall = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      expect(setCall).toBeDefined()
      const payload = (setCall![0] as { payload: Array<{ message: string; nodeId: string | null }> }).payload
      expect(payload[0]?.nodeId).toBe('form-1')
      expect(payload[0]?.message).toContain('Survey')
      expect(mockShowSuccess).not.toHaveBeenCalled()
    })
  })

  it('handleVerifySilent records form trigger findings for the Run gate', async () => {
    mockGetState.mockReturnValue(workflowState)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockValidateWorkflow.mockReturnValue({
      errors: [
        {
          message: 'Form trigger "Intake": At least one form field is required',
          nodeId: 'trigger-1',
          severity: 'error',
          rule: 'form-trigger-form-definition',
        },
      ],
    })
    mockPost.mockResolvedValue({
      data: { is_valid: true, findings: [] },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerifySilent())

    await waitFor(() => {
      expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1)
      const setCall = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      const payload = (setCall![0] as { payload: Array<{ nodeId: string | null }> }).payload
      expect(payload[0]?.nodeId).toBe('trigger-1')
    })
  })
})

describe('extractValidationErrors', () => {
  it('extracts errors from validation_result findings', () => {
    const err = {
      validation_result: {
        findings: [
          { message: 'Error 1', node_id: 'node-1' },
          { message: 'Error 2', node_id: null },
        ],
      },
    }
    const result = extractValidationErrors(err)
    expect(result).toEqual([
      { message: 'Error 1', nodeId: 'node-1', severity: 'error', fieldPath: null },
      { message: 'Error 2', nodeId: null, severity: 'error', fieldPath: null },
    ])
  })

  it('returns null when no validation_result', () => {
    expect(extractValidationErrors({ title: 'Error' })).toBeNull()
  })

  it('returns null for undefined input', () => {
    expect(extractValidationErrors(undefined)).toBeNull()
  })

  it('returns empty array when validation_result has empty findings', () => {
    expect(extractValidationErrors({ validation_result: { findings: [] } })).toEqual([])
  })

  it('returns null when validation_result has no findings field', () => {
    expect(extractValidationErrors({ validation_result: { is_valid: false } })).toBeNull()
  })

  it('maps severity from findings', () => {
    const err = {
      validation_result: {
        findings: [
          { message: 'Some warning', node_id: 'node-5', severity: 'warning' },
          { message: 'Some error', node_id: null },
        ],
      },
    }
    const result = extractValidationErrors(err)
    expect(result).toEqual([
      { message: 'Some warning', nodeId: 'node-5', severity: 'warning', fieldPath: null },
      { message: 'Some error', nodeId: null, severity: 'error', fieldPath: null },
    ])
  })
})

describe('extractValidationErrorsFromUnknown', () => {
  it('reads validation_result from the top-level error body', () => {
    mockGetState.mockReturnValue({
      currentWorkflow: {
        workflow: {
          activities: [{ id: 'script3', name: 'Orphan Script', type: 'script_python' }],
        },
      },
    })
    const result = extractValidationErrorsFromUnknown({
      detail: 'The workflow definition failed validation',
      validation_result: {
        findings: [{ message: "Node 'script3' is unreachable from any trigger", node_id: 'script3' }],
      },
    })
    expect(result).toEqual([
      expect.objectContaining({
        message: 'Step "Orphan Script" is unreachable from any trigger',
        nodeId: 'script3',
        nodeName: 'Orphan Script',
      }),
    ])
  })

  it('resolves webhook trigger names from the store', () => {
    mockGetState.mockReturnValue({
      currentWorkflow: {
        workflow: { activities: [] },
        triggers: [{ id: 'snow_trigger', name: 'Webhook Trigger', type: 'webhook_trigger' }],
      },
    })
    const result = extractValidationErrorsFromUnknown({
      detail: 'The workflow definition failed validation',
      validation_result: {
        findings: [{ message: "'' should be non-empty", node_id: 'snow_trigger' }],
      },
    })
    expect(result).toEqual([
      expect.objectContaining({
        message: "'' should be non-empty",
        nodeId: 'snow_trigger',
        nodeName: 'Webhook Trigger',
      }),
    ])
  })

  it('keeps raw node ids in findings when the activity name is unknown', () => {
    mockGetState.mockReturnValue({ currentWorkflow: { workflow: { activities: [] } } })
    const result = extractValidationErrorsFromUnknown({
      detail: 'The workflow definition failed validation',
      validation_result: {
        findings: [{ message: "Node 'script3' is unreachable from any trigger", node_id: 'script3' }],
      },
    })
    expect(result).toEqual([
      expect.objectContaining({
        message: "Node 'script3' is unreachable from any trigger",
        nodeId: 'script3',
      }),
    ])
  })

  it('unwraps openapi-fetch cause wrappers', () => {
    const result = extractValidationErrorsFromUnknown({
      cause: {
        detail: 'The workflow definition failed validation',
        validation_result: {
          findings: [{ message: 'Step is not connected', node_id: 'n1' }],
        },
      },
    })
    expect(result?.[0]?.message).toBe('Step is not connected')
  })

  it('returns null when no nested validation_result is present', () => {
    expect(extractValidationErrorsFromUnknown({ detail: 'boom' })).toBeNull()
    expect(extractValidationErrorsFromUnknown(undefined)).toBeNull()
  })
})

describe('verification of incomplete nodes', () => {
  function renderVerificationHook() {
    return renderHook(() => useWorkflowVerification({ dispatch: mockDispatch }))
  }

  const workflowWithNodes = {
    currentWorkflow: {
      name: 'Test',
      description: 'desc',
      workflow: {
        activities: [
          { id: 'script-1', name: 'Empty Script', type: 'script_python', parameters: {} },
          { id: 'script-2', name: 'Empty Script2', type: 'script_python', parameters: {} },
        ],
      },
      triggers: [{ id: 'trigger-1', type: 'manual_trigger', parameters: {} }],
    },
    edges: [
      { id: 'e1', source: 'trigger-1', target: 'script-1' },
      { id: 'e2', source: 'script-1', target: 'script-2' },
    ],
    nodePositions: {},
    _positionsUserModified: false,
  }

  it('dispatches per-node errors for multiple incomplete nodes', async () => {
    mockGetState.mockReturnValue(workflowWithNodes)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [
          { message: 'Node configuration is incomplete', node_id: 'script-1' },
          { message: 'Node configuration is incomplete', node_id: 'script-2' },
        ],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: 'Node configuration is incomplete',
            nodeId: 'script-1',
            nodeName: 'Empty Script',
            severity: 'error',
            fieldPath: null,
          },
          {
            message: 'Node configuration is incomplete',
            nodeId: 'script-2',
            nodeName: 'Empty Script2',
            severity: 'error',
            fieldPath: null,
          },
        ],
      })
      expect(mockSetValidationErrorCount).toHaveBeenCalledWith(2)
    })
  })

  it('dispatches errors and warnings separately for incomplete nodes', async () => {
    mockGetState.mockReturnValue(workflowWithNodes)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [
          { message: 'Missing required field: code', node_id: 'script-1', severity: 'error' },
          { message: 'Script has no error handling', node_id: 'script-2', severity: 'warning' },
        ],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: 'Missing required field: code',
            nodeId: 'script-1',
            nodeName: 'Empty Script',
            severity: 'error',
            fieldPath: null,
          },
          {
            message: 'Script has no error handling',
            nodeId: 'script-2',
            nodeName: 'Empty Script2',
            severity: 'warning',
            fieldPath: null,
          },
        ],
      })
      expect(mockSetValidationErrorCount).toHaveBeenCalledWith(2)
    })
  })

  it('sets validationErrorCount to total number of issues from backend', async () => {
    mockGetState.mockReturnValue(workflowWithNodes)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockResolvedValue({
      data: {
        is_valid: false,
        findings: [
          { message: 'Error 1', node_id: 'script-1' },
          { message: 'Error 2', node_id: 'script-2' },
          { message: 'Global error', node_id: null },
        ],
      },
      error: undefined,
      response: { ok: true },
    })

    const { result } = renderVerificationHook()

    act(() => result.current.handleVerify())

    await waitFor(() => {
      expect(mockSetValidationErrorCount).toHaveBeenCalledWith(3)
    })
  })

  it('ignores an older Verify response that arrives after the latest response', async () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise
      })
      return { promise, resolve }
    }

    mockGetState.mockReturnValue(workflowWithNodes)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    const olderRequest = deferred<{
      data?: { is_valid?: boolean; findings?: Array<{ message: string }> }
      error?: unknown
      response: { ok: boolean }
    }>()
    const latestRequest = deferred<{
      data?: { is_valid?: boolean; findings?: Array<{ message: string; node_id?: string }> }
      error?: unknown
      response: { ok: boolean }
    }>()
    mockPost.mockReturnValueOnce(olderRequest.promise).mockReturnValueOnce(latestRequest.promise)

    const onOlderRequestValid = vi.fn()
    const { result } = renderVerificationHook()
    act(() => result.current.handleVerify(onOlderRequestValid))
    act(() => result.current.handleVerify())

    await act(() => {
      latestRequest.resolve({
        data: { is_valid: false, findings: [{ message: 'Latest permission denial', node_id: 'script-1' }] },
        error: undefined,
        response: { ok: true },
      })
      return latestRequest.promise
    })
    await waitFor(() => expect(mockSetValidationErrorCount).toHaveBeenCalledWith(1))

    await act(() => {
      olderRequest.resolve({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })
      return olderRequest.promise
    })

    const errorActions = mockDispatch.mock.calls.filter(
      (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
    )
    expect(errorActions).toHaveLength(1)
    expect((errorActions[0]?.[0] as { payload: Array<{ message: string }> }).payload[0]?.message).toBe(
      'Latest permission denial'
    )
    expect(mockSetValidationErrorCount).toHaveBeenLastCalledWith(1)
    expect(onOlderRequestValid).not.toHaveBeenCalled()
    expect(mockShowSuccess).not.toHaveBeenCalled()
    expect(result.current.isVerifying).toBe(false)
  })

  it('ignores a Verify result when the draft changes before the response arrives', async () => {
    let resolveRequest!: (value: {
      data?: { is_valid?: boolean; findings?: Array<{ message: string }> }
      error?: unknown
      response: { ok: boolean }
    }) => void
    const request = new Promise<{
      data?: { is_valid?: boolean; findings?: Array<{ message: string }> }
      error?: unknown
      response: { ok: boolean }
    }>((resolve) => {
      resolveRequest = resolve
    })

    mockGetState.mockReturnValue(workflowWithNodes)
    mockBuildDefinition.mockReturnValue({ nodes: [], edges: [], triggers: [] })
    mockPost.mockReturnValue(request)

    const { result } = renderVerificationHook()
    act(() => result.current.handleVerify())

    mockBuildDefinition.mockReturnValue({ nodes: [{ id: 'changed' }], edges: [], triggers: [] })
    await act(() => {
      resolveRequest({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })
      return request
    })

    expect(mockDispatch).not.toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
    expect(mockDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'SET_VALIDATION_ERRORS' }))
    expect(mockSetValidationErrorCount).not.toHaveBeenCalled()
    expect(mockShowSuccess).not.toHaveBeenCalled()
    expect(result.current.isVerifying).toBe(false)
  })

  it('accepts the Verify result after a layout-only change so Publish can continue', async () => {
    let resolveRequest!: (value: {
      data?: { is_valid?: boolean; findings?: Array<{ message: string }> }
      error?: unknown
      response: { ok: boolean }
    }) => void
    const request = new Promise<{
      data?: { is_valid?: boolean; findings?: Array<{ message: string }> }
      error?: unknown
      response: { ok: boolean }
    }>((resolve) => {
      resolveRequest = resolve
    })
    let currentState = {
      ...workflowWithNodes,
      nodePositions: { 'script-1': { x: 10, y: 20 } },
    }
    mockGetState.mockImplementation(() => currentState)
    mockBuildDefinition.mockImplementation((...args: unknown[]) => {
      const { nodePositions } = args[0] as { nodePositions?: Record<string, { x: number; y: number }> }
      return {
        nodes: [
          {
            id: 'script-1',
            ...(nodePositions?.['script-1'] ? { position: nodePositions['script-1'] } : {}),
          },
        ],
        edges: [],
        triggers: [],
      }
    })
    mockPost.mockReturnValue(request)

    const onValid = vi.fn()
    const { result } = renderVerificationHook()
    act(() => result.current.handleVerify(onValid))

    currentState = {
      ...currentState,
      nodePositions: { 'script-1': { x: 200, y: 300 } },
    }
    await act(() => {
      resolveRequest({
        data: { is_valid: true, findings: [] },
        error: undefined,
        response: { ok: true },
      })
      return request
    })

    expect(onValid).toHaveBeenCalledOnce()
    expect(mockDispatch).toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
    expect(mockShowError).not.toHaveBeenCalled()
    expect(result.current.isVerifying).toBe(false)
  })
})

// --- Validation endpoint selection (Sub-workflow-only predicate) ----------------------------------
// The builder is mocked, so the serialized definition.nodes returned here is exactly what both the
// request body and the endpoint predicate are derived from - guaranteeing they cannot diverge.

describe('validation endpoint selection', () => {
  const STATELESS = '/workflows/validate'
  const CONTEXTUAL = '/workflows/{workflow_id}/validate'

  const SCRIPT_NODE = { id: 'n1', type: 'script_python', parameters: { code: "print('x')" } }
  const SUB_WORKFLOW_NODE = {
    id: 'sw1',
    type: ActivityTypeEnum.SUB_WORKFLOW,
    parameters: { workflow_id: 'child-1', trigger_node_id: 'tr-1' },
  }
  const baseState = {
    currentWorkflow: {
      name: 'Test',
      description: '',
      workflow: { activities: [] },
      triggers: [{ type: 'manual_trigger', id: 't1' }],
    },
    edges: [],
    nodePositions: {},
    _positionsUserModified: false,
  }

  function mockDraft(nodes: Array<Record<string, unknown>>): void {
    mockGetState.mockReturnValue(baseState)
    mockBuildDefinition.mockReturnValue({ nodes, edges: [], triggers: [] })
    mockPost.mockResolvedValue({ data: { is_valid: true, findings: [] }, error: undefined, response: { ok: true } })
  }

  it('saved standard workflow uses the stateless endpoint', async () => {
    mockDraft([SCRIPT_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(STATELESS, expect.anything()))
    expect(mockPost).not.toHaveBeenCalledWith(CONTEXTUAL, expect.anything())
  })

  it('unsaved standard workflow uses the stateless endpoint', async () => {
    mockDraft([SCRIPT_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(STATELESS, expect.anything()))
    expect(mockPost).not.toHaveBeenCalledWith(CONTEXTUAL, expect.anything())
  })

  it('saved Reference Mode Sub-workflow uses the contextual endpoint', async () => {
    mockDraft([SUB_WORKFLOW_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        CONTEXTUAL,
        expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
      )
    )
  })

  it('mixed workflow with a Sub-workflow and other node types uses the contextual endpoint', async () => {
    mockDraft([SCRIPT_NODE, SUB_WORKFLOW_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        CONTEXTUAL,
        expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
      )
    )
  })

  it('adding a Sub-workflow node switches selection from stateless to contextual', async () => {
    mockDraft([SCRIPT_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith(STATELESS, expect.anything()))

    mockBuildDefinition.mockReturnValue({ nodes: [SCRIPT_NODE, SUB_WORKFLOW_NODE], edges: [], triggers: [] })
    act(() => result.current.handleVerify())
    await waitFor(() =>
      expect(mockPost).toHaveBeenLastCalledWith(
        CONTEXTUAL,
        expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
      )
    )
  })

  it('removing the last Sub-workflow node restores stateless validation', async () => {
    mockDraft([SUB_WORKFLOW_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith(CONTEXTUAL, expect.anything()))

    mockBuildDefinition.mockReturnValue({ nodes: [SCRIPT_NODE], edges: [], triggers: [] })
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith(STATELESS, expect.anything()))
  })

  it('embedded workflow inlined as ordinary nodes keeps the stateless endpoint', async () => {
    // Embed inlines the child steps as regular nodes (no sub_workflow type); there is no live
    // child contract to resolve, so the stateless endpoint is retained.
    mockDraft([SCRIPT_NODE, { id: 'embedded', type: 'script_bash', parameters: { code: 'echo hi' } }])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(STATELESS, expect.anything()))
    expect(mockPost).not.toHaveBeenCalledWith(CONTEXTUAL, expect.anything())
  })

  it('a draft that still contains a live Reference Mode node uses the contextual endpoint', async () => {
    mockDraft([{ id: 'embedded', type: 'script_bash', parameters: {} }, SUB_WORKFLOW_NODE])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        CONTEXTUAL,
        expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
      )
    )
  })

  it('existing external-reference workflow without Sub-workflow nodes keeps the stateless endpoint', async () => {
    // Cross-workflow output references live in node parameters, not as sub_workflow nodes, so Verify
    // behaviour for these workflows is unchanged from before the feature.
    mockDraft([{ id: 'n1', type: 'script_python', parameters: { code: '${other_wf.outputs.value}' } }])
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith(STATELESS, expect.anything()))
    expect(mockPost).not.toHaveBeenCalledWith(CONTEXTUAL, expect.anything())
  })
})

// --- Contextual validation response handling -----------------------------------------------------

describe('contextual validation response handling', () => {
  const SUB_WORKFLOW_NODE = {
    id: 'sw1',
    type: ActivityTypeEnum.SUB_WORKFLOW,
    parameters: { workflow_id: 'child-1', trigger_node_id: 'tr-1' },
  }
  const baseState = {
    currentWorkflow: {
      name: 'Test',
      description: '',
      workflow: { activities: [] },
      triggers: [{ type: 'manual_trigger', id: 't1' }],
    },
    edges: [],
    nodePositions: {},
    _positionsUserModified: false,
  }

  function mockSubWorkflowDraft(): void {
    mockGetState.mockReturnValue(baseState)
    mockBuildDefinition.mockReturnValue({ nodes: [SUB_WORKFLOW_NODE], edges: [], triggers: [] })
  }

  it('handles a successful contextual HTTP 200 response', async () => {
    mockSubWorkflowDraft()
    mockPost.mockResolvedValue({ data: { is_valid: true, findings: [] }, error: undefined, response: { ok: true } })
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith(
        '/workflows/{workflow_id}/validate',
        expect.objectContaining({ params: { path: { workflow_id: 'wf-1' } } })
      )
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'CLEAR_VALIDATION_ERRORS' })
      expect(mockShowSuccess).toHaveBeenCalledWith({ title: 'Workflow verified' })
    })
  })

  it('extracts findings from a real contextual HTTP 422 problem+json response', async () => {
    mockSubWorkflowDraft()
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        type: 'https://api.example.com/errors/validation-error',
        title: 'Workflow Definition Invalid',
        detail: 'The workflow definition failed validation',
        code: 'WORKFLOW_DEFINITION_INVALID',
        retryable: false,
        validation_result: {
          is_valid: false,
          error_count: 1,
          warning_count: 0,
          findings: [
            {
              message: "Child output 'release_tag' is no longer published by the referenced workflow",
              node_id: 'sw1',
              severity: 'error',
              field_path: 'outputs.release_tag',
            },
          ],
        },
      },
      response: { ok: false },
    })
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => {
      expect(mockDispatch).toHaveBeenCalledWith({
        type: 'SET_VALIDATION_ERRORS',
        payload: [
          {
            message: "Child output 'release_tag' is no longer published by the referenced workflow",
            nodeId: 'sw1',
            severity: 'error',
            fieldPath: 'outputs.release_tag',
          },
        ],
      })
      expect(mockShowError).not.toHaveBeenCalled()
    })
  })

  it('surfaces findings for an incompletely configured Sub-workflow node', async () => {
    mockSubWorkflowDraft()
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        code: 'WORKFLOW_DEFINITION_INVALID',
        validation_result: {
          is_valid: false,
          error_count: 1,
          warning_count: 0,
          findings: [
            {
              message: 'Sub-workflow step is missing a required input mapping',
              node_id: 'sw1',
              severity: 'error',
              field_path: 'input_mapping',
            },
          ],
        },
      },
      response: { ok: false },
    })
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => {
      const setCall = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      expect(setCall).toBeDefined()
      const payload = (setCall![0] as { payload: Array<{ nodeId: string | null }> }).payload
      expect(payload.some((e) => e.nodeId === 'sw1')).toBe(true)
    })
  })

  it('treats an authorization failure as a verification error, not validation findings', async () => {
    // No validation_result envelope -> handled as a generic verification failure, never parsed into
    // per-node validation findings. This keeps authz failures distinct from definition-invalid 422s.
    mockSubWorkflowDraft()
    mockPost.mockResolvedValue({
      data: undefined,
      error: {
        type: 'https://api.example.com/errors/forbidden',
        title: 'Forbidden',
        detail: 'No read access to a referenced child',
        code: 'FORBIDDEN',
        retryable: false,
      },
      response: { ok: false },
    })
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() =>
      expect(mockShowError).toHaveBeenCalledWith({ title: 'Verification failed', description: 'Unknown error' })
    )
    expect(mockDispatch.mock.calls.some((call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS')).toBe(
      false
    )
  })

  it('keeps dangling output references detectable after the Sub-workflow node is removed', async () => {
    // Node removed -> stateless endpoint, but a consumer still references its output; ordinary
    // reference validation must still surface the dangling reference.
    mockGetState.mockReturnValue(baseState)
    mockBuildDefinition.mockReturnValue({
      nodes: [{ id: 'consumer', type: 'script_python', parameters: {} }],
      edges: [],
      triggers: [],
    })
    mockValidateWorkflow.mockReturnValue({
      errors: [
        { message: 'Reference to nonexistent step "sw1.outputs.release_tag"', nodeId: 'consumer', severity: 'error' },
      ],
    })
    mockPost.mockResolvedValue({ data: { is_valid: true, findings: [] }, error: undefined, response: { ok: true } })
    const { result } = renderHook(() => useWorkflowVerification({ dispatch: mockDispatch, currentWorkflowId: 'wf-1' }))
    act(() => result.current.handleVerify())
    await waitFor(() => {
      expect(mockPost).toHaveBeenCalledWith('/workflows/validate', expect.anything())
      const setCall = mockDispatch.mock.calls.find(
        (call) => (call[0] as { type: string }).type === 'SET_VALIDATION_ERRORS'
      )
      expect(setCall).toBeDefined()
      const payload = (setCall![0] as { payload: Array<{ message: string }> }).payload
      expect(payload.some((e) => e.message.includes('nonexistent step'))).toBe(true)
    })
  })
})
