import type { UseFormSetError } from 'react-hook-form'

import type { FormSubmissionInput } from '../../../forms/formTypes'
import type { FormFieldValidationError } from '../../../forms/formValidationErrors'
export function applyValidationErrors(
  setError: UseFormSetError<FormSubmissionInput>,
  errors: readonly FormFieldValidationError[]
): void {
  for (const err of errors) {
    setError(err.field, { type: err.code, message: err.message })
  }
}
