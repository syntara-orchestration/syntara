import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useResetOnExecutionChange } from './useExecutionDetailPageModel'

const mockReset = vi.fn()

vi.mock('../../workflows/stores/useExecutionStore', () => ({
  useExecutionStore: {
    getState: () => ({ reset: mockReset }),
  },
}))

describe('useResetOnExecutionChange', () => {
  beforeEach(() => {
    mockReset.mockClear()
  })

  it('resets the execution store when the route execution id changes', () => {
    const { rerender } = renderHook(
      ({ executionId }: { executionId: string | undefined }) => useResetOnExecutionChange(executionId),
      {
        initialProps: { executionId: 'exec-a' },
      }
    )

    expect(mockReset).toHaveBeenCalledTimes(1)
    mockReset.mockClear()

    rerender({ executionId: 'exec-b' })
    expect(mockReset).toHaveBeenCalledTimes(1)
  })

  it('does not reset when executionId is undefined', () => {
    renderHook(() => useResetOnExecutionChange(undefined))
    expect(mockReset).not.toHaveBeenCalled()
  })
})
