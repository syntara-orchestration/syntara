import type { SyntheticEvent } from 'react'
import { describe, expect, it } from 'vitest'

import { isModifiedNavClick } from './isModifiedNavClick'

function syntheticClick(overrides: Partial<MouseEvent> & { nativeEvent?: Event }): SyntheticEvent {
  return {
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    button: 0,
    nativeEvent: overrides.nativeEvent ?? new Event('click'),
    ...overrides,
  } as unknown as SyntheticEvent
}

describe('isModifiedNavClick', () => {
  it('returns false for undefined', () => {
    expect(isModifiedNavClick(undefined)).toBe(false)
  })

  it('detects modifiers on the synthetic event when nativeEvent is not a MouseEvent', () => {
    const event = syntheticClick({
      ctrlKey: true,
      nativeEvent: new Event('click'),
    })

    expect(isModifiedNavClick(event)).toBe(true)
  })

  it('falls back to native MouseEvent modifier keys', () => {
    const native = new MouseEvent('click', { ctrlKey: true, button: 0 })
    const event = syntheticClick({ nativeEvent: native })

    expect(isModifiedNavClick(event)).toBe(true)
  })

  it('returns false for an unmodified primary click with non-MouseEvent native', () => {
    const event = syntheticClick({ nativeEvent: new Event('click') })

    expect(isModifiedNavClick(event)).toBe(false)
  })

  it('detects non-primary mouse buttons', () => {
    const event = syntheticClick({ button: 1, nativeEvent: new Event('click') })

    expect(isModifiedNavClick(event)).toBe(true)
  })
})
