import { use } from 'react'

import { StepEditorHeaderLayoutContext, type StepEditorHeaderLayout } from './stepEditorHeaderLayoutContextDef'

export function useStepEditorHeaderLayout(): StepEditorHeaderLayout {
  return use(StepEditorHeaderLayoutContext)
}
