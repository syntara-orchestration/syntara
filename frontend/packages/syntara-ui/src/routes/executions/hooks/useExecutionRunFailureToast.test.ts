import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ExecutionVisualization } from '../../workflows/execution/types'
import { useExecutionStore } from '../../workflows/stores/useExecutionStore'

import { useExecutionRunFailureToast } from './useExecutionRunFailureToast'

const mockShowError = vi.fn()

vi.mock('../../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({
    showError: mockShowError,
    showSuccess: vi.fn(),
    showInfo: vi.fn(),
    showWarning: vi.fn(),
  }),
}))

const FAILURE_TOAST = {
  title: 'My Workflow run failed',
  description: 'View the run logs and copy to the editor to debug within the editor',
}

describe('useExecutionRunFailureToast', () => {
  beforeEach(() => {
    mockShowError.mockClear()
    useExecutionStore.setState({ visualization: null, lastEventId: null })
  })

  it('does not toast when the first observed status is already failed', () => {
    renderHook(() => useExecutionRunFailureToast('failed', 'My Workflow'))
    expect(mockShowError).not.toHaveBeenCalled()
  })

  it('toasts when status transitions from running to failed', () => {
    const { rerender } = renderHook(
      ({ status }: { status: string | undefined }) => useExecutionRunFailureToast(status, 'My Workflow'),
      { initialProps: { status: 'running' } }
    )

    rerender({ status: 'failed' })

    expect(mockShowError).toHaveBeenCalledTimes(1)
    expect(mockShowError).toHaveBeenCalledWith(FAILURE_TOAST)
  })

  it('toasts when status transitions directly to failed after a non-terminal status', () => {
    const { rerender } = renderHook(
      ({ status }: { status: string | undefined }) => useExecutionRunFailureToast(status, 'My Workflow'),
      { initialProps: { status: 'pending' } }
    )

    rerender({ status: 'failed' })

    expect(mockShowError).toHaveBeenCalledTimes(1)
  })

  it('shows one toast when store live status and prop update together on failure', () => {
    const { rerender } = renderHook(
      ({ status }: { status: string | undefined }) => useExecutionRunFailureToast(status, 'My Workflow'),
      { initialProps: { status: 'running' } }
    )

    act(() => {
      const visualization: ExecutionVisualization = {
        executionId: 'exec-1',
        workflowId: 'wf-1',
        status: 'failed',
        workflowDefinition: {},
        activities: new Map(),
        createdAt: '2026-01-01T00:00:00Z',
      }
      useExecutionStore.setState({ visualization })
    })
    rerender({ status: 'failed' })

    expect(mockShowError).toHaveBeenCalledTimes(1)
    expect(mockShowError).toHaveBeenCalledWith(FAILURE_TOAST)
  })
})
