import { describe, expect, it } from 'vitest'

import { stepTabPanelAttrs, stepTabPanelId } from './stepTabPanel'

describe('stepTabPanelId', () => {
  it('suffixes the base id with -panel', () => {
    expect(stepTabPanelId('step-7')).toBe('step-7-panel')
  })
})

describe('stepTabPanelAttrs', () => {
  it('returns no attributes when the step has no tabs', () => {
    expect(stepTabPanelAttrs(false, 'step-7', 'io')).toEqual({})
  })

  it('returns tabpanel ARIA attributes labelled by the active tab when the step has tabs', () => {
    expect(stepTabPanelAttrs(true, 'step-7', 'agent-steps')).toEqual({
      id: 'step-7-panel',
      role: 'tabpanel',
      'aria-label': 'agent-steps',
    })
  })

  it('reuses stepTabPanelId for the panel id', () => {
    const attrs = stepTabPanelAttrs(true, 'base', 'io') as { id: string }
    expect(attrs.id).toBe(stepTabPanelId('base'))
  })
})
