import { useCallback, type Dispatch, type MutableRefObject } from 'react'

import type { BuilderAction } from '../builderReducer'

type AutoSubmitFn = () => Promise<boolean>

type SaveWorkflowOptions = {
  expectedVersionOverride?: number
  descriptionOverride?: string
}

type UseGuardedSaveWorkflowOptions = {
  handleSaveWorkflow: (options?: SaveWorkflowOptions) => Promise<boolean>
  isStepEditorOpen: boolean
  stepEditorMode: 'add' | 'edit' | null
  autoSubmitRef: MutableRefObject<AutoSubmitFn | null>
  dispatch: Dispatch<BuilderAction>
}

export function useGuardedSaveWorkflow({
  handleSaveWorkflow,
  isStepEditorOpen,
  stepEditorMode,
  autoSubmitRef,
  dispatch,
}: UseGuardedSaveWorkflowOptions) {
  return useCallback(
    async (options?: SaveWorkflowOptions): Promise<boolean> => {
      if (isStepEditorOpen) {
        if (stepEditorMode === 'edit' && autoSubmitRef.current) {
          const submitted = await autoSubmitRef.current()
          if (submitted) return handleSaveWorkflow(options)
          return false
        }
        dispatch({ type: 'SET_UNSAVED_STEP_EDITOR_DIALOG', payload: true })
        return false
      }
      return handleSaveWorkflow(options)
    },
    [isStepEditorOpen, stepEditorMode, handleSaveWorkflow, dispatch, autoSubmitRef]
  )
}
