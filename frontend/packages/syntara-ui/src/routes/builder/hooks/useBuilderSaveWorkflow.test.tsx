import { ActivityTypeEnum } from '@syntara/contracts'
import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, type MockedFunction } from 'vitest'

import { createEmptyFormDefinition } from '../../../components/forms/formFieldBuilder/createDefaultField'
import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { expectStringContaining } from '../../../test/test-helpers'
import { detachPromise } from '../../../utils/detachPromise'

import type { UseBuilderSaveWorkflowParams } from './useBuilderSaveWorkflow'
import { useBuilderSaveWorkflow } from './useBuilderSaveWorkflow'

const mockResolveResponderEligibility = vi.fn<(...args: unknown[]) => Promise<unknown>>()

vi.mock('../step-forms/responderEligibilityQueries', () => ({
  resolveResponderEligibility: (...args: unknown[]) => mockResolveResponderEligibility(...args),
  resolveResponderEligibilityForActivities: (...args: unknown[]) => {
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
  },
}))

vi.mock('./useWorkflowEngineDefaults', () => ({
  useWorkflowEngineDefaults: () => ({ defaults: { continueOnFailure: false }, isLoading: false }),
}))

type CreateWorkflow = UseBuilderSaveWorkflowParams['createWorkflow']
type UpdateWorkflow = UseBuilderSaveWorkflowParams['updateWorkflow']
type CreateResponse = Parameters<NonNullable<NonNullable<Parameters<CreateWorkflow>[1]>['onSuccess']>>[0]
type UpdateResponse = Parameters<NonNullable<NonNullable<Parameters<UpdateWorkflow>[1]>['onSuccess']>>[0]

