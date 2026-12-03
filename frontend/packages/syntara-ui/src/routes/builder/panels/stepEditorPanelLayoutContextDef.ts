import { createContext, use } from 'react'

import type { StepEditorSectionLayout } from './stepEditorSectionLayout'

export type StepEditorPanelLayoutContextValue = {
  isStepEditorPanelLayoutEnabled: boolean
  sectionLayout: StepEditorSectionLayout
  onSectionLayoutChange: (layout: StepEditorSectionLayout) => void
}

export const StepEditorPanelLayoutContext = createContext<StepEditorPanelLayoutContextValue | null>(null)

export function useStepEditorPanelLayoutContext(): StepEditorPanelLayoutContextValue | null {
  return use(StepEditorPanelLayoutContext)
}
