import { describe, expect, it } from 'vitest'

import { isBuilderQolCanvasCompanionPanelsOpen } from './builderQolCanvasCompanionPanels'

describe('isBuilderQolCanvasCompanionPanelsOpen', () => {
  const base = {
    isStepEditorOpen: false,
    isAddStepPanelOpen: false,
    canEdit: true,
    historyCardOpen: false,
    isNew: false,
    detailsOpen: false,
    versionHistoryOpen: false,
  }

  it('is true when add step is open for editors', () => {
    expect(isBuilderQolCanvasCompanionPanelsOpen({ ...base, isAddStepPanelOpen: true })).toBe(true)
  })

  it('is false when step editor covers the canvas', () => {
    expect(isBuilderQolCanvasCompanionPanelsOpen({ ...base, isStepEditorOpen: true, isAddStepPanelOpen: true })).toBe(
      false
    )
  })
})
