import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { FeatureFlagsProvider } from '../../../providers/feature-flags-provider'
import { createTestRouter } from '../../../test/createTestRouter'
import { toFeatureFlagKey } from '../../../utils/feature-flags'
import type { VersionSidePanelState } from '../hooks/useBuilderVersionPanel'

import { VersionHistorySidePanel } from './VersionHistorySidePanel'

function renderVersionHistorySidePanel(ui: ReactNode) {
  return render(<FeatureFlagsProvider>{ui}</FeatureFlagsProvider>)
}

vi.mock('../VersionHistoryPanel', () => ({
  VersionHistoryPanel: (props: { paginationFooterProps?: { page: number; perPage: number }; qolLayout?: boolean }) => (
    <div
      data-testid="version-history-panel"
      data-page={props.paginationFooterProps?.page}
      data-per-page={props.paginationFooterProps?.perPage}
      data-qol-layout={props.qolLayout ? 'true' : 'false'}
    />
  ),
}))

const workflowBuilderQolStorageKey = toFeatureFlagKey('workflow_builder_qol')

vi.mock('../PublishWorkflowDialog', () => ({
  PublishWorkflowDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="publish-dialog">Publish Dialog</div> : null,
}))

vi.mock('../SaveBeforeViewDialog', () => ({
  SaveBeforeViewDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="save-before-view-dialog">Save Before View</div> : null,
}))

function createSidePanelState(overrides: Partial<VersionSidePanelState> = {}): VersionSidePanelState {
  return {
    show: true,
    filteredVersions: [],
    publishedVersionName: null,
    selectedVersion: null,
    statusFilter: [],
    onStatusFilterChange: vi.fn(),
    paginationFooterProps: {
      page: 1,
      perPage: 20,
      total: null,
      hasNext: false,
      onPrev: vi.fn(),
      onNext: vi.fn(),
      onPerPageChange: vi.fn(),
    },
    onClose: vi.fn(),
    onSelectVersion: vi.fn(),
    onRestoreVersion: vi.fn(),
    onExportVersion: vi.fn(),
    onOpenInNewWindow: vi.fn(),
    onPublishVersion: vi.fn(),
    onViewRunHistory: vi.fn(),
    executedVersionNumbers: new Map(),
    onEditVersion: vi.fn(),
    onDuplicateVersion: vi.fn(),
    publishDialog: {
      isOpen: false,
      canPublish: true,
      permissionCheckError: false,
      permissionCheckLoading: false,
      blockedStepTypes: [],
      isProjectScoped: false,
      editTooltip: '',
      onRetryPermissionCheck: vi.fn(),
      onClose: vi.fn(),
      onPublish: vi.fn(),
    },
    saveBeforeViewDialog: {
      isOpen: false,
      canSave: true,
      saveTooltip: '',
      onSave: vi.fn().mockResolvedValue(true),
      onViewWithoutSaving: vi.fn(),
      onCancel: vi.fn(),
    },
    restoreDialog: {
      isOpen: false,
      title: '',
      isLoading: false,
      canConfirm: true,
      permissionCheckError: false,
      permissionCheckLoading: false,
      blockedStepTypes: [],
      isProjectScoped: false,
      onRetryPermissionCheck: vi.fn(),
      onClose: vi.fn(),
      onConfirm: vi.fn(),
    },
    editDialog: {
      isOpen: false,
      isSaving: false,
      canEdit: true,
      editTooltip: undefined,
      permissionCheckError: false,
      onRetryPermissionCheck: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
      initialName: null,
      initialDescription: null,
    },
    ...overrides,
  }
}

