import { ActivityTypeEnum } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { executionsClient } from '../../client'
import { useExecutionStore } from '../workflows/stores/useExecutionStore'

import { ExecutionDetailsPanel, type WorkflowDefShape } from './ExecutionDetailsPanel'

vi.mock('../executions/StepExecutionDetailsPanel', () => ({
  StepExecutionDetailsPanel: ({ formFieldOrder }: { formFieldOrder?: readonly string[] }) => (
    <div data-testid="selected-form-field-order">{formFieldOrder?.join(',') ?? 'none'}</div>
  ),
}))

/** v1 workflow definition: names live under workflow.activities */
const WORKFLOW_DEF: WorkflowDefShape = {
  workflow: {
    activities: [
      { id: 'task-1', name: 'Process data' },
      { id: 'task-2', name: 'Send notification' },
    ],
  },
}

/** v2 workflow definition: names live under top-level nodes[] */
const WORKFLOW_DEF_V2: WorkflowDefShape = {
  nodes: [
    { id: 'task-1', name: 'My AI Agent' },
    { id: 'task-2', name: 'Data Processor' },
  ],
}

/** Mixed definition: both nodes (v2) and workflow.activities (v1) present */
const WORKFLOW_DEF_MIXED: WorkflowDefShape = {
  nodes: [
    { id: 'task-1', name: 'V2 Agent Name' },
    { id: 'task-2', name: 'V2 Processor Name' },
  ],
  workflow: {
    activities: [
      { id: 'task-1', name: 'V1 Process data' },
      { id: 'task-2', name: 'V1 Send notification' },
    ],
  },
}

const EXECUTION = {
  data: {
    id: 'exec-123',
    workflow_id: 'wf-123',
    workflow_version_id: 'wfv-123',
    temporal_workflow_id: 'temporal-123',
    status: 'running',
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    created_by: { id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', name: 'user-1', type: 'user' },
    updated_by: null,
    completed_at: null,
    input_data: {},
    error_details: null,
    activities: [
      {
        activity_id: 'task-1',
        status: 'completed',
        started_at: '2024-01-01T00:00:00Z',
        completed_at: '2024-01-01T00:01:00Z',
      },
      { activity_id: 'task-2', status: 'running', started_at: '2024-01-01T00:01:00Z', completed_at: null },
    ],
  },
  isLoading: false,
  error: null,
}

vi.mock('../../client', () => ({
  executionsClient: {
    useQuery: vi.fn(() => ({
      ...EXECUTION,
      refetch: vi.fn(),
    })),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../../hooks/routing/useSearchParams', () => ({
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}))

vi.mock('./ExecutionStatus', () => ({
  StatusLabel: ({ status }: { status: string }) => <div data-testid="status-label">{status}</div>,
  ActivityStatusLabel: ({ status }: { status: string }) => <div data-testid="activity-status-label">{status}</div>,
}))

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

function renderPanel(workflowDefinition?: WorkflowDefShape | null) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ExecutionDetailsPanel executionId="exec-123" workflowDefinition={workflowDefinition} />
    </QueryClientProvider>
  )
}

function renderPanelWithClose(onClosePanel: () => void, headerLabel?: string) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ExecutionDetailsPanel
        executionId="exec-123"
        workflowDefinition={WORKFLOW_DEF}
        headerLabel={headerLabel}
        onClosePanel={onClosePanel}
      />
    </QueryClientProvider>
  )
}

const VIEW_MODE_NAV_LABEL = 'Run details views'

function getViewModeNav() {
  return screen.getByRole('navigation', { name: VIEW_MODE_NAV_LABEL })
}

function getViewModeControl(name: 'Overview' | 'Details') {
  return within(getViewModeNav()).getByRole('link', { name })
}

async function selectViewMode(user: ReturnType<typeof userEvent.setup>, mode: 'Overview' | 'Details') {
  await user.click(getViewModeControl(mode))
}