const baseCreateResponse: CreateResponse = {
  id: 'test-id',
  name: 'test-wf',
  current_version: 1,
  is_enabled: true,
  created_by: { id: 'u-1', name: 'user-1', type: 'user' },
  project_id: 'proj-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

const baseUpdateResponse: UpdateResponse = {
  ...baseCreateResponse,
  version: {
    id: 'ver-1',
    workflow_id: 'test-id',
    version: 1,
    schema_version: '2.1.0',
    created_by: { id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', name: 'demo', type: 'user' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    workflow_definition: { schema_version: '2.1.0', name: 'test-wf', triggers: [], nodes: [], edges: [] },
  },
}

function createResponse(overrides: Partial<CreateResponse> = {}): CreateResponse {
  return { ...baseCreateResponse, ...overrides }
}

function updateResponse(overrides: Partial<UpdateResponse> = {}): UpdateResponse {
  return { ...baseUpdateResponse, ...overrides }
}

function minimalWorkflow(overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    schema_version: '2.1.0',
    name: 'test-wf',
    description: 'd',
    workflow: { activities: [] },
    ...overrides,
  }
}

function buildParams(overrides: Partial<UseBuilderSaveWorkflowParams> = {}): UseBuilderSaveWorkflowParams {
  return {
    currentWorkflow: minimalWorkflow(),
    workflowName: 'test-wf',
    workflowDescription: 'd',
    workflowId: null,
    isNew: true,
    /** Create path requires a project; tests that assert missing-project behavior override with `null`. */
    selectedProject: { id: 'default-test-project' },
    workflowsListResources: undefined,
    queryClient: {
      invalidateQueries: vi.fn().mockResolvedValue(undefined),
    } as unknown as UseBuilderSaveWorkflowParams['queryClient'],
    setLocation: vi.fn(),
    showSuccess: vi.fn(),
    showWarning: vi.fn(),
    showError: vi.fn(),
    markClean: vi.fn(),
    expectedVersion: null,
    createWorkflow: vi.fn(),
    updateWorkflow: vi.fn(),
    ...overrides,
  }
}

describe('useBuilderSaveWorkflow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolveResponderEligibility.mockResolvedValue(undefined)
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [{ type: 'script_python', id: 'script3', name: 'Orphan Script', parameters: {} }],
        },
      }),
    })
  })

  it('returns false and shows error when there is no current workflow', async () => {
    const showError = vi.fn()
    const { result } = renderHook(() => useBuilderSaveWorkflow(buildParams({ currentWorkflow: null, showError })))

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith({ title: 'Failed to save workflow', description: 'No workflow to save' })
  })

  it('returns false and shows danger toast when create path has no project', async () => {
    const showError = vi.fn()
    const onMissingProjectForCreate = vi.fn()
    const createWorkflow = vi.fn()
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          showError,
          onMissingProjectForCreate,
          isNew: true,
          selectedProject: null,
          workflowId: null,
          createWorkflow,
        })
      )
    )

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith({
      title: 'Project required',
      description: 'Select a project to save this workflow.',
    })
    expect(onMissingProjectForCreate).toHaveBeenCalledOnce()
    expect(createWorkflow).not.toHaveBeenCalled()
  })

  it('updates existing workflow with patch payload', async () => {
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse()))
    }) as MockedFunction<UpdateWorkflow>
    const markClean = vi.fn()
    const showSuccess = vi.fn()
    const invalidateQueries = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'existing-id',
          isNew: false,
          updateWorkflow,
          markClean,
          showSuccess,
          queryClient: { invalidateQueries } as unknown as UseBuilderSaveWorkflowParams['queryClient'],
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)

    expect(updateWorkflow).toHaveBeenCalledTimes(1)
    const [vars] = updateWorkflow.mock.calls[0]
    expect(vars.params.path.workflow_id).toBe('existing-id')
    expect(vars.body).toMatchObject({
      name: 'test-wf',
      description: 'd',
    })
    expect(vars.body).not.toHaveProperty('labels')
    expect(markClean).toHaveBeenCalled()
    expect(showSuccess).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workflow saved' }))
    expect(invalidateQueries).toHaveBeenCalled()
  })

  it('creates workflow in one call without labels', async () => {
    const showSuccess = vi.fn()
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse({ id: 'new-wf-id' })))
    }) as MockedFunction<CreateWorkflow>
    const setLocation = vi.fn()
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ createWorkflow, setLocation, showSuccess }))
    )

    await expect(result.current()).resolves.toBe(true)

    expect(showSuccess).toHaveBeenCalledWith({ title: 'Workflow created', description: 'test-wf has been saved.' })
    expect(createWorkflow).toHaveBeenCalledTimes(1)
    const [{ body }] = createWorkflow.mock.calls[0]
    expect(body.labels).toBeUndefined()
    expect(setLocation).toHaveBeenCalledWith('/workflow-builder/new-wf-id')
  })

  it('includes project_id on create when isNew and selectedProject are set', async () => {
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse({ id: 'id-3' })))
    }) as MockedFunction<CreateWorkflow>
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          createWorkflow,
          selectedProject: { id: 'proj-99' },
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)

    const [{ body }] = createWorkflow.mock.calls[0]
    expect(body.project_id).toBe('proj-99')
  })

  it('shows create error and resolves false when create fails', async () => {
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onError?.(new Error('network')))
    }) as MockedFunction<CreateWorkflow>
    const showError = vi.fn()
    const { result } = renderHook(() => useBuilderSaveWorkflow(buildParams({ createWorkflow, showError })))

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith({
      title: 'Failed to create workflow',
      description: expectStringContaining('Failed to create workflow'),
    })
  })

  it('does not call create when update path is used', async () => {
    const createWorkflow = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse()))
    }) as MockedFunction<UpdateWorkflow>
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          createWorkflow,
          updateWorkflow,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)
    expect(createWorkflow).not.toHaveBeenCalled()
  })

  it('applies default name when new workflow still uses default name', async () => {
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse({ id: 'n1' })))
    }) as MockedFunction<CreateWorkflow>
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          createWorkflow,
          workflowName: 'new-workflow',
          isNew: true,
          workflowsListResources: [{ name: 'new-workflow' }, { name: 'other' }],
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)

    const [{ body }] = createWorkflow.mock.calls[0]
    expect(body.name).toBe('new-workflow-1')
  })

  it('shows error and resolves false when create returns a validation warning', async () => {
    const validationError = { code: 'WORKFLOW_DEFINITION_WARNINGS', detail: 'has warnings' }
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onError?.(validationError))
    }) as MockedFunction<CreateWorkflow>
    const showError = vi.fn()

    const { result } = renderHook(() => useBuilderSaveWorkflow(buildParams({ createWorkflow, showError })))

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Failed to create workflow',
        description: expect.stringContaining('has warnings') as unknown as string,
      })
    )
  })

  it('shows error and resolves false when update returns a validation warning', async () => {
    const validationError = { code: 'WORKFLOW_DEFINITION_WARNINGS', detail: 'has warnings' }
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onError?.(validationError))
    }) as MockedFunction<UpdateWorkflow>
    const showError = vi.fn()

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ workflowId: 'w1', isNew: false, updateWorkflow, showError }))
    )

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Failed to update workflow',
        description: expect.stringContaining('has warnings') as unknown as string,
      })
    )
  })

  it('returns false when save succeeds with warnings and blockOnWarnings is true', async () => {
    const showWarning = vi.fn()
    const onVersionUpdated = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse({ has_validation_issues: true, current_version: 5 })))
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({ workflowId: 'w1', isNew: false, updateWorkflow, showWarning, onVersionUpdated })
      )
    )

    await expect(result.current({ blockOnWarnings: true })).resolves.toBe(false)
    expect(showWarning).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workflow saved with warnings' }))
    expect(onVersionUpdated).toHaveBeenCalledWith(5)
  })

  it('surfaces frontend form-definition findings when save reports no backend validation issues', async () => {
    const showWarning = vi.fn()
    const onValidationFindings = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse({ has_validation_issues: false, current_version: 2 })))
    }) as MockedFunction<UpdateWorkflow>

    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              type: ActivityTypeEnum.FORM_PROMPT,
              id: 'form-1',
              name: 'Survey',
              parameters: {
                form_definition: {
                  fields: [
                    {
                      type: FormFieldTypeEnum.DATE,
                      value_name: 'due',
                      label: 'Due',
                      include_date: true,
                      include_time: true,
                      include_timezone: false,
                    },
                  ],
                },
              },
            },
          ],
        },
      }),
      edges: [],
    })

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          updateWorkflow,
          showWarning,
          onValidationFindings,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)
    expect(showWarning).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workflow saved with warnings' }))
    expect(onValidationFindings).toHaveBeenCalledWith([
      expect.objectContaining({
        rule: 'form-prompt-form-definition',
        nodeId: 'form-1',
      }),
    ])
  })

  it('shows "saved with warnings", syncs version, and fires onSaveWithValidationIssues when has_validation_issues is true', async () => {
    const showWarning = vi.fn()
    const onSaveWithValidationIssues = vi.fn()
    const onVersionUpdated = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse({ has_validation_issues: true, current_version: 4 })))
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          updateWorkflow,
          showWarning,
          onSaveWithValidationIssues,
          onVersionUpdated,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)
    expect(showWarning).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workflow saved with warnings' }))
    expect(onSaveWithValidationIssues).toHaveBeenCalledOnce()
    // Prevents false "Run conflict / saved by another user" after our own warnings save
    expect(onVersionUpdated).toHaveBeenCalledWith(4)
  })

  it('applies inline validation_result findings on save-with-warnings instead of re-validating', async () => {
    const onSaveWithValidationIssues = vi.fn()
    const onValidationFindings = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            current_version: 3,
            validation_result: {
              is_valid: false,
              error_count: 1,
              warning_count: 0,
              findings: [
                {
                  severity: 'error',
                  category: 'orphaned_node',
                  message: "Node 'script3' is unreachable from any trigger",
                  node_id: 'script3',
                },
              ],
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          updateWorkflow,
          onSaveWithValidationIssues,
          onValidationFindings,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)
    expect(onValidationFindings).toHaveBeenCalledWith([
      expect.objectContaining({
        message: 'Step "Orphan Script" is unreachable from any trigger',
        nodeId: 'script3',
        nodeName: 'Orphan Script',
        severity: 'error',
      }),
    ])
    expect(onSaveWithValidationIssues).not.toHaveBeenCalled()
  })

  it('surfaces validation_result findings in the update-failed toast and callback', async () => {
    const showError = vi.fn()
    const onValidationFindings = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onError?.({
          code: 'WORKFLOW_DEFINITION_INVALID',
          detail: 'The workflow definition failed validation',
          validation_result: {
            findings: [
              {
                message: "Node 'script3' is unreachable from any trigger",
                node_id: 'script3',
                severity: 'error',
              },
            ],
          },
        })
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          updateWorkflow,
          showError,
          onValidationFindings,
        })
      )
    )

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Failed to update workflow',
        description: expect.stringContaining(
          'Step "Orphan Script" is unreachable from any trigger'
        ) as unknown as string,
      })
    )
    expect(onValidationFindings).toHaveBeenCalledWith([
      expect.objectContaining({
        message: 'Step "Orphan Script" is unreachable from any trigger',
        nodeId: 'script3',
        nodeName: 'Orphan Script',
      }),
    ])
  })

  it('unwraps openapi-fetch cause wrappers when extracting validation findings on save error', async () => {
    const showError = vi.fn()
    const onValidationFindings = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onError?.({
          cause: {
            code: 'WORKFLOW_DEFINITION_INVALID',
            detail: 'The workflow definition failed validation',
            validation_result: {
              findings: [{ message: 'Step is not connected', node_id: 'script3', severity: 'error' }],
            },
          },
        })
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          workflowId: 'w1',
          isNew: false,
          updateWorkflow,
          showError,
          onValidationFindings,
        })
      )
    )

    await expect(result.current()).resolves.toBe(false)
    expect(showError).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining('Step is not connected') as unknown as string,
      })
    )
    expect(onValidationFindings).toHaveBeenCalledOnce()
  })

  it('shows "created with warnings" when new workflow has validation issues', async () => {
    const showWarning = vi.fn()
    const onSaveWithValidationIssues = vi.fn()
    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse({ id: 'new-id', has_validation_issues: true })))
    }) as MockedFunction<CreateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          createWorkflow,
          showWarning,
          onSaveWithValidationIssues,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)
    expect(showWarning).toHaveBeenCalledWith(expect.objectContaining({ title: 'Workflow created with warnings' }))
    expect(onSaveWithValidationIssues).toHaveBeenCalledOnce()
  })
})

