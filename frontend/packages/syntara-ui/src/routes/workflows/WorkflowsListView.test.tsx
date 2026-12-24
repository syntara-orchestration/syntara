import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import type { WorkflowsListViewProps } from './WorkflowsListView'
import { WorkflowsListView } from './WorkflowsListView'
import {
  WORKFLOW_STATE_DRAFT_HELP,
  WORKFLOW_STATE_PUBLISHED_HELP,
  WORKFLOW_STATE_UNPUBLISHED_CHANGES_HELP,
} from './workflowStateColumnHelpText'

vi.mock('./WorkflowsTableBody', () => ({
  FlatWorkflowsTableBody: () => <tbody />,
  GroupedWorkflowsTableBody: () => <tbody />,
}))

const defaultProps: WorkflowsListViewProps = {
  isPending: false,
  error: null,
  onRetry: vi.fn(),
  sortedWorkflows: [],
  hasActiveFilters: false,
  filterFieldDefinitions: [],
  filters: [],
  onFilterChange: vi.fn(),
  onClearAllFilters: vi.fn(),
  createWorkflowTo: '/workflow-builder/new',
  getSortParams: vi.fn(() => undefined),
  isAllProjects: false,
  groupedWorkflows: null,
  collapsedProjects: new Set(),
  onToggleProject: vi.fn(),
  isWorkflowProjectBuiltin: vi.fn(() => false),
  rowActionCallbacks: {
    navigate: vi.fn() as never,
    onRun: vi.fn(),
    onDuplicate: vi.fn(),
    onExport: vi.fn(),
    onPublish: vi.fn(),
    onUnpublish: vi.fn(),
    onDelete: vi.fn(),
    isDuplicating: false,
  },
}

