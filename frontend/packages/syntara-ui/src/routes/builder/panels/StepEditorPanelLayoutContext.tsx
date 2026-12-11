import type { ReactNode } from 'react'

import { StepEditorPanelLayoutContext, type StepEditorPanelLayoutContextValue } from './stepEditorPanelLayoutContextDef'

type StepEditorPanelLayoutProviderProps = {
  children: ReactNode
  value: StepEditorPanelLayoutContextValue
}

export function StepEditorPanelLayoutProvider({ children, value }: Readonly<StepEditorPanelLayoutProviderProps>) {
  return <StepEditorPanelLayoutContext.Provider value={value}>{children}</StepEditorPanelLayoutContext.Provider>
}
