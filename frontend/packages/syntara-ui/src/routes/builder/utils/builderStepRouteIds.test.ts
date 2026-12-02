import { describe, expect, it } from 'vitest'

import { resolveFlowNodeIdForStableStep, resolveStableStepId } from './builderStepRouteIds'

describe('builderStepRouteIds', () => {
  it('maps trigger display ids to stable trigger ids', () => {
    const triggers = [{ id: 'snow_trigger' }, { id: 'manual_trigger' }]
    expect(resolveStableStepId('trigger-1', triggers)).toBe('manual_trigger')
  })

  it('keeps activity ids unchanged', () => {
    expect(resolveStableStepId('run_backup', [])).toBe('run_backup')
  })

  it('resolves stable trigger ids back to display ids for canvas lookup', () => {
    const triggers = [{ id: 'snow_trigger' }]
    expect(resolveFlowNodeIdForStableStep('snow_trigger', triggers)).toBe('trigger-0')
  })
})