describe('WorkflowsListView', () => {
  it('has no accessibility violations in the no-data empty state', async () => {
    const { container } = render(<WorkflowsListView {...defaultProps} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations with active filters', async () => {
    const { container } = render(<WorkflowsListView {...defaultProps} hasActiveFilters />)
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('no-data empty state', () => {
    it('renders the no-data empty state when there are no workflows and no active filters', () => {
      render(<WorkflowsListView {...defaultProps} />)
      expect(screen.getByText('No workflows yet')).toBeInTheDocument()
      expect(screen.getByText('Create your first workflow to get started.')).toBeInTheDocument()
    })

    it('hides the filter bar in the no-data state', () => {
      render(<WorkflowsListView {...defaultProps} />)
      expect(screen.queryByRole('search', { name: 'Filters' })).not.toBeInTheDocument()
    })

    it('links to the workflow builder from the create action', () => {
      render(<WorkflowsListView {...defaultProps} />)
      expect(screen.getByRole('link', { name: 'Create workflow' })).toHaveAttribute('href', '/workflow-builder/new')
    })

    it('renders Import workflow as a secondary empty state action', async () => {
      const user = userEvent.setup()
      const onImportWorkflow = vi.fn()
      render(<WorkflowsListView {...defaultProps} onImportWorkflow={onImportWorkflow} />)

      await user.click(screen.getByRole('button', { name: 'Import workflow' }))
      expect(onImportWorkflow).toHaveBeenCalledOnce()
    })

    it('does not call onImportWorkflow when import is permission-disabled', async () => {
      const user = userEvent.setup()
      const onImportWorkflow = vi.fn()
      render(
        <WorkflowsListView
          {...defaultProps}
          onImportWorkflow={onImportWorkflow}
          importWorkflowDisabled
          importWorkflowTooltip="No permission"
        />
      )

      await user.click(screen.getByRole('button', { name: 'Import workflow' }))
      expect(onImportWorkflow).not.toHaveBeenCalled()
    })
  })

  describe('filter empty state', () => {
    it('renders the filter empty state when there are no workflows but active filters are applied', () => {
      render(<WorkflowsListView {...defaultProps} hasActiveFilters />)
      expect(screen.getByText('No results found')).toBeInTheDocument()
    })

    it('does not render the no-data empty state when filters are active', () => {
      render(<WorkflowsListView {...defaultProps} hasActiveFilters />)
      expect(screen.queryByText('No workflows yet')).not.toBeInTheDocument()
    })

    it('calls onClearAllFilters when the clear filters button is clicked', async () => {
      const user = userEvent.setup()
      const onClearAllFilters = vi.fn()
      render(<WorkflowsListView {...defaultProps} hasActiveFilters onClearAllFilters={onClearAllFilters} />)
      await user.click(screen.getByRole('button', { name: 'Clear all filters' }))
      expect(onClearAllFilters).toHaveBeenCalledOnce()
    })
  })

  describe('table state', () => {
    const mockWorkflows = [{ id: '1', name: 'My Workflow' }] as never

    it('renders column headers when workflows are present', () => {
      render(<WorkflowsListView {...defaultProps} sortedWorkflows={mockWorkflows} />)
      expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Created at' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: /State/i })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Used by' })).toBeInTheDocument()
    })

    it('shows workflow state help in the State column header popover', async () => {
      const user = userEvent.setup()
      render(<WorkflowsListView {...defaultProps} sortedWorkflows={mockWorkflows} />)

      await user.click(screen.getByRole('button', { name: 'Workflow state help' }))

      expect(screen.getByRole('dialog')).toHaveTextContent('Workflow state')
      expect(screen.getByRole('dialog')).toHaveTextContent(WORKFLOW_STATE_DRAFT_HELP)
      expect(screen.getByRole('dialog')).toHaveTextContent(WORKFLOW_STATE_PUBLISHED_HELP)
      expect(screen.getByRole('dialog')).toHaveTextContent(WORKFLOW_STATE_UNPUBLISHED_CHANGES_HELP)
    })

    it('applies sort props to sortable columns and not to actions', () => {
      const getSortParams = vi.fn((field: string) =>
        field === 'name'
          ? {
              sortBy: { index: 0, direction: 'asc' as const, defaultDirection: 'asc' as const },
              onSort: vi.fn(),
              columnIndex: 0,
            }
          : undefined
      )

      render(<WorkflowsListView {...defaultProps} sortedWorkflows={mockWorkflows} getSortParams={getSortParams} />)

      expect(getSortParams).toHaveBeenCalledWith('name')
      expect(getSortParams).toHaveBeenCalledWith('created_at')
      expect(getSortParams).toHaveBeenCalledWith('updated_at')
      expect(getSortParams).toHaveBeenCalledWith('is_enabled')

      const nameHeader = screen.getByRole('columnheader', { name: /Name/i })
      expect(within(nameHeader).getByRole('button')).toBeInTheDocument()

      const actionsHeader = screen.getByRole('columnheader', { name: 'Actions' })
      expect(within(actionsHeader).queryByRole('button')).not.toBeInTheDocument()
    })

    it('omits the actions column when showRowActions is false', () => {
      render(<WorkflowsListView {...defaultProps} sortedWorkflows={mockWorkflows} showRowActions={false} />)

      expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument()
    })

    it('does not render the no-data empty state when workflows are present', () => {
      render(<WorkflowsListView {...defaultProps} sortedWorkflows={mockWorkflows} />)
      expect(screen.queryByText('No workflows yet')).not.toBeInTheDocument()
    })

    it('calls onClearAllFilters from the toolbar clear button', async () => {
      const user = userEvent.setup()
      const onClearAllFilters = vi.fn()
      render(
        <WorkflowsListView
          {...defaultProps}
          sortedWorkflows={mockWorkflows}
          hasActiveFilters
          filters={[{ key: 'name', operator: 'contains' as const, value: 'test' }]}
          onClearAllFilters={onClearAllFilters}
        />
      )
      await user.click(screen.getByRole('button', { name: 'Clear all filters' }))
      expect(onClearAllFilters).toHaveBeenCalledOnce()
    })
  })
})
