import { ActivityTypeEnum } from '@syntara/contracts'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { createTestRouter } from '../../test/createTestRouter'
import type { ActivityState } from '../workflows/execution/types'

import { CompactActivityList } from './CompactActivityList'
import type { ActivityOrderItem } from './ExecutionActivityTable'

vi.mock('./ExecutionStatus', () => ({
  ActivityStatusLabel: ({ status, replayed }: { status: string; replayed?: boolean }) => (
    <span>
      {status}
      {replayed && <span data-testid="activity-status-label-replayed" />}
    </span>
  ),
}))

const mockNavigate = vi.fn()
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    Link: ({ to, children, ...rest }: { to: string; children?: ReactNode } & Record<string, unknown>) => (
      <a href={to} {...rest}>
        {children}
      </a>
    ),
    useNavigate: () => mockNavigate,
  }
})

function state(id: string, overrides: Partial<ActivityState> = {}): [string, ActivityState] {
  return [id, { activityId: id, status: 'pending', ...overrides }]
}

const order: ActivityOrderItem[] = [
  { id: 'task-1', name: 'Fetch Data', type: ActivityTypeEnum.SCRIPT_PYTHON },
  { id: 'task-2', type: ActivityTypeEnum.SCRIPT_PYTHON },
]

const states = new Map([
  state('task-1', { status: 'completed', startedAt: '2024-01-01T00:00:00Z', completedAt: '2024-01-01T00:01:00Z' }),
  state('task-2', { status: 'failed' }),
])

// Sub-workflow run links render SynLink (a TanStack Router createLink component),
// which calls useLinkProps and therefore needs a router context. Render those
// cases inside a test router so the link resolves and its href can be asserted.
function renderWithRouter(ui: ReactNode, path = '/') {
  const Wrapper = createTestRouter(path)
  return render(<Wrapper>{ui}</Wrapper>)
}

