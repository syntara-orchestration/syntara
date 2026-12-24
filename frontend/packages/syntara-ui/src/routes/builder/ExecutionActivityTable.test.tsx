import { ActivityTypeEnum } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { createTestRouter } from '../../test/createTestRouter'
import type { ActivityState } from '../workflows/execution/types'

import { ExecutionActivityTable, type ActivityOrderItem } from './ExecutionActivityTable'

vi.mock('./ExecutionStatus', () => ({
  ActivityStatusLabel: ({ status, replayed }: { status: string; replayed?: boolean }) => (
    <div data-testid="activity-status-label">
      {status}
      {replayed && <span data-testid="activity-status-label-replayed" />}
    </div>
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

const T0 = '2024-01-01T00:00:00Z'
const T2 = '2024-01-01T00:01:00Z'
const NOW = Date.parse('2024-01-01T00:02:00Z')

function state(id: string, overrides: Partial<ActivityState> = {}): [string, ActivityState] {
  return [id, { activityId: id, status: 'pending', ...overrides }]
}

type RenderTableArgs = {
  states?: Map<string, ActivityState>
  order?: ActivityOrderItem[]
  selectedNodeId?: string | null
  replayBaselineAt?: string | null
}

function executionActivityTableElement({
  states = new Map<string, ActivityState>(),
  order = [],
  selectedNodeId,
  replayBaselineAt,
}: RenderTableArgs = {}) {
  return (
    <ExecutionActivityTable
      activityStates={states}
      activityOrder={order}
      now={NOW}
      selectedNodeId={selectedNodeId}
      replayBaselineAt={replayBaselineAt}
    />
  )
}

function renderTable(args: RenderTableArgs = {}) {
  return render(executionActivityTableElement(args))
}

// Sub-workflow run links render SynLink (a TanStack Router createLink component),
// which calls useLinkProps and therefore needs a router context. Render those
// cases inside a test router so the link resolves and its href can be asserted.
function renderTableWithRouter(args: RenderTableArgs = {}, path = '/') {
  const Wrapper = createTestRouter(path)
  return render(<Wrapper>{executionActivityTableElement(args)}</Wrapper>)
}

describe('ExecutionActivityTable', () => {
  describe('activity rows', () => {
    it('renders name, or falls back to activity ID', () => {
      renderTable({
        states: new Map([state('task-1'), state('task-2')]),
        order: [{ id: 'task-1', name: 'Process data' }, { id: 'task-2' }],
      })

      expect(screen.getByText('Process data')).toBeInTheDocument()
      expect(screen.getByText('task-2')).toBeInTheDocument()
    })

    it('shows formatted dates and elapsed for completed activity', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed', startedAt: T0, completedAt: T2 })]),
        order: [{ id: 'task-1', name: 'Task', type: ActivityTypeEnum.SCRIPT_PYTHON }],
      })

      expect(screen.getByText('1m 0s')).toBeInTheDocument()
    })

    it('shows dashes for pending activity', () => {
      renderTable({
        states: new Map([state('task-1')]),
        order: [{ id: 'task-1', name: 'Task' }],
      })

      expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3)
    })

    it('shows live elapsed for running activity', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'running', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })

      expect(screen.getByText('2m 0s')).toBeInTheDocument()
    })

    it('renders correct status per row', () => {
      renderTable({
        states: new Map([state('a', { status: 'completed' }), state('b', { status: 'failed' })]),
        order: [
          { id: 'a', name: 'A' },
          { id: 'b', name: 'B' },
        ],
      })

      const labels = screen.getAllByTestId('activity-status-label')
      expect(labels[0]).toHaveTextContent('completed')
      expect(labels[1]).toHaveTextContent('failed')
    })

    it('highlights only the selected loop iteration', () => {
      const order: ActivityOrderItem[] = [
        { id: 'task-1', name: 'Task (iter 0)' },
        { id: 'task-1#iter-1', name: 'Task (iter 1)' },
        { id: 'task-1#iter-2', name: 'Task (iter 2)' },
      ]

      renderTable({
        states: new Map(order.map(({ id }) => state(id))),
        order,
        selectedNodeId: 'task-1#iter-1',
      })

      const rows = screen.getAllByRole('row')
      expect(rows[1]).not.toHaveClass('pf-m-selected')
      expect(rows[2]).toHaveClass('pf-m-selected')
      expect(rows[3]).not.toHaveClass('pf-m-selected')
    })

    it('marks a row replayed when its start predates the retry baseline', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Task', type: ActivityTypeEnum.SCRIPT_PYTHON }],
        replayBaselineAt: T2,
      })

      expect(screen.getByTestId('activity-status-label-replayed')).toBeInTheDocument()
    })

    it('does not mark a retained failure without output as replayed', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'failed', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Script', type: ActivityTypeEnum.SCRIPT_PYTHON }],
        replayBaselineAt: T2,
      })

      expect(screen.queryByTestId('activity-status-label-replayed')).not.toBeInTheDocument()
    })

    it('does not mark a row replayed when there is no retry baseline', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Task', type: ActivityTypeEnum.SCRIPT_PYTHON }],
      })

      expect(screen.queryByTestId('activity-status-label-replayed')).not.toBeInTheDocument()
    })
  })

  describe('error details', () => {
    it('shows error message below a failed activity', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'failed', errorDetails: 'HTTP 403: Forbidden' })]),
        order: [{ id: 'task-1', name: 'Fetch data' }],
      })

      expect(screen.getByText('HTTP 403: Forbidden')).toBeInTheDocument()
    })

    it('does not show error row when errorDetails is absent', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed' })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })

      expect(screen.queryByText('HTTP 403: Forbidden')).not.toBeInTheDocument()
    })
  })

  describe('AAP job link column', () => {
    it('shows AAP link column when workflow has AAP steps', () => {
      renderTable({
        states: new Map([
          state('aap-1', {
            status: 'running',
            outputData: { job_url: 'https://aap.example.com/execution/jobs/playbook/123/output' },
          }),
        ]),
        order: [{ id: 'aap-1', name: 'Launch job', type: 'aap_job_template' }],
      })

      const link = screen.getByRole('link', { name: /View job in AAP/i })
      expect(link).toHaveAttribute('href', 'https://aap.example.com/execution/jobs/playbook/123/output')
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    })

    it('hides AAP column when no AAP steps exist', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed' })]),
        order: [{ id: 'task-1', name: 'Script step', type: 'script_python' }],
      })

      expect(screen.queryByRole('link', { name: /View job in AAP/i })).not.toBeInTheDocument()
      expect(screen.queryByRole('columnheader', { name: 'AAP job link' })).not.toBeInTheDocument()
    })

    it('shows empty cell for non-AAP rows when column is visible', () => {
      renderTable({
        states: new Map([
          state('task-1'),
          state('aap-1', { status: 'running', outputData: { job_url: 'https://aap.example.com/j/1' } }),
        ]),
        order: [
          { id: 'task-1', name: 'Script', type: 'script_python' },
          { id: 'aap-1', name: 'AAP Job', type: 'aap_job_template' },
        ],
      })

      const links = screen.getAllByRole('link', { name: /View job in AAP/i })
      expect(links).toHaveLength(1)
    })

    it('shows no link when AAP activity has no output yet', () => {
      renderTable({
        states: new Map([state('aap-1', { status: 'running' })]),
        order: [{ id: 'aap-1', name: 'Launch job', type: 'aap_job_template' }],
      })

      expect(screen.queryByRole('link', { name: /View job in AAP/i })).not.toBeInTheDocument()
    })
  })

  describe('elapsed time computation', () => {
    it('returns elapsed ms for a completed activity', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'completed', startedAt: T0, completedAt: T2 })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })
      // T0→T2 is 60 seconds
      expect(screen.getByText('1m 0s')).toBeInTheDocument()
    })

    it('returns live elapsed for a running activity using now', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'running', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })
      // T0→NOW is 120 seconds
      expect(screen.getByText('2m 0s')).toBeInTheDocument()
    })

    it('returns live elapsed for a retrying activity', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'retrying', startedAt: T0 })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })
      expect(screen.getByText('2m 0s')).toBeInTheDocument()
    })

    it('shows dash when activity has no startedAt', () => {
      renderTable({
        states: new Map([state('task-1', { status: 'pending' })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })
      // No start time → elapsed is undefined → dash rendered
      expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(1)
    })
  })

  describe('accessibility', () => {
    it('renders original column headers without sort controls', () => {
      renderTable()

      expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Started' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Ended' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Elapsed time' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: 'Status' })).toBeInTheDocument()
      expect(screen.getByRole('grid', { name: 'Activity states' })).toHaveClass('pf-m-compact')
      // Type column was removed — activities execute in chronological order
      expect(screen.queryByRole('columnheader', { name: 'Type' })).not.toBeInTheDocument()
    })

    it('has no accessibility violations', async () => {
      const { container } = renderTable({
        states: new Map([state('task-1', { status: 'completed', startedAt: T0, completedAt: T2 })]),
        order: [{ id: 'task-1', name: 'Task' }],
      })

      const results = await axe(container)
      expect(results).toHaveNoViolations()
    })
  })

  describe('sub-workflow run link', () => {
    it('shows a "View sub-workflow run" link for sub_workflow rows with a child', async () => {
      renderTableWithRouter({
        states: new Map([
          state('run_child', {
            status: 'completed',
            outputData: { child_execution_id: 'child-123', workflow_name: 'Notify Child' },
          }),
        ]),
        order: [{ id: 'run_child', name: 'Run Child', type: 'sub_workflow' }],
      })

      expect(await screen.findByRole('link', { name: /View sub-workflow run: Notify Child/i })).toHaveAttribute(
        'href',
        '/executions/child-123'
      )
    })

    it('links to the child execution', async () => {
      renderTableWithRouter({
        states: new Map([
          state('run_child', {
            status: 'completed',
            outputData: { child_execution_id: 'child-123', workflow_name: 'Notify Child' },
          }),
        ]),
        order: [{ id: 'run_child', name: 'Run Child', type: 'sub_workflow' }],
      })

      expect(await screen.findByRole('link', { name: /View sub-workflow run/i })).toHaveAttribute(
        'href',
        '/executions/child-123'
      )
    })

    it('links to the running child from runtimeMetadata before outputData is populated', async () => {
      renderTableWithRouter({
        states: new Map([
          state('run_child', {
            status: 'running',
            outputData: null,
            runtimeMetadata: { child_execution_id: 'child-live', child_workflow_name: 'Live Child' },
          }),
        ]),
        order: [{ id: 'run_child', name: 'Run Child', type: 'sub_workflow' }],
      })

      expect(await screen.findByRole('link', { name: /View sub-workflow run: Live Child/i })).toHaveAttribute(
        'href',
        '/executions/child-live'
      )
    })

    it('prefers runtimeMetadata over outputData when both carry a child reference', async () => {
      renderTableWithRouter({
        states: new Map([
          state('run_child', {
            status: 'completed',
            runtimeMetadata: { child_execution_id: 'child-live', child_workflow_name: 'Live Child' },
            outputData: { child_execution_id: 'child-done', workflow_name: 'Done Child' },
          }),
        ]),
        order: [{ id: 'run_child', name: 'Run Child', type: 'sub_workflow' }],
      })

      expect(await screen.findByRole('link', { name: /View sub-workflow run: Live Child/i })).toHaveAttribute(
        'href',
        '/executions/child-live'
      )
    })

    it('shows no link for a sub_workflow row without a child execution id', () => {
      renderTable({
        states: new Map([state('run_child', { status: 'running', outputData: null })]),
        order: [{ id: 'run_child', name: 'Run Child', type: 'sub_workflow' }],
      })

      expect(screen.queryByRole('link', { name: /View sub-workflow run/i })).not.toBeInTheDocument()
    })

    it('shows no sub-workflow link for non sub_workflow rows', () => {
      renderTable({
        states: new Map([
          state('task-1', {
            status: 'completed',
            outputData: { child_execution_id: 'child-123', workflow_name: 'Notify Child' },
          }),
        ]),
        order: [{ id: 'task-1', name: 'A Script', type: 'script' }],
      })

      expect(screen.queryByRole('link', { name: /View sub-workflow run/i })).not.toBeInTheDocument()
    })
  })
})
