import { describe, expect, it } from 'vitest'

import { getStepEditorPanelVisibility, withResizablePanelDividers } from './stepEditorPanelVisibility'

describe('stepEditorPanelVisibility', () => {
  it('keeps all sections mounted but hides siblings when one section is expanded', () => {
    const visibility = getStepEditorPanelVisibility(true, 'input')

    expect(visibility.mountInputSection).toBe(true)
    expect(visibility.mountParamsSection).toBe(true)
    expect(visibility.mountOutputSection).toBe(true)
    expect(visibility.isInputSectionVisible).toBe(true)
    expect(visibility.isParamsSectionVisible).toBe(false)
    expect(visibility.isOutputSectionVisible).toBe(false)
  })

  it('shows resizable dividers only in split layout when panel layout is enabled', () => {
    const split = withResizablePanelDividers(getStepEditorPanelVisibility(true, 'split'), true)
    expect(split.showInputParamsDivider).toBe(true)
    expect(split.showParamsOutputDivider).toBe(true)

    const expanded = withResizablePanelDividers(getStepEditorPanelVisibility(true, 'parameters'), true)
    expect(expanded.showInputParamsDivider).toBe(false)
  })
})