describe('ExecutionDetailsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useExecutionStore.getState().reset()
  })

  describe('header', () => {
    it('renders title and execution status', () => {
      renderPanel(WORKFLOW_DEF)

      expect(screen.getByText('Current run details')).toBeInTheDocument()
      expect(screen.getByTestId('status-label')).toHaveTextContent('running')
    })

    it('shows a start/completed timestamp range when the execution has finished', () => {
      vi.mocked(executionsClient.useQuery).mockReturnValue({
        ...EXECUTION,
        data: { ...EXECUTION.data, status: 'completed', completed_at: '2024-01-01T00:05:00Z' },
      })

      const { container } = renderPanel(WORKFLOW_DEF)

      expect(container.textContent).toContain(' - ')

      vi.mocked(executionsClient.useQuery).mockReturnValue(EXECUTION)
    })

    it('shows elapsed time that ticks while running', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2024-01-01T00:00:30Z'))

      renderPanel(WORKFLOW_DEF)
      expect(screen.getByText(/Elapsed time: 30s/)).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.getByText(/Elapsed time: 32s/)).toBeInTheDocument()

      vi.useRealTimers()
    })
  })

  describe('table rows', () => {
    it('renders activity names from workflow definition', () => {
      renderPanel(WORKFLOW_DEF)

      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.getByText('Send notification')).toBeInTheDocument()
    })

    it('renders a status label per activity', () => {
      renderPanel(WORKFLOW_DEF)

      const labels = screen.getAllByTestId('activity-status-label')
      expect(labels).toHaveLength(2)
      expect(labels[0]).toHaveTextContent('completed')
      expect(labels[1]).toHaveTextContent('running')
    })
  })

  it('passes the configured form field order for the selected execution activity', async () => {
    const user = userEvent.setup()
    const workflowDefinition: WorkflowDefShape = {
      nodes: [
        {
          id: 'task-1',
          name: 'Intake form',
          type: ActivityTypeEnum.FORM_PROMPT,
          parameters: {
            form_definition: {
              fields: [{ value_name: 'deployment_name' }, { value_name: 'environment' }, { value_name: 'id' }],
            },
          },
        },
        { id: 'task-2', name: 'Send notification', type: 'script' },
      ],
    }

    renderPanel(workflowDefinition)

    await user.click(screen.getByRole('link', { name: 'Details' }))
    const activityList = screen.getByRole('list', { name: 'Activity list' })
    await user.click(within(activityList).getByRole('listitem', { name: /Intake form/ }))

    expect(screen.getByTestId('selected-form-field-order')).toHaveTextContent('deployment_name,environment,id')
  })

  describe('trigger rows (executable-only activity list)', () => {
    const WORKFLOW_DEF_WITH_TRIGGER: WorkflowDefShape = {
      nodes: [
        { id: 'task-1', name: 'Process data' },
        { id: 'task-2', name: 'Send notification' },
      ],
      // Triggers live in a separate top-level array in v2 definitions.
      triggers: [{ id: 'start', type: 'manual_trigger', name: 'start' }],
    }

    const EXECUTION_WITH_TRIGGER = {
      ...EXECUTION,
      data: {
        ...EXECUTION.data,
        activities: [
          {
            activity_id: 'start',
            status: 'completed',
            started_at: '2024-01-01T00:00:00Z',
            completed_at: '2024-01-01T00:00:00Z',
          },
          {
            activity_id: 'task-1',
            status: 'completed',
            started_at: '2024-01-01T00:00:00Z',
            completed_at: '2024-01-01T00:01:00Z',
          },
          { activity_id: 'task-2', status: 'running', started_at: '2024-01-01T00:01:00Z', completed_at: null },
        ],
      },
    }

    it('excludes the manual trigger row while keeping executable activities', () => {
      vi.mocked(executionsClient.useQuery).mockReturnValue({ ...EXECUTION_WITH_TRIGGER, refetch: vi.fn() })

      renderPanel(WORKFLOW_DEF_WITH_TRIGGER)

      // Executable nodes still render...
      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.getByText('Send notification')).toBeInTheDocument()
      // ...but the trigger row (persisted, not deleted) is filtered out of the list.
      expect(screen.queryByText('start')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('activity-status-label')).toHaveLength(2)

      vi.mocked(executionsClient.useQuery).mockReturnValue(EXECUTION)
    })

    it('keeps the form trigger row and exposes its submitted form data', async () => {
      const user = userEvent.setup()
      const WORKFLOW_DEF_WITH_FORM_TRIGGER: WorkflowDefShape = {
        nodes: [{ id: 'task-1', name: 'Process data' }],
        triggers: [
          {
            id: 'intake',
            type: 'form_trigger',
            name: 'Request intake',
            parameters: {
              form_definition: {
                fields: [{ value_name: 'deployment_name' }, { value_name: 'environment' }, { value_name: 'id' }],
              },
            },
          },
        ],
      }
      const EXECUTION_WITH_FORM_TRIGGER = {
        ...EXECUTION,
        data: {
          ...EXECUTION.data,
          activities: [
            {
              activity_id: 'intake',
              status: 'completed',
              started_at: '2024-01-01T00:00:00Z',
              completed_at: '2024-01-01T00:00:00Z',
            },
            {
              activity_id: 'task-1',
              status: 'completed',
              started_at: '2024-01-01T00:00:30Z',
              completed_at: '2024-01-01T00:01:00Z',
            },
          ],
        },
      }

      vi.mocked(executionsClient.useQuery).mockReturnValue({ ...EXECUTION_WITH_FORM_TRIGGER, refetch: vi.fn() })

      renderPanel(WORKFLOW_DEF_WITH_FORM_TRIGGER)

      // Unlike other triggers, the form trigger stays in the list: it carries the
      // submitted form inputs that execution details must keep inspectable.
      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.getAllByTestId('activity-status-label')).toHaveLength(2)

      await user.click(screen.getByRole('link', { name: 'Details' }))
      const activityList = screen.getByRole('list', { name: 'Activity list' })
      await user.click(within(activityList).getByRole('listitem', { name: /Request intake/ }))

      // Selecting the form trigger surfaces its submitted data in the configured field order.
      expect(screen.getByTestId('selected-form-field-order')).toHaveTextContent('deployment_name,environment,id')

      vi.mocked(executionsClient.useQuery).mockReturnValue(EXECUTION)
    })

    it('excludes the subworkflow trigger row while keeping executable activities', () => {
      const WORKFLOW_DEF_WITH_SUBWORKFLOW_TRIGGER: WorkflowDefShape = {
        nodes: [{ id: 'task-1', name: 'Process data' }],
        triggers: [{ id: 'child-start', type: 'subworkflow_trigger', name: 'Child invocation' }],
      }
      const EXECUTION_WITH_SUBWORKFLOW_TRIGGER = {
        ...EXECUTION,
        data: {
          ...EXECUTION.data,
          activities: [
            {
              activity_id: 'child-start',
              status: 'completed',
              started_at: '2024-01-01T00:00:00Z',
              completed_at: '2024-01-01T00:00:00Z',
            },
            {
              activity_id: 'task-1',
              status: 'completed',
              started_at: '2024-01-01T00:00:30Z',
              completed_at: '2024-01-01T00:01:00Z',
            },
          ],
        },
      }

      vi.mocked(executionsClient.useQuery).mockReturnValue({ ...EXECUTION_WITH_SUBWORKFLOW_TRIGGER, refetch: vi.fn() })

      renderPanel(WORKFLOW_DEF_WITH_SUBWORKFLOW_TRIGGER)

      // Non-form triggers (here subworkflow_trigger) stay filtered out of the list.
      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.queryByText('Child invocation')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('activity-status-label')).toHaveLength(1)

      vi.mocked(executionsClient.useQuery).mockReturnValue(EXECUTION)
    })
  })

  describe('activity table columns', () => {
    it('renders original column headers without sort controls', () => {
      renderPanel(WORKFLOW_DEF)

      expect(screen.getByRole('columnheader', { name: /Name/i })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: /Started/i })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: /Ended/i })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: /Elapsed time/i })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: /Status/i })).toBeInTheDocument()
      expect(screen.queryByRole('columnheader', { name: /Type/i })).not.toBeInTheDocument()
    })

    it('orders activities chronologically by default (earlier started first)', () => {
      renderPanel(WORKFLOW_DEF)

      const labels = screen.getAllByTestId('activity-status-label')
      // task-1 started at 00:00, task-2 at 00:01 — chronological keeps that order
      expect(labels[0]).toHaveTextContent('completed')
      expect(labels[1]).toHaveTextContent('running')
    })

    it('keeps chronological order in Details compact list', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      await selectViewMode(user, 'Details')

      const activityList = screen.getByRole('list', { name: 'Activity list' })
      const items = within(activityList).getAllByRole('listitem')
      expect(items[0]).toHaveTextContent('Process data')
      expect(items[1]).toHaveTextContent('Send notification')
    })
  })

  describe('v2 workflow definition (nodes[])', () => {
    it('shows activity names from v2 nodes array', () => {
      renderPanel(WORKFLOW_DEF_V2)

      expect(screen.getByText('My AI Agent')).toBeInTheDocument()
      expect(screen.getByText('Data Processor')).toBeInTheDocument()
    })

    it('does not fall back to activity IDs when v2 nodes provide names', () => {
      renderPanel(WORKFLOW_DEF_V2)

      expect(screen.queryByText('task-1')).not.toBeInTheDocument()
      expect(screen.queryByText('task-2')).not.toBeInTheDocument()
    })
  })

  describe('v2 nodes takes precedence over v1 workflow.activities', () => {
    it('uses v2 node names when both nodes and workflow.activities are present', () => {
      renderPanel(WORKFLOW_DEF_MIXED)

      expect(screen.getByText('V2 Agent Name')).toBeInTheDocument()
      expect(screen.getByText('V2 Processor Name')).toBeInTheDocument()

      expect(screen.queryByText('V1 Process data')).not.toBeInTheDocument()
      expect(screen.queryByText('V1 Send notification')).not.toBeInTheDocument()
    })
  })

  describe('query failure', () => {
    afterEach(() => {
      vi.mocked(executionsClient.useQuery).mockReturnValue({
        ...EXECUTION,
        refetch: vi.fn(),
      })
    })

    it('fills the panel and centers the error when the execution query fails', () => {
      vi.mocked(executionsClient.useQuery).mockReturnValue({
        data: undefined,
        isLoading: false,
        isPending: false,
        error: new Error('Internal server error'),
        refetch: vi.fn(),
      } as ReturnType<typeof executionsClient.useQuery>)

      renderPanel(WORKFLOW_DEF)

      expect(screen.getByRole('heading', { name: 'Run details' })).toBeInTheDocument()
      expect(screen.getByText('Error loading execution')).toBeInTheDocument()
      expect(screen.getByTestId('execution-details-query-fallback-panel')).toBeInTheDocument()
      expect(screen.getByTestId('execution-details-query-state-region')).toBeInTheDocument()
    })

    it('fills the panel and centers the loading state while the execution query is pending', () => {
      vi.mocked(executionsClient.useQuery).mockReturnValue({
        data: undefined,
        isLoading: true,
        isPending: true,
        error: null,
        refetch: vi.fn(),
      } as ReturnType<typeof executionsClient.useQuery>)

      renderPanel(WORKFLOW_DEF)

      expect(screen.getByRole('heading', { name: 'Run details' })).toBeInTheDocument()
      expect(screen.getByTestId('execution-details-query-state-region')).toBeInTheDocument()
    })
  })

  describe('fallback behavior', () => {
    it('uses activity ID when no workflow definition is provided', () => {
      renderPanel()

      expect(screen.getByText('task-1')).toBeInTheDocument()
      expect(screen.getByText('task-2')).toBeInTheDocument()
    })

    it('uses activity ID when workflow definition is null', () => {
      renderPanel(null)

      expect(screen.getByText('task-1')).toBeInTheDocument()
      expect(screen.getByText('task-2')).toBeInTheDocument()
    })
  })

  describe('accessibility', () => {
    it('has no accessibility violations', async () => {
      const { container } = renderPanel(WORKFLOW_DEF)

      // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to
      // tab panels that are not in the DOM (only the active panel is rendered).
      const results = await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })
      expect(results).toHaveNoViolations()
    })
  })

  describe('panel expand control', () => {
    it('renders the expand control in the header when provided', () => {
      render(
        <ExecutionDetailsPanel
          executionId="exec-123"
          workflowDefinition={WORKFLOW_DEF}
          panelExpandControl={{ isExpanded: false, onToggle: vi.fn() }}
        />
      )

      expect(screen.getByRole('button', { name: 'Expand panel' })).toBeInTheDocument()
    })
  })

  describe('headerLabel and close button', () => {
    it('renders default title when headerLabel is not provided', () => {
      renderPanel(WORKFLOW_DEF)

      expect(screen.getByText('Current run details')).toBeInTheDocument()
    })

    it('renders custom headerLabel when provided', () => {
      renderPanelWithClose(vi.fn(), 'Most recent run details')

      expect(screen.getByText('Most recent run details')).toBeInTheDocument()
      expect(screen.queryByText('Current run details')).not.toBeInTheDocument()
    })

    it('does not render a close button when onClosePanel is not provided', () => {
      renderPanel(WORKFLOW_DEF)

      expect(screen.queryByRole('button', { name: 'Close run details panel' })).not.toBeInTheDocument()
    })

    it('renders a close button when onClosePanel is provided', () => {
      renderPanelWithClose(vi.fn())

      expect(screen.getByRole('button', { name: 'Close run details panel' })).toBeInTheDocument()
    })

    it('calls onClosePanel when the close button is clicked', async () => {
      const user = userEvent.setup()
      const onClosePanel = vi.fn()
      renderPanelWithClose(onClosePanel)

      await user.click(screen.getByRole('button', { name: 'Close run details panel' }))

      expect(onClosePanel).toHaveBeenCalledTimes(1)
    })
  })

  describe('view mode toggle', () => {
    it('renders Overview and Details nav links', () => {
      renderPanel(WORKFLOW_DEF)

      expect(getViewModeControl('Overview')).toHaveAttribute('href', '#run-overview')
      expect(getViewModeControl('Details')).toHaveAttribute('href', '#run-details')
    })

    it('allows keyboard focus on Overview and Details nav links', () => {
      renderPanel(WORKFLOW_DEF)

      const overview = getViewModeControl('Overview')
      const details = getViewModeControl('Details')

      overview.focus()
      expect(overview).toHaveFocus()

      details.focus()
      expect(details).toHaveFocus()
    })

    it('defaults to Overview mode with activity table visible', () => {
      renderPanel(WORKFLOW_DEF)

      expect(getViewModeControl('Overview')).toHaveAttribute('aria-current', 'page')
      expect(getViewModeControl('Details')).not.toHaveAttribute('aria-current', 'page')
      expect(screen.getByText('Process data')).toBeInTheDocument()
    })

    it('keeps Overview and Details available and defaults to Details in retry mode', async () => {
      const user = userEvent.setup()
      render(
        <ExecutionDetailsPanel
          executionId="exec-123"
          workflowDefinition={WORKFLOW_DEF}
          selectedNodeId="task-1"
          retryMode
        />
      )

      expect(getViewModeControl('Overview')).toBeInTheDocument()
      expect(getViewModeControl('Details')).toHaveAttribute('aria-current', 'page')

      await selectViewMode(user, 'Overview')

      expect(getViewModeControl('Overview')).toHaveAttribute('aria-current', 'page')
      expect(getViewModeControl('Details')).not.toHaveAttribute('aria-current', 'page')
    })

    it('selects the first activity by default when switching to Details mode', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      await selectViewMode(user, 'Details')

      expect(getViewModeControl('Details')).toHaveAttribute('aria-current', 'page')
      expect(screen.queryByText(/Select a step/)).not.toBeInTheDocument()
      expect(screen.getAllByText('Process data').length).toBeGreaterThanOrEqual(1)
    })

    it('keeps the selected activity when switching between Overview and Details tabs', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      await selectViewMode(user, 'Details')

      const activityList = screen.getByRole('list', { name: 'Activity list' })
      await user.click(within(activityList).getByText('Send notification'))

      await selectViewMode(user, 'Overview')
      await selectViewMode(user, 'Details')

      expect(screen.getAllByText('Send notification').length).toBeGreaterThanOrEqual(1)
      expect(screen.queryByText(/Select a step/)).not.toBeInTheDocument()
    })

    it('switches back to Overview mode', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      await selectViewMode(user, 'Details')
      await selectViewMode(user, 'Overview')

      expect(getViewModeControl('Overview')).toHaveAttribute('aria-current', 'page')
      expect(screen.getByText('Process data')).toBeInTheDocument()
    })

    it('renders the shared header wrapper in Overview and Details modes', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      const overviewHeader = screen.getByTestId('execution-details-panel-header')
      expect(within(overviewHeader).getByText('Current run details')).toBeInTheDocument()

      await selectViewMode(user, 'Details')

      const detailsHeader = screen.getByTestId('execution-details-panel-header')
      expect(within(detailsHeader).getByText('Current run details')).toBeInTheDocument()
    })
  })

  describe('activity filters', () => {
    it('renders a filter toolbar in overview mode', () => {
      renderPanel(WORKFLOW_DEF)

      const region = screen.getByRole('region', { name: 'Activity filter' })
      expect(within(region).getByRole('search', { name: 'Filters' })).toBeInTheDocument()
    })

    it('renders a filter toolbar in details mode', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      await selectViewMode(user, 'Details')

      const region = screen.getByRole('region', { name: 'Activity filter' })
      expect(within(region).getByRole('search', { name: 'Filters' })).toBeInTheDocument()
    })

    it('shows empty state when filters match no activities', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      const toolbar = screen.getByRole('search', { name: 'Filters' })
      const filterInput = within(toolbar).getByRole('textbox')
      await user.type(filterInput, 'nonexistent-activity-xyz{Enter}')

      expect(screen.getByText('No results found')).toBeInTheDocument()
    })

    it('shows clear all button in empty state', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      const toolbar = screen.getByRole('search', { name: 'Filters' })
      const filterInput = within(toolbar).getByRole('textbox')
      await user.type(filterInput, 'nonexistent-activity-xyz{Enter}')

      expect(screen.getByRole('button', { name: 'Clear all filters' })).toBeInTheDocument()
    })

    it('persists filters when switching between Overview and Details tabs', async () => {
      const user = userEvent.setup()
      renderPanel(WORKFLOW_DEF)

      const toolbar = screen.getByRole('search', { name: 'Filters' })
      const filterInput = within(toolbar).getByRole('textbox')
      await user.type(filterInput, 'Process{Enter}')

      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.queryByText('Send notification')).not.toBeInTheDocument()

      await selectViewMode(user, 'Details')

      const activityList = screen.getByRole('list', { name: 'Activity list' })
      expect(within(activityList).getByText('Process data')).toBeInTheDocument()
      expect(within(activityList).queryByText('Send notification')).not.toBeInTheDocument()
    })
  })

  describe('accessibility (view mode toggle)', () => {
    // PF Nav + panel regions — exclude known happy-dom false positives if needed.
    const axeTabRules = { rules: { 'aria-valid-attr-value': { enabled: false } } }

    it('has no violations in default state', async () => {
      const { container } = renderPanel(WORKFLOW_DEF)
      expect(await axe(container, axeTabRules)).toHaveNoViolations()
    })

    it('has no violations with close button', async () => {
      const { container } = renderPanelWithClose(vi.fn(), 'Most recent run details')
      expect(await axe(container, axeTabRules)).toHaveNoViolations()
    })
  })
})
