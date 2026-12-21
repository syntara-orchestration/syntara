import { describe, expect, it } from 'vitest'

import { executionRefetchInterval, executionsListRefetchInterval } from './executionPolling'

describe('executionRefetchInterval', () => {
  it('returns 3000 when status is undefined', () => {
    expect(executionRefetchInterval({ state: { data: undefined } })).toBe(3000)
  })

  it('returns 3000 when status is pending', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'pending' } } })).toBe(3000)
  })

  it('returns 3000 when status is running', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'running' } } })).toBe(3000)
  })

  it('returns false when status is paused and the live stream is healthy', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'paused' } } })).toBe(false)
  })

  it('returns 3000 when status is paused and the live stream is stale', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'paused' } } }, true)).toBe(3000)
  })

  it('returns false when status is completed', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'completed' } } })).toBe(false)
  })

  it('returns false when status is failed', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'failed' } } })).toBe(false)
  })

  it('returns false when status is cancelled', () => {
    expect(executionRefetchInterval({ state: { data: { status: 'cancelled' } } })).toBe(false)
  })
})

describe('executionsListRefetchInterval', () => {
  it('returns 30000 before the list has loaded', () => {
    expect(executionsListRefetchInterval({ state: { data: undefined } })).toBe(30_000)
  })

  it('returns 30000 when the list is empty', () => {
    expect(executionsListRefetchInterval({ state: { data: { resources: [] } } })).toBe(30_000)
  })

  it('returns 3000 when a run is pending', () => {
    expect(
      executionsListRefetchInterval({
        state: { data: { resources: [{ status: 'completed' }, { status: 'pending' }] } },
      })
    ).toBe(3000)
  })

  it('returns 3000 when a run is running', () => {
    expect(executionsListRefetchInterval({ state: { data: { resources: [{ status: 'running' }] } } })).toBe(3000)
  })

  it('returns 30000 when no run is pending or running', () => {
    expect(
      executionsListRefetchInterval({
        state: {
          data: {
            resources: [{ status: 'completed' }, { status: 'paused' }, { status: 'failed' }, { status: 'cancelled' }],
          },
        },
      })
    ).toBe(30_000)
  })
})
