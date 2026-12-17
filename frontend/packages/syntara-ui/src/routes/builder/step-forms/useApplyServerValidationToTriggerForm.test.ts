import { renderHook } from '@testing-library/react'
import type { UseFormReturn } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type { TriggerFormData } from './triggerFormSchema'
import { useApplyServerValidationToTriggerForm } from './useApplyServerValidationToTriggerForm'

function makeFormMock() {
  const clearErrors = vi.fn()
  const setError = vi.fn()
  return {
    clearErrors,
    setError,
  } as unknown as UseFormReturn<TriggerFormData>
}

describe('useApplyServerValidationToTriggerForm', () => {
  it('maps server validation errors onto trigger form fields', () => {
    const form = makeFormMock()

    const { rerender } = renderHook(({ errors }) => useApplyServerValidationToTriggerForm(form, errors), {
      initialProps: {
        errors: [{ fieldPath: 'parameters.message', message: 'Message is required' }],
      },
    })

    expect(form.setError).toHaveBeenCalledWith('message', { message: 'Message is required' })

    rerender({ errors: [] })
    expect(form.clearErrors).toHaveBeenCalledWith('message')
  })
})
