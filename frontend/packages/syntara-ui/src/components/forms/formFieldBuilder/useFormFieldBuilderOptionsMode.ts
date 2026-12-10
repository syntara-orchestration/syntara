import { use } from 'react'

import { FormFieldBuilderOptionsModeContext } from './formFieldBuilderOptionsModeContext'

export function useFormFieldBuilderOptionsMode() {
  return use(FormFieldBuilderOptionsModeContext)
}
