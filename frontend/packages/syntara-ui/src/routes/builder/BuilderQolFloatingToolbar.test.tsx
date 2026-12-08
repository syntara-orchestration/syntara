import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { BuilderQolFloatingToolbar } from './BuilderQolFloatingToolbar'
import styles from './BuilderQolFloatingToolbar.module.css'
import type { BuilderWorkflowPageHeaderProps } from './BuilderWorkflowPageHeader'
import headerStyles from './BuilderWorkflowPageHeader.module.css'
import type { BuilderPublishDialogControls } from './useBuilderPublishWorkflowDialog'

const mockWorkflowStoreState = vi.hoisted(() => ({
  currentWorkflow: {
    workflow: { activities: [{ id: 'n1', type: 'script', name: 'Step', parameters: {} }] },
  },
}))

vi.mock('../../stores/useWorkflowStore', () => {
  const store = (selector: (state: Record<string, unknown>) => unknown) => selector(mockWorkflowStoreState)
  store.getState = () => mockWorkflowStoreState
  return { useWorkflowStore: store }
})

vi.mock('./useWorkflowImportExport', () => ({
  useWorkflowImportExport: () => ({
    importFileRef: { current: null },
    handleImportFile: vi.fn(),
    handleExport: vi.fn(),
    handleVerify: vi.fn((onValid?: () => void) => onValid?.()),
    isVerifying: false,
    validationErrorCount: 0,
  }),
}))

vi.mock('../../client', () => ({
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
  executionsClient: {
    useMutation: vi.fn(() => ({
      mutate: vi.fn(),
      isPending: false,
    })),
  },
}))

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({
    showSuccess: vi.fn(),
    showError: vi.fn(),
  }),
}))

vi.mock('./WorkflowDescriptionControl', () => ({
  WorkflowDescriptionControl: () => null,
}))

const publishDialogControls: BuilderPublishDialogControls = {
  openPublishDialog: vi.fn(),
  publishWorkflowDialog: <span aria-hidden />,
}

function renderToolbar(overrides: Partial<BuilderWorkflowPageHeaderProps> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const props: BuilderWorkflowPageHeaderProps = {
    workflowName: 'Deploy app',
    workflowDescription: '',
    isBuiltin: false,
    isNew: true,
    workflow: undefined,
    isPending: false,
    isDirty: true,
    lastSavedAt: null,
    isKebabOpen: false,
    publishedVersionId: null,
    isPublishing: false,
    isAddStepPanelOpen: false,
    hasNoWorkflowSteps: false,
    ProjectSelector: <span>Project</span>,
    dispatch: vi.fn(),
    markDirty: vi.fn(),
    handleToggleHistory: vi.fn(),
    handleToggleVersionHistory: vi.fn(),
    handleToggleDetails: vi.fn(),
    handleSaveWorkflow: vi.fn().mockResolvedValue(true),
    onPublish: vi.fn(),
    onUnpublish: vi.fn(),
    onDuplicate: vi.fn(),
    onPendingImport: vi.fn(),
    builderPermissions: {
      canEdit: true,
      canCreate: true,
      canRun: true,
      canDelete: true,
      isLoading: false,
      tooltips: {
        edit: '',
        create: '',
        run: '',
        delete: '',
        save: '',
        publish: '',
        unpublish: '',
      },
    },
    showCompassPageHeader: false,
    publishDialogControls,
    ...overrides,
  }

  return render(
    <QueryClientProvider client={queryClient}>
      <BuilderQolFloatingToolbar {...props} onPublishClick={vi.fn()} />
    </QueryClientProvider>
  )
}

function getToolbar() {
  return screen.getByRole('toolbar', { name: 'Workflow builder' })
}

function getTitleSlotWithinToolbar(toolbar: HTMLElement) {
  return within(toolbar).getByTestId('builder-title-slot')
}

describe('BuilderQolFloatingToolbar', () => {
  it('renders workflow name input and toolbar actions', () => {
    renderToolbar()
    expect(screen.getByLabelText('Workflow name')).toHaveValue('Deploy app')
    expect(screen.getByRole('button', { name: 'Add step' })).toBeInTheDocument()
  })

  it('shows add step when the canvas has steps', () => {
    renderToolbar({ hasNoWorkflowSteps: false })
    expect(screen.getByRole('button', { name: 'Add step' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeInTheDocument()
  })

  it('hides add step when blank canvas opens the add-step panel but keeps primary actions', () => {
    renderToolbar({ hasNoWorkflowSteps: true, isAddStepPanelOpen: true })
    expect(screen.queryByRole('button', { name: 'Add step' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Workflow name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save workflow' })).toBeInTheDocument()
  })

  it('keeps title slot controls on one row', () => {
    renderToolbar()
    const titleSlot = getTitleSlotWithinToolbar(getToolbar())
    expect(titleSlot).toHaveClass('pf-m-nowrap')
    expect(titleSlot).not.toHaveClass('pf-m-wrap')
  })

  it('keeps toolbar pills on one row by default', () => {
    renderToolbar()
    const toolbar = getToolbar()
    expect(toolbar).toHaveClass(styles.toolbarRow)
    expect(toolbar).toHaveStyle({ flexWrap: 'nowrap' })
    expect(toolbar).toHaveStyle({ justifyContent: 'space-between' })
  })

  it('shows an external Project label beside the project selector for saved workflows', () => {
    renderToolbar({ isNew: false, workflow: { id: 'wf-1' }, projectDisplayName: 'default' })
    const toolbar = getToolbar()
    expect(within(toolbar).getByText('Project:')).toBeInTheDocument()
    expect(getTitleSlotWithinToolbar(toolbar)).toHaveClass(headerStyles.titleSlot)
  })

  it('has no accessibility violations', async () => {
    const { container } = renderToolbar()
    expect(await axe(container)).toHaveNoViolations()
  })
})
