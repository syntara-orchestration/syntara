import { createContext, useContext, type ReactNode } from 'react'

export type StepEditorHeaderLayout = 'legacy' | 'qol'

const StepEditorHeaderLayoutContext = createContext<StepEditorHeaderLayout>('legacy')

export function StepEditorHeaderLayoutProvider({
  layout,
  children,
}: Readonly<{ layout: StepEditorHeaderLayout; children: ReactNode }>) {
  return <StepEditorHeaderLayoutContext.Provider value={layout}>{children}</StepEditorHeaderLayoutContext.Provider>
}

export function useStepEditorHeaderLayout(): StepEditorHeaderLayout {
  return useContext(StepEditorHeaderLayoutContext)
}