describe('version conflict detection', () => {
  it('calls onConflict when server returns WORKFLOW_VERSION_CONFLICT', async () => {
    const onConflict = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      args[1]?.onError?.({
        code: 'WORKFLOW_VERSION_CONFLICT',
        current_version: 5,
        expected_version: 3,
        created_by_username: 'alice',
        created_at: '2026-01-01',
      })
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({ updateWorkflow, onConflict, expectedVersion: 3, workflowId: 'wf-1', isNew: false })
      )
    )

    await expect(result.current()).resolves.toBe(false)
    expect(onConflict).toHaveBeenCalledOnce()
    expect(onConflict).toHaveBeenCalledWith(
      expect.objectContaining({ currentVersion: 5, expectedVersion: 3, createdByUsername: 'alice' })
    )
  })

  it('sends expected_version in patch body when provided', async () => {
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse()))
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, expectedVersion: 7, workflowId: 'wf-1', isNew: false }))
    )

    await expect(result.current()).resolves.toBe(true)
    const [{ body }] = updateWorkflow.mock.calls[0]
    expect(body.expected_version).toBe(7)
  })

  it('uses expectedVersionOverride instead of loadedVersion when provided', async () => {
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse()))
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, expectedVersion: 7, workflowId: 'wf-1', isNew: false }))
    )

    await expect(result.current({ expectedVersionOverride: 10 })).resolves.toBe(true)
    const [{ body }] = updateWorkflow.mock.calls[0]
    expect(body.expected_version).toBe(10)
  })

  it('calls onVersionUpdated with new version after successful save', async () => {
    const onVersionUpdated = vi.fn()
    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(updateResponse({ current_version: 8 })))
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, onVersionUpdated, workflowId: 'wf-1', isNew: false }))
    )

    await expect(result.current()).resolves.toBe(true)
    expect(onVersionUpdated).toHaveBeenCalledWith(8)
  })
})

