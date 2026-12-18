import { createContext } from 'react'

export type StepEditorHeaderLayout = 'legacy' | 'qol'

export const StepEditorHeaderLayoutContext = createContext<StepEditorHeaderLayout>('legacy')
