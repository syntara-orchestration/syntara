import { describe, expect, it } from 'vitest'

import { getStepEditorPanelSlotStyle } from './stepEditorPanelSlotStyle'

describe('getStepEditorPanelSlotStyle', () => {
  it('uses saved percentage basis when panel layout flag is off', () => {
    expect(getStepEditorPanelSlotStyle(false, true, 40)).toEqual({
      flexBasis: '40%',
      minWidth: 0,
    })
  })

  it('uses saved percentage basis in split layout', () => {
    expect(getStepEditorPanelSlotStyle(true, true, 48)).toEqual({
      flexGrow: 0,
      flexShrink: 1,
      flexBasis: '48%',
      minWidth: 0,
      maxWidth: '100%',
    })
  })

  it('fills the row when a section is expanded after resizing', () => {
    const style = getStepEditorPanelSlotStyle(true, false, 48)

    expect(style.flexGrow).toBe(1)
    expect(style.flexBasis).toBe('100%')
    expect(style.width).toBe('100%')
  })
})
