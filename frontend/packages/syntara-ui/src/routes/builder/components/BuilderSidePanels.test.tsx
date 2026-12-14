import type { ExecutionsAPI } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { FeatureFlagsProvider } from '../../../providers/feature-flags-provider'
import { toFeatureFlagKey } from '../../../utils/feature-flags'
import type { PaginationFooterProps } from '../../../components/table/PaginationFooter'

import { BuilderSidePanels } from './BuilderSidePanels'

type Execution = ExecutionsAPI.components['schemas']['ExecutionRead']

const mockDispatch = vi.fn()

vi.mock('../WorkflowHistoryCard', () => ({
  WorkflowHistoryCard: (props: { qolLayout?: boolean }) => (
    <div data-testid="workflow-history-card" data-qol-layout={props.qolLayout ? 'true' : 'false'} />
  ),
}))

vi.mock('../WorkflowSidepanel', () => ({
  WorkflowSidepanel: () => <div data-testid="workflow-sidepanel" />,
}))

vi.mock('../AddStepPanel', () => ({
  AddStepPanel: () => <div data-testid="add-step-panel" />,
}))

const workflowBuilderQolStorageKey = toFeatureFlagKey('workflow_builder_qol')

const paginationFooterProps: PaginationFooterProps = {
  page: 1,
  perPage: 20,
  total: null,
  hasNext: false,
  onPrev: vi.fn(),
  onNext: vi.fn(),
  onPerPageChange: vi.fn(),
}

const baseExecution = { id: 'exec-1', status: 'completed', created_at: '2024-01-01T00:00:00Z' } as Execution

function renderPanels(overrides: Partial<Parameters<typeof BuilderSidePanels>[0]> = {}) {
  const props = {
    isAddStepPanelOpen: false,
    isStepEditorOpen: false,
    canEdit: true,
    sourceNodeId: null,
    replacementNodeId: null,
    hasNoWorkflowSteps: false,
    dispatch: mockDispatch,
    historyCardOpen: true,
    isNew: false,
    executions: [baseExecution],
    onExecutionNavigate: vi.fn(),
    executionFilters: [],
    onFilterChange: vi.fn(),
    executionPaginationFooterProps: paginationFooterProps,
    detailsOpen: false,
    workflow: undefined,
    workflowName: 'wf',
    workflowDescription: '',
    markDirty: vi.fn(),
    ...overrides,
  }

  return render(
    <FeatureFlagsProvider>
      <BuilderSidePanels {...props} />
    </FeatureFlagsProvider>
  )
}

describe('BuilderSidePanels', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.localStorage.removeItem(workflowBuilderQolStorageKey)
  })

  it('passes qolLayout false to WorkflowHistoryCard when feature flag is off', () => {
    renderPanels()
    expect(screen.getByTestId('workflow-history-card')).toHaveAttribute('data-qol-layout', 'false')
  })

  it('passes qolLayout true to WorkflowHistoryCard when workflow_builder_qol is enabled', () => {
    globalThis.localStorage.setItem(workflowBuilderQolStorageKey, 'true')
    renderPanels()
    expect(screen.getByTestId('workflow-history-card')).toHaveAttribute('data-qol-layout', 'true')
  })

  it('does not render history card when historyCardOpen is false', () => {
    renderPanels({ historyCardOpen: false })
    expect(screen.queryByTestId('workflow-history-card')).not.toBeInTheDocument()
  })

  it('renders AddStepPanel when add-step panel is open and step editor is closed', () => {
    renderPanels({ isAddStepPanelOpen: true, canEdit: true })
    expect(screen.getByTestId('add-step-panel')).toBeInTheDocument()
  })

  it('renders WorkflowSidepanel when details are open and workflow is loaded', () => {
    renderPanels({
      detailsOpen: true,
      workflow: { id: 'wf-1' } as Parameters<typeof BuilderSidePanels>[0]['workflow'],
    })
    expect(screen.getByTestId('workflow-sidepanel')).toBeInTheDocument()
  })
})
