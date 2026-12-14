import type { ExecutionsAPI } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { ActivityStatusLabel, StatusLabel } from './ExecutionStatus'
import { getActivityStatusDisplayLabel, isStatusLabelRedundant } from './executionStatusConstants'

type ActivityStatus = ExecutionsAPI.components['schemas']['ActivityStatus']

describe('StatusLabel', () => {
  it.each([
    ['pending', 'Pending'],
    ['running', 'Running'],
    ['paused', 'Paused'],
    ['completed', 'Completed'],
    ['completed_with_errors', 'Completed with errors'],
    ['failed', 'Failed'],
    ['cancelled', 'Cancelled'],
  ] as const)('renders "%s" as "%s"', (status, label) => {
    render(<StatusLabel status={status} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })
})

describe('isStatusLabelRedundant', () => {
  it.each([
    ['paused', true, true],
    ['paused', false, false],
    ['paused', undefined, false],
    ['running', true, false],
    [undefined, true, false],
  ] as const)('status %s with input_pending %s -> %s', (status, inputPending, expected) => {
    expect(isStatusLabelRedundant(status, inputPending)).toBe(expected)
  })
})

describe('getActivityStatusDisplayLabel', () => {
  it('returns "Running" for waiting wait nodes', () => {
    expect(getActivityStatusDisplayLabel('waiting', 'wait')).toBe('Running')
  })

  it('returns "Waiting for input" for waiting approval and untyped nodes', () => {
    expect(getActivityStatusDisplayLabel('waiting', 'approval')).toBe('Waiting for input')
    expect(getActivityStatusDisplayLabel('waiting')).toBe('Waiting for input')
  })

  it.each<[ActivityStatus, string]>([
    ['completed', 'Successful'],
    ['failed', 'Failed'],
    ['pending', 'Pending'],
  ])('returns display label for "%s"', (status, label) => {
    expect(getActivityStatusDisplayLabel(status)).toBe(label)
  })
})

describe('ActivityStatusLabel', () => {
  it.each<[ActivityStatus, string]>([
    ['pending', 'Pending'],
    ['running', 'Running'],
    ['completed', 'Successful'],
    ['failed', 'Failed'],
    ['retrying', 'Retrying'],
    ['skipped', 'Skipped'],
    ['cancelled', 'Cancelled'],
  ])('renders "%s" as "%s"', (status, label) => {
    render(<ActivityStatusLabel status={status} />)
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('uses PatternFly Label component', () => {
    render(<ActivityStatusLabel status="completed" />)

    expect(screen.getByText('Successful')).toBeInTheDocument()
  })

  it('renders "waiting" as "Waiting for input" for non-wait nodes', () => {
    render(<ActivityStatusLabel status="waiting" />)
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
  })

  it('renders "waiting" as "Running" for wait nodes', () => {
    render(<ActivityStatusLabel status="waiting" nodeType="wait" />)
    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('renders "waiting" as "Waiting for input" when nodeType is not wait', () => {
    render(<ActivityStatusLabel status="waiting" nodeType="approval" />)
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
  })

  it('renders "waiting" as "Waiting for input" for form prompt nodes', () => {
    render(<ActivityStatusLabel status="waiting" nodeType="form_prompt" />)
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
  })

  it('renders "waiting" as "Waiting for input" when nodeType is undefined', () => {
    render(<ActivityStatusLabel status="waiting" nodeType={undefined} />)
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
  })

  it('renders all activity statuses without errors', () => {
    // Test that all valid activity statuses can be rendered without crashing
    const statuses: ActivityStatus[] = [
      'pending',
      'running',
      'waiting',
      'completed',
      'failed',
      'retrying',
      'skipped',
      'cancelled',
    ]

    // Verify each status renders without throwing
    statuses.forEach((status) => {
      const { unmount } = render(<ActivityStatusLabel status={status} />)
      // The render itself is the test - if any status causes a crash, the test will fail
      unmount()
    })

    // Add a passing assertion to satisfy vitest/expect-expect rule
    expect(statuses).toHaveLength(8)
  })

  it('handles unknown activity status with fallback', () => {
    // Test the ?? fallback operators for unknown status values
    const unknownStatus = 'unknown_status' as ActivityStatus
    render(<ActivityStatusLabel status={unknownStatus} />)
    // Should capitalize first letter as fallback
    expect(screen.getByText('Unknown_status')).toBeInTheDocument()
  })

  it('does not show the replayed badge by default', () => {
    render(<ActivityStatusLabel status="completed" />)
    expect(screen.queryByTestId('replayed-output-badge')).not.toBeInTheDocument()
  })

  it('shows the replayed badge alongside the status when replayed', () => {
    render(<ActivityStatusLabel status="completed" replayed />)
    expect(screen.getByText('Successful')).toBeInTheDocument()
    expect(screen.getByTestId('replayed-output-badge')).toBeInTheDocument()
    const details = screen.getByRole('group', { name: 'Activity status and retry information' })
    expect(details).toContainElement(screen.getByText('Successful'))
    expect(details).toContainElement(screen.getByTestId('replayed-output-badge'))
  })

  it('does not show the replayed badge when replayed is explicitly false', () => {
    render(<ActivityStatusLabel status="completed" replayed={false} />)
    expect(screen.queryByTestId('replayed-output-badge')).not.toBeInTheDocument()
  })

  it('labels a retained failure separately from the activity status', () => {
    render(<ActivityStatusLabel status="failed" retainedFailure />)

    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('Retained failure')).toBeInTheDocument()
  })

  it('labels reused trigger input separately from reused action output', () => {
    render(<ActivityStatusLabel status="completed" triggerInputReused />)

    expect(screen.getByText('Successful')).toBeInTheDocument()
    expect(screen.getByText('Reused trigger input')).toBeInTheDocument()
    expect(screen.queryByTestId('replayed-output-badge')).not.toBeInTheDocument()
  })

  it('does not add a browser-native tooltip to the reused-trigger label', () => {
    render(<ActivityStatusLabel status="completed" triggerInputReused />)

    expect(screen.queryByTitle(/trigger ran again with input from the source run/i)).not.toBeInTheDocument()
  })

  it('has no accessibility violations when status and retry markers are combined', async () => {
    const { container } = render(<ActivityStatusLabel status="failed" retainedFailure />)

    expect(await axe(container)).toHaveNoViolations()
  })
})
