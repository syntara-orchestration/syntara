import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { approvalsClient } from '../../../client'
import { parseFormDefinition } from '../../../forms/formDefinitionSchema'
import { ColorSchemeProvider } from '../../../providers/theme/ColorSchemeProvider'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { UseBuilderSaveWorkflowParams } from '../hooks/useBuilderSaveWorkflow'

import { BuilderDialogs } from './BuilderDialogs'

vi.mock('../../../stores/useWorkflowStore', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useWorkflowStore: vi.fn((selector: (s: any) => unknown) => selector({ isDirty: false, markDirty: vi.fn() })),
}))

vi.mock('../../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({ showSuccess: vi.fn(), showError: vi.fn() }),
}))

vi.mock('../../../client', () => ({
  approvalsClient: {
    useQuery: vi.fn(),
    useMutation: vi.fn(),
  },
  executionsClient: {
    useQuery: vi.fn(() => ({ data: undefined, isLoading: false })),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ColorSchemeProvider>{children}</ColorSchemeProvider>
    </QueryClientProvider>
  )
}

function renderDialogs(overrides: Partial<React.ComponentProps<typeof BuilderDialogs>> = {}) {
  const props: React.ComponentProps<typeof BuilderDialogs> = {
    workflowName: 'Test Workflow',
    workflowId: 'wf-1',
    confirmDialogOpen: false,
    deleteDialogOpen: false,
    dispatch: vi.fn(),
    handleRunWorkflow: vi.fn(),
    handleDeleteWorkflow: vi.fn(),
    isDeleting: false,
    triggerName: 'Manual Trigger',
    canRun: true,
    runTooltip: '',
    runStepDialog: {
      isOpen: false,
      item: null,
      open: vi.fn(),
      close: vi.fn(),
    },
    pendingImport: null,
    setPendingImport: vi.fn(),
    importDeps: {
      selectedProject: null,
      createWorkflow: vi.fn(),
      setLocation: vi.fn(),
    },
    ...overrides,
  }
  return render(<BuilderDialogs {...props} />, { wrapper })
}

describe('BuilderDialogs', () => {
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(useWorkflowStore).mockImplementation((selector: (s: any) => unknown) => selector({ isDirty: false }))

    vi.mocked(approvalsClient.useQuery).mockReturnValue({ data: undefined, refetch: vi.fn() })
    vi.mocked(approvalsClient.useMutation).mockReturnValue({ mutate: vi.fn(), isPending: false })
  })

  it('renders nothing visible when all dialogs are closed', () => {
    renderDialogs()

    expect(screen.queryByText('Run workflow?')).not.toBeInTheDocument()
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()
    expect(screen.queryByText('Delete workflow?')).not.toBeInTheDocument()
    expect(screen.queryByText('Review approval')).not.toBeInTheDocument()
  })

  it('clears the denial toast on destination changes and ignores a late denial for an old destination', async () => {
    const user = userEvent.setup()
    const createWorkflow = vi.fn<UseBuilderSaveWorkflowParams['createWorkflow']>()
    renderDialogs({
      pendingImport: {
        workflowDef: {
          name: 'Imported workflow',
          schema_version: '2.0.0',
          workflow: { activities: [] },
          triggers: [],
        },
        name: 'Imported workflow',
        description: '',
        edges: [],
        nodePositions: {},
      },
      importDeps: {
        selectedProject: { id: 'project-1' },
        createWorkflow,
        setLocation: vi.fn(),
        getImportRefusal: () => ({ description: 'This workflow includes a restricted step.', isWriteDenied: true }),
      },
    })

    const dialog = within(screen.getByRole('dialog', { name: 'Import workflow?' }))
    const importCurrent = dialog.getByRole('radio', { name: 'Import into current workflow' })
    const importNew = dialog.getByRole('radio', { name: 'Import as new workflow' })
    const submit = dialog.getByRole('button', { name: 'Import workflow' })
    const currentDenial = /Cannot import into this workflow/
    const newDenial = /Cannot import as a new workflow/

    await user.click(importCurrent)
    await user.click(submit)
    expect(dialog.getByRole('heading', { name: currentDenial })).toBeVisible()

    await user.click(importNew)
    expect(dialog.queryByRole('heading', { name: currentDenial })).not.toBeInTheDocument()
    await user.click(submit)
    expect(createWorkflow).toHaveBeenCalledOnce()

    await user.click(importCurrent)
    expect(dialog.queryByRole('heading', { name: currentDenial })).not.toBeInTheDocument()
    const denied = { data: { code: 'NODE_KIND_WRITE_DENIED' } }
    act(() => createWorkflow.mock.lastCall?.[1]?.onError?.(denied))
    expect(dialog.queryByRole('heading', { name: newDenial })).not.toBeInTheDocument()

    await user.click(importNew)
    await user.click(submit)
    expect(createWorkflow).toHaveBeenCalledTimes(2)
    act(() => createWorkflow.mock.lastCall?.[1]?.onError?.(denied))
    expect(dialog.getByRole('heading', { name: newDenial })).toBeVisible()

    await user.click(importCurrent)
    expect(dialog.queryByRole('heading', { name: newDenial })).not.toBeInTheDocument()
  })

  it('opens the form trigger dialog directly without the run confirmation step', () => {
    renderDialogs({
      confirmDialogOpen: true,
      triggerNodeId: 'form',
      triggerName: 'Intake',
      formTrigger: {
        definition: parseFormDefinition({
          fields: [{ type: 'text', value_name: 'reason', label: 'Reason', required: true }],
        }),
      },
    })

    expect(screen.queryByRole('heading', { name: 'Run workflow?' })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Run Intake form' })).toBeInTheDocument()
  })

  it('shows the run confirmation dialog when confirmDialogOpen is true', () => {
    renderDialogs({ confirmDialogOpen: true })

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Run workflow?' })).toBeInTheDocument()
    expect(within(dialog).getByText(/You are about to manually run the workflow/)).toBeInTheDocument()
    expect(within(dialog).getByText('Test Workflow')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Run now' })).toBeInTheDocument()
  })

  it('shows the run workflow modal after confirming the run dialog when trigger has input schema', async () => {
    const user = userEvent.setup()
    renderDialogs({
      confirmDialogOpen: true,
      triggerInputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    })

    await user.click(screen.getByRole('button', { name: 'Run now' }))

    expect(screen.getByText('Set mock output data for Manual Trigger')).toBeInTheDocument()
  })

  it('runs workflow immediately after confirming when trigger has no input schema', async () => {
    const user = userEvent.setup()
    const handleRunWorkflow = vi.fn()
    const dispatch = vi.fn()
    renderDialogs({ confirmDialogOpen: true, handleRunWorkflow, dispatch })

    await user.click(screen.getByRole('button', { name: 'Run now' }))

    // Should run immediately without showing the mock data modal
    expect(handleRunWorkflow).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()
  })

  it('shows trigger name in confirmation dialog body when workflow is clean', () => {
    renderDialogs({ confirmDialogOpen: true, triggerName: 'Webhook' })

    expect(screen.getByText(/immediately start the workflow from Webhook/)).toBeInTheDocument()
    expect(screen.queryByText(/unsaved changes/)).not.toBeInTheDocument()
  })

  it('shows save warning and "Save and run" label when workflow is dirty', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(useWorkflowStore).mockImplementation((selector: (s: any) => unknown) => selector({ isDirty: true }))
    renderDialogs({ confirmDialogOpen: true })

    expect(screen.getByRole('button', { name: 'Save and run' })).toBeInTheDocument()
    expect(screen.getByText(/Unsaved changes will be saved/)).toBeInTheDocument()
  })

  it('shows delete confirmation dialog when deleteDialogOpen is true', () => {
    renderDialogs({ deleteDialogOpen: true })

    expect(screen.getByText('Delete workflow?')).toBeInTheDocument()
    expect(screen.getByText('Test Workflow')).toBeInTheDocument()
  })

  it('disables delete dialog actions while delete mutation is pending', () => {
    renderDialogs({ deleteDialogOpen: true, isDeleting: true })

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: /Delete/ })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('calls handleRunWorkflow when run modal is confirmed (with input schema)', async () => {
    const user = userEvent.setup()
    const handleRunWorkflow = vi.fn()
    renderDialogs({
      confirmDialogOpen: true,
      handleRunWorkflow,
      triggerInputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    })

    await user.click(screen.getByRole('button', { name: 'Run now' }))
    await user.click(screen.getByRole('button', { name: 'Run' }))

    expect(handleRunWorkflow).toHaveBeenCalledTimes(1)
  })

  it('resets state and shows confirmation dialog again on second run open', async () => {
    const user = userEvent.setup()
    const defaultProps: React.ComponentProps<typeof BuilderDialogs> = {
      workflowName: 'Test Workflow',
      workflowId: 'wf-1',
      confirmDialogOpen: true,
      deleteDialogOpen: false,
      dispatch: vi.fn(),
      handleRunWorkflow: vi.fn(),
      handleDeleteWorkflow: vi.fn(),
      isDeleting: false,
      triggerName: 'Manual Trigger',
      triggerInputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      canRun: true,
      runTooltip: '',
      runStepDialog: {
        isOpen: false,
        item: null,
        open: vi.fn(),
        close: vi.fn(),
      },
      pendingImport: null,
      setPendingImport: vi.fn(),
      importDeps: {
        selectedProject: null,
        createWorkflow: vi.fn(),
        setLocation: vi.fn(),
      },
    }
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <ColorSchemeProvider>
          <BuilderDialogs {...defaultProps} />
        </ColorSchemeProvider>
      </QueryClientProvider>
    )

    // Advance to run modal
    await user.click(screen.getByRole('button', { name: 'Run now' }))
    expect(screen.getByText('Set mock output data for Manual Trigger')).toBeInTheDocument()

    // Simulate reducer closing the dialog (e.g. after a successful run)
    rerender(
      <QueryClientProvider client={queryClient}>
        <ColorSchemeProvider>
          <BuilderDialogs {...defaultProps} confirmDialogOpen={false} />
        </ColorSchemeProvider>
      </QueryClientProvider>
    )
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()

    // Re-open: should show the confirmation dialog, not the run modal directly
    rerender(
      <QueryClientProvider client={queryClient}>
        <ColorSchemeProvider>
          <BuilderDialogs {...defaultProps} confirmDialogOpen={true} />
        </ColorSchemeProvider>
      </QueryClientProvider>
    )
    expect(screen.getByText('Run workflow?')).toBeInTheDocument()
  })

  it('closes run modal when onClose is called from RunWorkflowModal', async () => {
    const user = userEvent.setup()
    const dispatch = vi.fn()
    renderDialogs({
      confirmDialogOpen: true,
      dispatch,
      triggerInputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    })

    // Advance to run modal
    await user.click(screen.getByRole('button', { name: 'Run now' }))
    expect(screen.getByText('Set mock output data for Manual Trigger')).toBeInTheDocument()

    // Close via the modal's X button
    const dialog = screen.getByRole('dialog')
    const closeBtn = within(dialog).getByRole('button', { name: 'Close' })
    await user.click(closeBtn)

    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
  })

  it('checking "Don\'t show again" and confirming run stores the preference and shows input modal', async () => {
    const user = userEvent.setup()
    renderDialogs({
      confirmDialogOpen: true,
      triggerInputSchema: { type: 'object', properties: { name: { type: 'string' } } },
    })

    const checkbox = screen.getByRole('checkbox', { name: "Don't show again for all manual workflow runs" })
    await user.click(checkbox)
    expect(checkbox).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Run now' }))
    // Run modal is now shown — confirmedRun is true, preference was recorded
    expect(screen.getByText('Set mock output data for Manual Trigger')).toBeInTheDocument()
  })

  it('stores "Don\'t show again" preference when running workflow with no input schema', async () => {
    const store: Record<string, string> = {}
    const storageMock: Storage = {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => {
        store[key] = value
      },
      removeItem: (key: string) => {
        delete store[key]
      },
      clear: () => Object.keys(store).forEach((k) => delete store[k]),
      get length() {
        return Object.keys(store).length
      },
      key: (i: number) => Object.keys(store)[i] ?? null,
    }
    vi.stubGlobal('localStorage', storageMock)

    const user = userEvent.setup()
    const handleRunWorkflow = vi.fn()
    const dispatch = vi.fn()
    renderDialogs({ confirmDialogOpen: true, handleRunWorkflow, dispatch })

    // Check the "Don't show again" checkbox
    const checkbox = screen.getByRole('checkbox', { name: "Don't show again for all manual workflow runs" })
    await user.click(checkbox)
    expect(checkbox).toBeChecked()

    // Click "Run now" - should run immediately and close dialog
    await user.click(screen.getByRole('button', { name: 'Run now' }))

    // Should run immediately without showing the mock data modal
    expect(handleRunWorkflow).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_CONFIRM_DIALOG', payload: false })
    expect(screen.queryByText('Set mock output data for Manual Trigger')).not.toBeInTheDocument()

    // Verify the preference was stored
    expect(store['syntara-run-workflow-confirm-dismissed']).toBe('true')

    vi.unstubAllGlobals()
  })

  describe('accessibility', () => {
    it('has no violations with run confirmation dialog open', async () => {
      const { container } = renderDialogs({ confirmDialogOpen: true })
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
