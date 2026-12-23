import type { ReactNode } from 'react'

import { StepEditorHeaderLayoutContext, type StepEditorHeaderLayout } from './stepEditorHeaderLayoutContextDef'

export function StepEditorHeaderLayoutProvider({
  layout,
  children,
}: Readonly<{ layout: StepEditorHeaderLayout; children: ReactNode }>) {
  return <StepEditorHeaderLayoutContext.Provider value={layout}>{children}</StepEditorHeaderLayoutContext.Provider>
}