describe('tool selection sync from backend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('syncs cleaned tool_selections from save response', async () => {
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              id: 'node-1',
              type: 'agentic',
              name: 'Agent',
              parameters: {
                tool_selections: ['tool-a', 'tool-b', 'tool-c'],
                tool_selection_strategy: 'SELECTED',
              },
            },
          ],
        },
      }),
    })

    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            validation_result: {
              is_valid: true,
              error_count: 0,
              warning_count: 1,
              findings: [
                { severity: 'warning', category: 'invalid_reference', message: '1 tool removed', node_id: 'node-1' },
              ],
            },
            version: {
              ...baseUpdateResponse.version,
              workflow_definition: {
                schema_version: '2.1.0',
                name: 'test-wf',
                triggers: [],
                nodes: [
                  {
                    id: 'node-1',
                    parameters: {
                      tool_selections: ['tool-a', 'tool-c'],
                      tool_selection_strategy: 'SELECTED',
                    },
                  },
                ],
                edges: [],
              },
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, workflowId: 'w1', isNew: false }))
    )
    await expect(result.current()).resolves.toBe(true)

    const state = useWorkflowStore.getState()
    const activity = state.currentWorkflow?.workflow.activities[0] as { parameters?: Record<string, unknown> }
    expect(activity?.parameters?.tool_selections).toEqual(['tool-a', 'tool-c'])
    expect(activity?.parameters?.tool_selection_strategy).toBe('SELECTED')
    expect(state.isDirty).toBe(false)
  })

  it('switches strategy to NONE and removes tool_selections when all tools cleared', async () => {
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              id: 'node-1',
              type: 'agentic',
              name: 'Agent',
              parameters: {
                tool_selections: ['tool-a'],
                tool_selection_strategy: 'SELECTED',
              },
            },
          ],
        },
      }),
    })

    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            validation_result: {
              is_valid: true,
              error_count: 0,
              warning_count: 1,
              findings: [
                { severity: 'warning', category: 'invalid_reference', message: '1 tool removed', node_id: 'node-1' },
              ],
            },
            version: {
              ...baseUpdateResponse.version,
              workflow_definition: {
                schema_version: '2.1.0',
                name: 'test-wf',
                triggers: [],
                nodes: [{ id: 'node-1', parameters: { tool_selection_strategy: 'NONE' } }],
                edges: [],
              },
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, workflowId: 'w1', isNew: false }))
    )
    await expect(result.current()).resolves.toBe(true)

    const activity = useWorkflowStore.getState().currentWorkflow?.workflow.activities[0] as {
      parameters?: Record<string, unknown>
    }
    expect(activity?.parameters?.tool_selection_strategy).toBe('NONE')
    expect(activity?.parameters?.tool_selections).toBeUndefined()
  })

  it('does not sync when response has no version field (create response)', async () => {
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              id: 'node-1',
              type: 'agentic',
              name: 'Agent',
              parameters: {
                tool_selections: ['tool-a', 'stale-tool'],
                tool_selection_strategy: 'SELECTED',
              },
            },
          ],
        },
      }),
    })

    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse({ has_validation_issues: true })))
    }) as MockedFunction<CreateWorkflow>

    const { result } = renderHook(() => useBuilderSaveWorkflow(buildParams({ createWorkflow })))
    await expect(result.current()).resolves.toBe(true)

    const activity = useWorkflowStore.getState().currentWorkflow?.workflow.activities[0] as {
      parameters?: Record<string, unknown>
    }
    expect(activity?.parameters?.tool_selections).toEqual(['tool-a', 'stale-tool'])
  })

  it('does not update store when tool_selections already match response', async () => {
    const markClean = vi.fn()
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              id: 'node-1',
              type: 'agentic',
              name: 'Agent',
              parameters: {
                tool_selections: ['tool-a', 'tool-b'],
                tool_selection_strategy: 'SELECTED',
              },
            },
          ],
        },
      }),
      markClean,
    })

    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            validation_result: {
              is_valid: true,
              error_count: 0,
              warning_count: 1,
              findings: [
                { severity: 'warning', category: 'invalid_reference', message: 'tool removed', node_id: 'node-1' },
              ],
            },
            version: {
              ...baseUpdateResponse.version,
              workflow_definition: {
                schema_version: '2.1.0',
                name: 'test-wf',
                triggers: [],
                nodes: [
                  {
                    id: 'node-1',
                    parameters: {
                      tool_selections: ['tool-a', 'tool-b'],
                      tool_selection_strategy: 'SELECTED',
                    },
                  },
                ],
                edges: [],
              },
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, workflowId: 'w1', isNew: false }))
    )
    await expect(result.current()).resolves.toBe(true)

    expect(markClean).not.toHaveBeenCalled()
  })

  it('skips activity when response node has no matching id', async () => {
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            {
              id: 'node-1',
              type: 'agentic',
              name: 'Agent',
              parameters: {
                tool_selections: ['tool-a', 'stale-tool'],
                tool_selection_strategy: 'SELECTED',
              },
            },
          ],
        },
      }),
    })

    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            validation_result: {
              is_valid: true,
              error_count: 0,
              warning_count: 1,
              findings: [
                { severity: 'warning', category: 'invalid_reference', message: 'tool removed', node_id: 'node-1' },
              ],
            },
            version: {
              ...baseUpdateResponse.version,
              workflow_definition: {
                schema_version: '2.1.0',
                name: 'test-wf',
                triggers: [],
                nodes: [
                  {
                    id: 'node-99',
                    parameters: { tool_selections: ['tool-a'], tool_selection_strategy: 'SELECTED' },
                  },
                ],
                edges: [],
              },
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, workflowId: 'w1', isNew: false }))
    )
    await expect(result.current()).resolves.toBe(true)

    const activity = useWorkflowStore.getState().currentWorkflow?.workflow.activities[0] as {
      parameters?: Record<string, unknown>
    }
    expect(activity?.parameters?.tool_selections).toEqual(['tool-a', 'stale-tool'])
  })

  it('does not modify activities without tool_selections', async () => {
    useWorkflowStore.setState({
      currentWorkflow: minimalWorkflow({
        workflow: {
          activities: [
            { id: 'node-1', type: 'script_python', name: 'Python Script', parameters: { code: 'print(1)' } },
          ],
        },
      }),
    })

    const updateWorkflow = vi.fn((...args: Parameters<UpdateWorkflow>) => {
      detachPromise(
        args[1]?.onSuccess?.(
          updateResponse({
            has_validation_issues: true,
            version: {
              ...baseUpdateResponse.version,
              workflow_definition: {
                schema_version: '2.1.0',
                name: 'test-wf',
                triggers: [],
                nodes: [{ id: 'node-1', parameters: { code: 'print(1)' } }],
                edges: [],
              },
            },
          })
        )
      )
    }) as MockedFunction<UpdateWorkflow>

    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(buildParams({ updateWorkflow, workflowId: 'w1', isNew: false }))
    )
    await expect(result.current()).resolves.toBe(true)

    const activity = useWorkflowStore.getState().currentWorkflow?.workflow.activities[0] as {
      parameters?: Record<string, unknown>
    }
    expect(activity?.parameters?.code).toBe('print(1)')
    expect(activity?.parameters).not.toHaveProperty('language')
    expect(activity?.parameters?.tool_selections).toBeUndefined()
  })

  it('includes permission-only responder findings when Save succeeds without backend validation issues', async () => {
    const eligibility = {
      eligibleUsernames: new Set<string>(),
      knownUsernames: new Set(['existing-user']),
      knownGroupNames: new Set<string>(),
    }
    mockResolveResponderEligibility.mockResolvedValue(eligibility)
    const currentWorkflow = minimalWorkflow({
      triggers: [{ type: 'manual', id: 'trigger-1', parameters: {} }],
      workflow: {
        activities: [
          {
            type: ActivityTypeEnum.FORM_PROMPT,
            id: 'form-1',
            name: 'Survey',
            parameters: {
              form_definition: createEmptyFormDefinition(),
              responder_users: ['existing-user'],
              responder_groups: [],
            },
          },
        ],
      },
    })
    useWorkflowStore.setState({ currentWorkflow, edges: [] })

    const createWorkflow = vi.fn((...args: Parameters<CreateWorkflow>) => {
      detachPromise(args[1]?.onSuccess?.(createResponse()))
    }) as MockedFunction<CreateWorkflow>
    const onValidationFindings = vi.fn()
    const { result } = renderHook(() =>
      useBuilderSaveWorkflow(
        buildParams({
          currentWorkflow,
          projectId: 'project-1',
          createWorkflow,
          onValidationFindings,
        })
      )
    )

    await expect(result.current()).resolves.toBe(true)

    expect(mockResolveResponderEligibility).toHaveBeenCalledWith(
      expect.any(Object),
      'project-1',
      expect.arrayContaining([expect.objectContaining({ id: 'form-1' })])
    )
    expect(onValidationFindings).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'form-prompt-responder-eligibility',
          nodeId: 'form-1',
          fieldPath: 'parameters.responder_users',
        }),
      ])
    )
  })
})
