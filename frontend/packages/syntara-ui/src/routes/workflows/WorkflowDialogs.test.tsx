import type { WorkflowAPI } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { workflowFetchClient } from '../../client'
import type { DialogState } from '../../hooks/useDialogState'
import { AlertProvider } from '../../providers/alerts/AlertProvider'
import { ColorSchemeProvider } from '../../providers/theme/ColorSchemeProvider'

import { WorkflowDialogs } from './WorkflowDialogs'
import { WORKFLOW_LIST_RUN_PREPARING_DELAY_MS } from './workflowListRunResolutionUi'

type Workflow = WorkflowAPI.components['schemas']['WorkflowRead']

vi.mock('../../client', () => ({
  workflowFetchClient: {
    GET: vi.fn(),
  },
  executionsClient: {
    useQuery: vi.fn(() => ({ data: undefined, isLoading: false })),
  },
  workflowClient: {
    useMutation: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
    useQuery: vi.fn(() => ({ data: undefined, isPending: false })),
  },
  accessClient: {
    useMutation: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
    useQuery: vi.fn(() => ({ data: undefined, isPending: false })),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('./ImportWorkflowDialog', () => ({
  ImportWorkflowDialog: () => null,
}))

vi.mock('../builder/PublishWorkflowDialog', () => ({
  PublishWorkflowDialog: () => null,
}))

vi.mock('../access-management/ProjectFormModal', () => ({
  ProjectFormModal: () => null,
}))

const mockUseWorkflowPermissions = vi.hoisted(() =>
  vi.fn(() => ({
    canCreate: true,
    canUpdate: true,
    canDelete: true,
    canRun: true,
    isLoading: false,
    tooltips: {
      create: '',
      duplicate: '',
      update: '',
      delete: '',
      run: 'Need execution:run',
    },
  }))
)

vi.mock('./useWorkflowPermissions', () => ({
  useWorkflowPermissions: mockUseWorkflowPermissions,
}))

function mockWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-1',
    name: 'Important Project Workflow',
    description: null,
    labels: {},
    current_version: 1,
    is_builtin: false,
    is_enabled: true,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    created_by: { id: 'u-1', name: 'test-user', type: 'user' },
    project_id: 'proj-1',
    published_version_id: 'pub-1',
    published_version_number: 1,
    ...overrides,
  }
}

function createDialogState<T>(item: T | null = null, isOpen = false): DialogState<T> {
  return {
    isOpen,
    item,
    open: vi.fn(),
    close: vi.fn(),
  }
}

function mockGetResponse(data: Record<string, unknown> | undefined, error?: Record<string, unknown>) {
  return { data, error, response: new Response() } as never
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ColorSchemeProvider>
        <AlertProvider>{children}</AlertProvider>
      </ColorSchemeProvider>
    </QueryClientProvider>
  )
}

function renderDialogs(overrides: Partial<React.ComponentProps<typeof WorkflowDialogs>> = {}) {
  const props: React.ComponentProps<typeof WorkflowDialogs> = {
    runDialog: createDialogState<Workflow>(),
    deleteDialog: createDialogState<Workflow>(),
    publishDialog: createDialogState<Workflow>(),
    publication: {
      publish: vi.fn(),
      confirmGroups: vi.fn(),
      cancelGroups: vi.fn(),
      isCheckingGroups: false,
      groupConflicts: undefined,
    },
    unpublishDialog: createDialogState<Workflow>(),
    importDialogOpen: false,
    setImportDialogOpen: vi.fn(),
    projectEditDialog: createDialogState(),
    projectDeleteDialog: createDialogState(),
    onRunWorkflow: vi.fn(),
    onDeleteWorkflow: vi.fn(),
    onPublishWorkflow: vi.fn(),
    onUnpublishWorkflow: vi.fn(),
    onDeleteProject: vi.fn(),
    onRefetchWorkflows: vi.fn(),
    onRefetchProjects: vi.fn(),
    isDeleting: false,
    isPublishing: false,
    isDeletingProject: false,
    ...overrides,
  }
  return { ...render(<WorkflowDialogs {...props} />, { wrapper }), props }
}

async function clickRunNowWhenReady(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Run now' }))
}

const formTriggerWorkflowDefinition = {
  triggers: [
    {
      id: 'form-1',
      name: 'Intake',
      type: 'form_trigger',
      parameters: {
        form_definition: {
          fields: [{ type: 'text', value_name: 'reason', label: 'Reason', required: true }],
        },
      },
    },
  ],
}

const multipleFormStepWorkflowDefinition = {
  triggers: [
    {
      id: 'form-a',
      name: 'Alpha intake',
      type: 'form_trigger',
      parameters: {
        form_definition: {
          fields: [{ type: 'text', value_name: 'alpha', label: 'Alpha', required: true }],
        },
      },
    },
    {
      id: 'form-b',
      name: 'Beta intake',
      type: 'form_trigger',
      parameters: {
        form_definition: {
          fields: [{ type: 'text', value_name: 'beta', label: 'Beta', required: true }],
        },
      },
    },
  ],
}

describe('WorkflowDialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseWorkflowPermissions.mockReturnValue({
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canRun: true,
      isLoading: false,
      tooltips: {
        create: '',
        duplicate: '',
        update: '',
        delete: '',
        run: 'Need execution:run',
      },
    })
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [{ id: 'trigger-1', name: 'Manual Trigger', parameters: {} }],
          },
        },
      })
    )
  })

  it('has no accessibility violations with the run confirmation dialog open', async () => {
    const { container } = renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
    })

    await waitFor(() => {
      expect(vi.mocked(workflowFetchClient.GET)).toHaveBeenCalled()
    })
    await screen.findByRole('button', { name: 'Run now' })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, WORKFLOW_LIST_RUN_PREPARING_DELAY_MS))
      await Promise.resolve()
    })
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations with RunWorkflowModal open', async () => {
    const user = userEvent.setup()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [
              {
                id: 't-1',
                name: 'Manual Trigger',
                parameters: { input_schema: { type: 'object', properties: { version: { type: 'string' } } } },
              },
            ],
          },
        },
      })
    )
    const { container } = renderDialogs({ runDialog: createDialogState(mockWorkflow(), true) })

    await clickRunNowWhenReady(user)
    await screen.findByText('Set mock output data for Manual Trigger')

    expect(await axe(container)).toHaveNoViolations()
  })

  it('runs immediately when the trigger has no input schema', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    const runDialog = createDialogState(mockWorkflow(), true)
    renderDialogs({ runDialog, onRunWorkflow })

    await clickRunNowWhenReady(user)

    await waitFor(() => {
      expect(onRunWorkflow).toHaveBeenCalledWith(expect.objectContaining({ id: 'wf-1' }), {}, 'trigger-1')
    })
    expect(runDialog.close).toHaveBeenCalled()
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()
  })

  it('does not flash the preparing modal when manual trigger resolution is fast', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const onRunWorkflow = vi.fn()
      renderDialogs({
        runDialog: createDialogState(mockWorkflow(), true),
        onRunWorkflow,
      })

      await clickRunNowWhenReady(user)
      await vi.advanceTimersByTimeAsync(WORKFLOW_LIST_RUN_PREPARING_DELAY_MS + 50)

      expect(screen.queryByText('Preparing workflow run…')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows preparing state while resolving a form trigger run', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let resolveGet!: (value: ReturnType<typeof mockGetResponse>) => void
    vi.mocked(workflowFetchClient.GET).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve
        })
    )

    try {
      renderDialogs({
        runDialog: createDialogState(mockWorkflow(), true),
      })

      expect(screen.queryByText('Preparing workflow run…')).not.toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WORKFLOW_LIST_RUN_PREPARING_DELAY_MS)
      })
      expect(screen.getByText('Preparing workflow run…')).toBeInTheDocument()

      act(() => {
        resolveGet(
          mockGetResponse({
            id: 'wf-1',
            current_version: 1,
            published_version_number: 1,
            version: { workflow_definition: formTriggerWorkflowDefinition },
          })
        )
      })

      expect(await screen.findByRole('heading', { name: 'Run Important Project Workflow' })).toBeInTheDocument()
      expect(screen.queryByText('Preparing workflow run…')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the form trigger dialog without the run confirmation step', async () => {
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: formTriggerWorkflowDefinition,
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
    })

    expect(await screen.findByRole('heading', { name: 'Run Important Project Workflow' })).toBeInTheDocument()
    expect(screen.queryByText('Run workflow?')).not.toBeInTheDocument()
    expect(screen.queryByText('Set mock output data for')).not.toBeInTheDocument()
  })

  it('shows the form step selector when multiple form steps require input', async () => {
    const user = userEvent.setup()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: multipleFormStepWorkflowDefinition,
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
    })

    const chooseDialog = await screen.findByRole('dialog', { name: 'Choose form step' })
    expect(screen.queryByText('Run workflow?')).not.toBeInTheDocument()
    expect(within(chooseDialog).getByRole('button', { name: 'Beta intake' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Beta intake' }))
    expect(await screen.findByRole('heading', { name: 'Run Important Project Workflow' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Beta' })).toBeInTheDocument()
  })

  it('closes the form step selector without opening the run form when cancelled', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: multipleFormStepWorkflowDefinition,
        },
      })
    )

    const runDialog = createDialogState(mockWorkflow(), true)
    renderDialogs({ runDialog, onRunWorkflow })

    await screen.findByRole('heading', { name: 'Choose form step' })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByRole('heading', { name: 'Run Important Project Workflow' })).not.toBeInTheDocument()
    expect(onRunWorkflow).not.toHaveBeenCalled()
    expect(runDialog.close).toHaveBeenCalled()
  })

  it('disables form trigger submit when execution:run is denied', async () => {
    mockUseWorkflowPermissions.mockReturnValue({
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canRun: false,
      isLoading: false,
      tooltips: {
        create: '',
        duplicate: '',
        update: '',
        delete: '',
        run: 'Need execution:run',
      },
    })

    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: formTriggerWorkflowDefinition,
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
    })

    const submitButton = await screen.findByRole('button', { name: 'Submit' })
    expect(submitButton).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Reason' })).toBeDisabled()
  })

  it('shows RunWorkflowModal when the trigger has an input schema', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [
              {
                id: 'trigger-1',
                name: 'Manual Trigger',
                parameters: {
                  input_schema: { type: 'object', properties: { version: { type: 'string' } } },
                },
              },
            ],
          },
        },
      })
    )

    const runDialog = createDialogState(mockWorkflow(), true)
    renderDialogs({ runDialog, onRunWorkflow })

    await clickRunNowWhenReady(user)

    expect(await screen.findByText('Set mock output data for Manual Trigger')).toBeInTheDocument()
    expect(onRunWorkflow).not.toHaveBeenCalled()
    expect(runDialog.close).toHaveBeenCalled()
  })

  it('passes collected input_data when RunWorkflowModal is confirmed', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [
              {
                id: 'trigger-1',
                name: 'Manual Trigger',
                parameters: {
                  input_schema: { type: 'object', properties: { version: { type: 'string' } } },
                },
              },
            ],
          },
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
      onRunWorkflow,
    })

    await clickRunNowWhenReady(user)
    expect(await screen.findByText('Set mock output data for Manual Trigger')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Run' }))

    await waitFor(() => {
      expect(onRunWorkflow).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'wf-1' }),
        expect.objectContaining({ version: '' }),
        'trigger-1'
      )
    })
  })

  it('shows an error and closes when the workflow has no triggers', async () => {
    const onRunWorkflow = vi.fn()
    const runDialog = createDialogState(mockWorkflow(), true)
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: { workflow_definition: { triggers: [] } },
      })
    )

    renderDialogs({ runDialog, onRunWorkflow })

    await waitFor(() => {
      expect(screen.getByText('Cannot run workflow')).toBeInTheDocument()
    })
    expect(onRunWorkflow).not.toHaveBeenCalled()
    expect(runDialog.close).toHaveBeenCalled()
  })

  it('runs immediately when input schema has empty properties', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [
              {
                id: 'trigger-1',
                name: 'Manual Trigger',
                parameters: { input_schema: { type: 'object', properties: {} } },
              },
            ],
          },
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
      onRunWorkflow,
    })

    await clickRunNowWhenReady(user)

    await waitFor(() => {
      expect(onRunWorkflow).toHaveBeenCalledWith(expect.objectContaining({ id: 'wf-1' }), {}, 'trigger-1')
    })
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()
  })

  it('shows an error when resolving the trigger throws', async () => {
    const onRunWorkflow = vi.fn()
    const runDialog = createDialogState(mockWorkflow(), true)
    vi.mocked(workflowFetchClient.GET).mockRejectedValue(new Error('Network down'))

    renderDialogs({ runDialog, onRunWorkflow })

    await waitFor(() => {
      expect(screen.getByText('Cannot run workflow')).toBeInTheDocument()
      expect(screen.getByText('Network down')).toBeInTheDocument()
    })
    expect(onRunWorkflow).not.toHaveBeenCalled()
    expect(runDialog.close).toHaveBeenCalled()
  })

  it('closes RunWorkflowModal without executing when Cancel is clicked', async () => {
    const user = userEvent.setup()
    const onRunWorkflow = vi.fn()
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(
      mockGetResponse({
        id: 'wf-1',
        current_version: 1,
        published_version_number: 1,
        version: {
          workflow_definition: {
            triggers: [
              {
                id: 'trigger-1',
                name: 'Manual Trigger',
                parameters: {
                  input_schema: { type: 'object', properties: { version: { type: 'string' } } },
                },
              },
            ],
          },
        },
      })
    )

    renderDialogs({
      runDialog: createDialogState(mockWorkflow(), true),
      onRunWorkflow,
    })

    await clickRunNowWhenReady(user)
    expect(await screen.findByText('Set mock output data for Manual Trigger')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()
    })
    expect(onRunWorkflow).not.toHaveBeenCalled()
  })
})