describe('VersionHistorySidePanel', () => {
  beforeEach(() => {
    globalThis.localStorage.removeItem(workflowBuilderQolStorageKey)
  })

  it('forwards qolLayout when workflow_builder_qol flag is enabled', () => {
    globalThis.localStorage.setItem(workflowBuilderQolStorageKey, 'true')
    renderVersionHistorySidePanel(
      <VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={false} />
    )

    expect(screen.getByTestId('version-history-panel')).toHaveAttribute('data-qol-layout', 'true')
  })

  it('renders VersionHistoryPanel when show is true and step editor is closed', () => {
    renderVersionHistorySidePanel(
      <VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={false} />
    )

    expect(screen.getByTestId('version-history-panel')).toBeInTheDocument()
  })

  it('forwards paginationFooterProps to VersionHistoryPanel', () => {
    const sidePanel = createSidePanelState({
      paginationFooterProps: {
        page: 2,
        perPage: 10,
        total: 25,
        hasNext: true,
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onPerPageChange: vi.fn(),
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    const panel = screen.getByTestId('version-history-panel')
    expect(panel).toHaveAttribute('data-page', '2')
    expect(panel).toHaveAttribute('data-per-page', '10')
  })

  it('does not render VersionHistoryPanel when show is false', () => {
    renderVersionHistorySidePanel(
      <VersionHistorySidePanel sidePanel={createSidePanelState({ show: false })} isStepEditorOpen={false} />
    )

    expect(screen.queryByTestId('version-history-panel')).not.toBeInTheDocument()
  })

  it('does not render VersionHistoryPanel when step editor is open', () => {
    renderVersionHistorySidePanel(
      <VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={true} />
    )

    expect(screen.queryByTestId('version-history-panel')).not.toBeInTheDocument()
  })

  it('renders PublishWorkflowDialog when publishDialog is open', () => {
    const sidePanel = createSidePanelState({
      publishDialog: {
        isOpen: true,
        canPublish: true,
        permissionCheckError: false,
        permissionCheckLoading: false,
        blockedStepTypes: [],
        isProjectScoped: false,
        editTooltip: '',
        onRetryPermissionCheck: vi.fn(),
        onClose: vi.fn(),
        onPublish: vi.fn(),
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    expect(screen.getByTestId('publish-dialog')).toBeInTheDocument()
  })

  it('renders SaveBeforeViewDialog when saveBeforeViewDialog is open', () => {
    const sidePanel = createSidePanelState({
      saveBeforeViewDialog: {
        isOpen: true,
        canSave: true,
        saveTooltip: '',
        onSave: vi.fn().mockResolvedValue(true),
        onViewWithoutSaving: vi.fn(),
        onCancel: vi.fn(),
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    expect(screen.getByTestId('save-before-view-dialog')).toBeInTheDocument()
  })

  it('renders restore confirmation dialog when restoreDialog is open', () => {
    const sidePanel = createSidePanelState({
      restoreDialog: {
        isOpen: true,
        title: 'Restore version from May 19, 2026?',
        isLoading: false,
        canConfirm: true,
        permissionCheckError: false,
        permissionCheckLoading: false,
        blockedStepTypes: [],
        isProjectScoped: false,
        onRetryPermissionCheck: vi.fn(),
        onClose: vi.fn(),
        onConfirm: vi.fn(),
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    expect(screen.getByText('Restore version from May 19, 2026?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Restore version' })).toBeInTheDocument()
  })

  it('links to permissions when restoring a version is denied', async () => {
    const sidePanel = createSidePanelState()
    sidePanel.restoreDialog = {
      ...sidePanel.restoreDialog,
      isOpen: true,
      canConfirm: false,
      blockedStepTypes: ['Script'],
      isProjectScoped: true,
    }
    const Router = createTestRouter()

    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, {
      wrapper: ({ children }) => (
        <FeatureFlagsProvider>
          <Router>{children}</Router>
        </FeatureFlagsProvider>
      ),
    })

    expect(await screen.findByRole('heading', { name: /Cannot restore this version/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check your permissions' })).toHaveAttribute(
      'href',
      '/my-profile/permissions'
    )
    expect(screen.getByRole('button', { name: 'Restore version' })).toBeDisabled()
  })

  it('calls onConfirm when Restore button is clicked', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    const sidePanel = createSidePanelState({
      restoreDialog: {
        isOpen: true,
        title: 'Restore version?',
        isLoading: false,
        canConfirm: true,
        permissionCheckError: false,
        permissionCheckLoading: false,
        blockedStepTypes: [],
        isProjectScoped: false,
        onRetryPermissionCheck: vi.fn(),
        onClose: vi.fn(),
        onConfirm,
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    await user.click(screen.getByRole('button', { name: 'Restore version' }))

    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('renders EditVersionDialog when editDialog is open', () => {
    const sidePanel = createSidePanelState({
      editDialog: {
        isOpen: true,
        isSaving: false,
        canEdit: true,
        editTooltip: undefined,
        permissionCheckError: false,
        onRetryPermissionCheck: vi.fn(),
        onClose: vi.fn(),
        onSave: vi.fn(),
        initialName: 'Release 1.0',
        initialDescription: 'First release',
      },
    })
    renderVersionHistorySidePanel(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />)

    expect(screen.getByText('Edit version name and description')).toBeInTheDocument()
  })

  it('does not render EditVersionDialog when editDialog is closed', () => {
    renderVersionHistorySidePanel(
      <VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={false} />
    )

    expect(screen.queryByText('Edit version name and description')).not.toBeInTheDocument()
  })

  describe('accessibility', () => {
    it('has no violations with restore dialog open', async () => {
      const sidePanel = createSidePanelState({
        restoreDialog: {
          isOpen: true,
          title: 'Restore version?',
          isLoading: false,
          canConfirm: true,
          permissionCheckError: false,
          permissionCheckLoading: false,
          blockedStepTypes: [],
          isProjectScoped: false,
          onRetryPermissionCheck: vi.fn(),
          onClose: vi.fn(),
          onConfirm: vi.fn(),
        },
      })
      const { container } = renderVersionHistorySidePanel(
        <VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />
      )
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
