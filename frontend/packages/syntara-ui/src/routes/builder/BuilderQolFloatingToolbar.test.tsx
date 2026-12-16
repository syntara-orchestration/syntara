import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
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

vi.mock('../../app/useDockState', () => ({
  useDockState: () => ({
    isDockExpanded: false,
    isDockOverlay: false,
    isMobile: false,
    dockedToggleRef: { current: null },
    mobileToggleRef: { current: null },
    isNavGroupExpanded: () => false,
    onToggleDock: vi.fn(),
    onMobileToggle: vi.fn(),
    onExpandNavGroup: vi.fn(),
    onNavSelect: vi.fn(),
  }),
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
      isCheckingProjectPermissions: false,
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
  return screen.getByTestId('builder-qol-floating-toolbar')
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
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('hides add step when blank canvas opens the add-step panel but keeps primary actions', () => {
    renderToolbar({ hasNoWorkflowSteps: true, isAddStepPanelOpen: true })
    expect(screen.queryByRole('button', { name: 'Add step' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Workflow name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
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
    expect(toolbar).not.toHaveClass(styles.toolbarRowStacked)
  })

  it('stacks toolbar pills when details chrome plus actions cannot fit on one row', () => {
    const clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.getAttribute('data-testid') === 'builder-qol-floating-toolbar') return 320
        return Number(clientWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        // leftMin (name collapsed) + actions exceed a 320px toolbar → stack.
        if (this.classList.contains(styles.toolbarGroupRight)) return 220
        if (this.classList.contains(styles.toolbarGroupLeft)) return 280
        return Number(offsetWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    try {
      renderToolbar()
      const toolbar = getToolbar()
      expect(toolbar).toHaveClass(styles.toolbarRowStacked)
      expect(within(toolbar).getByRole('group', { name: 'Workflow details' })).toHaveClass(styles.toolbarGroupLeft)
      expect(within(toolbar).getByRole('group', { name: 'Workflow actions' })).toHaveClass(styles.toolbarGroupRight)
    } finally {
      if (clientWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor)
      }
      if (offsetWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor)
      }
    }
  })

  it('keeps one row and caps details when leftover fits chrome', () => {
    const clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.getAttribute('data-testid') === 'builder-qol-floating-toolbar') return 640
        return Number(clientWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.classList.contains(styles.toolbarGroupRight)) return 220
        // Details chrome alone (name collapsed) fits beside actions on 640px.
        if (this.classList.contains(styles.toolbarGroupLeft)) return 180
        // Name stub during preferred measure (8ch); preferred adds glyph delta on top.
        if (this.getAttribute('data-testid') === 'builder-workflow-name') return 64
        return Number(offsetWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    try {
      renderToolbar()
      const toolbar = getToolbar()
      expect(toolbar).not.toHaveClass(styles.toolbarRowStacked)
      const details = within(toolbar).getByRole('group', { name: 'Workflow details' })
      const width = Number.parseInt(details.style.width, 10)
      expect(width).toBeGreaterThanOrEqual(180)
      expect(details.style.maxWidth).toBe(details.style.width)
      expect(details.style.flex).toMatch(/^0 0 /)
    } finally {
      if (clientWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor)
      }
      if (offsetWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor)
      }
    }
  })

  it('keeps details pill pixel width when companion panels obstruct the canvas', () => {
    const clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const offsetWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    let toolbarClientWidth = 640
    const leftMeasureWidth = 220
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.getAttribute('data-testid') === 'builder-qol-floating-toolbar') return toolbarClientWidth
        return Number(clientWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.classList.contains(styles.toolbarGroupRight)) return 220
        if (this.classList.contains(styles.toolbarGroupLeft)) return leftMeasureWidth
        if (this.getAttribute('data-testid') === 'builder-workflow-name') return 64
        return Number(offsetWidthDescriptor?.get?.call(this) ?? 0)
      },
    })
    const getBoundingClientRectDescriptor = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'getBoundingClientRect'
    )
    function readNativeBoundingClientRect(element: HTMLElement): DOMRect {
      return Element.prototype.getBoundingClientRect.call(element)
    }
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: HTMLElement): DOMRect {
        const base = readNativeBoundingClientRect(this)
        if (this.classList.contains(styles.toolbarGroupLeft)) {
          return new DOMRect(base.x, base.y, leftMeasureWidth, base.height)
        }
        return base
      },
    })
    try {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const baseProps = {
        onPublishClick: vi.fn(),
        companionPanelsOpen: false,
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
          isCheckingProjectPermissions: false,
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
      } satisfies ComponentProps<typeof BuilderQolFloatingToolbar>

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <BuilderQolFloatingToolbar {...baseProps} />
        </QueryClientProvider>
      )
      const details = () => within(getToolbar()).getByRole('group', { name: 'Workflow details' })
      const widthBefore = details().style.width

      toolbarClientWidth = 320
      rerender(
        <QueryClientProvider client={queryClient}>
          <BuilderQolFloatingToolbar {...baseProps} companionPanelsOpen />
        </QueryClientProvider>
      )

      const widthAfter = details().style.width
      expect(widthAfter).toBe(widthBefore)
      expect(details().style.maxWidth).toBe(widthAfter)
      expect(details().style.flex).toMatch(/^0 0 /)
    } finally {
      if (clientWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor)
      }
      if (offsetWidthDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offsetWidthDescriptor)
      }
      if (getBoundingClientRectDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', getBoundingClientRectDescriptor)
      }
    }
  })

  it('keeps the details pill content-sized so short names do not stretch', () => {
    renderToolbar()
    const toolbar = getToolbar()
    const details = within(toolbar).getByRole('group', { name: 'Workflow details' })
    expect(details).toHaveClass(styles.toolbarGroupLeft)
    expect(within(toolbar).getByRole('group', { name: 'Workflow actions' })).toHaveClass(styles.toolbarGroupRight)
  })

  it('exposes named Workflow details and Workflow actions groups', () => {
    renderToolbar()
    expect(screen.getByRole('group', { name: 'Workflow details' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Workflow actions' })).toBeInTheDocument()
    expect(screen.queryByRole('toolbar', { name: 'Workflow builder' })).not.toBeInTheDocument()
  })

  it('shows Project as plain text for saved workflows', () => {
    renderToolbar({
      isNew: false,
      workflow: { id: 'wf-1' },
      projectDisplayName: 'default',
      ProjectSelector: <input aria-label="Project" disabled value="default" />,
    })
    const toolbar = getToolbar()
    expect(within(toolbar).getByText('Project:')).toBeInTheDocument()
    expect(within(toolbar).getByText('default')).toBeInTheDocument()
    expect(within(toolbar).queryByRole('textbox', { name: 'Project' })).not.toBeInTheDocument()
    expect(getTitleSlotWithinToolbar(toolbar)).toHaveClass(headerStyles.titleSlot)
  })

  it('has no accessibility violations', async () => {
    const { container } = renderToolbar()
    expect(await axe(container)).toHaveNoViolations()
  })
})
