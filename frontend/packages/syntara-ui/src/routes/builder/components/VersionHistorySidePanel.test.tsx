import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { createTestRouter } from '../../../test/createTestRouter'
import type { VersionSidePanelState } from '../hooks/useBuilderVersionPanel'

import { VersionHistorySidePanel } from './VersionHistorySidePanel'

vi.mock('../VersionHistoryPanel', () => ({
  VersionHistoryPanel: (props: { paginationFooterProps?: { page: number; perPage: number } }) => (
    <div
      data-testid="version-history-panel"
      data-page={props.paginationFooterProps?.page}
      data-per-page={props.paginationFooterProps?.perPage}
    />
  ),
}))

vi.mock('../PublishWorkflowDialog', () => ({
  PublishWorkflowDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="publish-dialog">Publish Dialog</div> : null,
}))

vi.mock('../SaveBeforeViewDialog', () => ({
  SaveBeforeViewDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="save-before-view-dialog">Save Before View</div> : null,
}))

function wrapper({ children }: Readonly<{ children: ReactNode }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

/**
 * The Kafka group conflict dialog reads integrations through TanStack Query, so
 * routing assertions need the same QueryClient provider as the default wrapper.
 */
function withQueryClient(RouterWrapper: ReturnType<typeof createTestRouter>) {
  return function CombinedWrapper({ children }: Readonly<{ children: ReactNode }>) {
    return (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterWrapper>{children}</RouterWrapper>
      </QueryClientProvider>
    )
  }
}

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
    publication: { groupConflicts: undefined, confirmGroups: vi.fn(), cancelGroups: vi.fn() },
    publishDialog: {
      isPublishing: false,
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
  it('renders VersionHistoryPanel when show is true and step editor is closed', () => {
    render(<VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={false} />, { wrapper })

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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

    const panel = screen.getByTestId('version-history-panel')
    expect(panel).toHaveAttribute('data-page', '2')
    expect(panel).toHaveAttribute('data-per-page', '10')
  })

  it('does not render VersionHistoryPanel when show is false', () => {
    render(<VersionHistorySidePanel sidePanel={createSidePanelState({ show: false })} isStepEditorOpen={false} />, {
      wrapper,
    })

    expect(screen.queryByTestId('version-history-panel')).not.toBeInTheDocument()
  })

  it('does not render VersionHistoryPanel when step editor is open', () => {
    render(<VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={true} />, { wrapper })

    expect(screen.queryByTestId('version-history-panel')).not.toBeInTheDocument()
  })

  it('renders PublishWorkflowDialog when publishDialog is open', () => {
    const sidePanel = createSidePanelState({
      publication: { groupConflicts: undefined, confirmGroups: vi.fn(), cancelGroups: vi.fn() },
      publishDialog: {
        isPublishing: false,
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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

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

    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, {
      wrapper: withQueryClient(createTestRouter()),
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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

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
    render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, { wrapper })

    expect(screen.getByText('Edit version name and description')).toBeInTheDocument()
  })

  it('does not render EditVersionDialog when editDialog is closed', () => {
    render(<VersionHistorySidePanel sidePanel={createSidePanelState()} isStepEditorOpen={false} />, { wrapper })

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
      const { container } = render(<VersionHistorySidePanel sidePanel={sidePanel} isStepEditorOpen={false} />, {
        wrapper,
      })
      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
