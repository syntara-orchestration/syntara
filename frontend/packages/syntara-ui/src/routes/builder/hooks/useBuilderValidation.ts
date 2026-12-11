import type { Dispatch } from 'react'

import type { BuilderAction } from '../builderReducer'
import { useWorkflowVerification } from '../useWorkflowVerification'

type UseBuilderValidationParams = {
  dispatch: Dispatch<BuilderAction>
  projectId?: string | null
}

export function useBuilderValidation({ dispatch, projectId }: UseBuilderValidationParams) {
  const { handleVerifySilent } = useWorkflowVerification({ dispatch, projectId })

  return { handleVerifySilent }
}