describe('CompactActivityList', () => {
  it('renders activity names, falling back to ID', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} />)

    expect(screen.getByText('Fetch Data')).toBeInTheDocument()
    expect(screen.getByText('task-2')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Activity list' })).toHaveClass('pf-m-compact')
  })

  it('renders status for each activity', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} />)

    expect(screen.getByText('completed')).toBeInTheDocument()
    expect(screen.getByText('failed')).toBeInTheDocument()
  })

  it('includes activity title and status in each row accessible name', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} onRowClick={vi.fn()} />)

    const list = screen.getByRole('list', { name: 'Activity list' })
    expect(within(list).getByRole('listitem', { name: 'Fetch Data, Successful' })).toBeInTheDocument()
    expect(within(list).getByRole('listitem', { name: 'task-2, Failed' })).toBeInTheDocument()
  })

  it('uses approval waiting label in row accessible name', () => {
    const approvalOrder: ActivityOrderItem[] = [{ id: 'appr-1', name: 'Approve change', type: 'approval' }]
    const approvalStates = new Map([state('appr-1', { status: 'waiting' })])

    render(<CompactActivityList activityStates={approvalStates} activityOrder={approvalOrder} onRowClick={vi.fn()} />)

    const list = screen.getByRole('list', { name: 'Activity list' })
    expect(within(list).getByRole('listitem', { name: 'Approve change, Waiting for approval' })).toBeInTheDocument()
  })

  it('uses Running label in row accessible name for waiting wait nodes', () => {
    const waitOrder: ActivityOrderItem[] = [{ id: 'wait-1', name: 'Pause', type: 'wait' }]
    const waitStates = new Map([state('wait-1', { status: 'waiting' })])

    render(<CompactActivityList activityStates={waitStates} activityOrder={waitOrder} onRowClick={vi.fn()} />)

    const list = screen.getByRole('list', { name: 'Activity list' })
    expect(within(list).getByRole('listitem', { name: 'Pause, Running' })).toBeInTheDocument()
  })

  it('shows time range when activity has start and end times', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} />)

    const timeElements = screen.getAllByText((_, el) => {
      if (el?.tagName !== 'SMALL') return false
      return el.textContent?.includes(' - ') ?? false
    })
    expect(timeElements.length).toBeGreaterThan(0)
  })

  it('calls onRowClick with node id and name when row is clicked', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn()

    render(<CompactActivityList activityStates={states} activityOrder={order} onRowClick={onRowClick} />)

    await user.click(screen.getByText('Fetch Data'))
    expect(onRowClick).toHaveBeenCalledWith('task-1', 'Fetch Data')
  })

  it('calls onRowClick with id as name when name is not provided', async () => {
    const user = userEvent.setup()
    const onRowClick = vi.fn()

    render(<CompactActivityList activityStates={states} activityOrder={order} onRowClick={onRowClick} />)

    await user.click(screen.getByText('task-2'))
    expect(onRowClick).toHaveBeenCalledWith('task-2', 'task-2')
  })

  it('highlights selected row', () => {
    render(
      <CompactActivityList activityStates={states} activityOrder={order} selectedNodeId="task-1" onRowClick={vi.fn()} />
    )

    const items = screen.getAllByRole('listitem')
    expect(items[0]).toHaveClass('pf-m-selected')
    expect(items[1]).not.toHaveClass('pf-m-selected')
  })

  it('highlights only the selected loop iteration', () => {
    const loopOrder: ActivityOrderItem[] = [
      { id: 'task-1', name: 'Fetch Data (iter 0)' },
      { id: 'task-1#iter-1', name: 'Fetch Data (iter 1)' },
      { id: 'task-1#iter-2', name: 'Fetch Data (iter 2)' },
    ]

    render(
      <CompactActivityList
        activityStates={new Map(loopOrder.map(({ id }) => state(id)))}
        activityOrder={loopOrder}
        selectedNodeId="task-1#iter-1"
        onRowClick={vi.fn()}
      />
    )

    const items = screen.getAllByRole('listitem')
    expect(items[0]).not.toHaveClass('pf-m-selected')
    expect(items[1]).toHaveClass('pf-m-selected')
    expect(items[2]).not.toHaveClass('pf-m-selected')
  })

  it('marks a row replayed when its start predates the retry baseline', () => {
    render(
      <CompactActivityList activityStates={states} activityOrder={order} replayBaselineAt="2024-01-02T00:00:00Z" />
    )

    expect(screen.getAllByTestId('activity-status-label-replayed')).toHaveLength(1)
  })

  it('does not mark a retained failure without output as replayed', () => {
    render(
      <CompactActivityList
        activityStates={new Map([state('task-1', { status: 'failed', startedAt: '2024-01-01T00:00:00Z' })])}
        activityOrder={[{ id: 'task-1', name: 'Script', type: ActivityTypeEnum.SCRIPT_PYTHON }]}
        replayBaselineAt="2024-01-02T00:00:00Z"
      />
    )

    expect(screen.queryByTestId('activity-status-label-replayed')).not.toBeInTheDocument()
  })

  it('does not mark a row replayed when there is no retry baseline', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} />)

    expect(screen.queryByTestId('activity-status-label-replayed')).not.toBeInTheDocument()
  })

  it('shows pending status when activity state is missing', () => {
    const emptyStates = new Map<string, ActivityState>()
    render(<CompactActivityList activityStates={emptyStates} activityOrder={[{ id: 'x', name: 'X' }]} />)

    expect(screen.getByText('pending')).toBeInTheDocument()
  })

  it('renders a View sub-workflow run link for a sub_workflow row', async () => {
    const swOrder: ActivityOrderItem[] = [{ id: 'run_child', name: 'Dispatch', type: 'sub_workflow' }]
    const swStates = new Map([
      state('run_child', {
        status: 'completed',
        outputData: { child_execution_id: 'child-9', workflow_name: 'Child WF' },
      }),
    ])
    renderWithRouter(<CompactActivityList activityStates={swStates} activityOrder={swOrder} />)

    const link = await screen.findByRole('link', { name: /View sub-workflow run: Child WF/i })
    expect(link).toHaveAttribute('href', '/executions/child-9')
  })

  it('renders the run link from runtimeMetadata while the child is running', async () => {
    const swOrder: ActivityOrderItem[] = [{ id: 'run_child', name: 'Dispatch', type: 'sub_workflow' }]
    const swStates = new Map([
      state('run_child', {
        status: 'running',
        outputData: null,
        runtimeMetadata: { child_execution_id: 'child-live', child_workflow_name: 'Live Child' },
      }),
    ])
    renderWithRouter(<CompactActivityList activityStates={swStates} activityOrder={swOrder} />)

    const link = await screen.findByRole('link', { name: /View sub-workflow run: Live Child/i })
    expect(link).toHaveAttribute('href', '/executions/child-live')
  })

  it('does not render a sub-workflow link for non sub_workflow rows', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} />)
    expect(screen.queryByRole('link', { name: /View sub-workflow run/i })).not.toBeInTheDocument()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(
      <CompactActivityList activityStates={states} activityOrder={order} onRowClick={vi.fn()} />
    )
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it('uses selection when onRowClick is provided', () => {
    render(<CompactActivityList activityStates={states} activityOrder={order} onRowClick={vi.fn()} />)

    const list = screen.getByRole('list', { name: 'Activity list' })
    const firstItem = within(list).getAllByRole('listitem')[0]
    expect(firstItem).toHaveAttribute('tabindex', '0')
  })
})
