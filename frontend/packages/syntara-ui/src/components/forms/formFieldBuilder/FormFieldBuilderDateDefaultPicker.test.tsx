import { render, screen } from '@testing-library/react'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type { DateValueShape } from '../../../forms/dateFieldUtils'
import type { FormDefinitionSchemaInput } from '../../../forms/formDefinitionSchema'

import { FormFieldBuilderCommitContext } from './formFieldBuilderCommitContext'
import { FormFieldBuilderDateDefaultPicker } from './FormFieldBuilderDateDefaultPicker'

function renderDateDefaultPicker(defaultValue: DateValueShape = { date: '2026-03-15' }) {
  function Wrapper() {
    const methods = useForm<FormDefinitionSchemaInput>({
      defaultValues: {
        fields: [
          {
            type: 'date',
            value_name: 'appointment',
            label: 'Appointment',
            include_date: true,
            include_time: true,
            include_timezone: true,
            default: defaultValue,
          },
        ],
      },
    })

    return (
      <FormFieldBuilderCommitContext.Provider value={vi.fn()}>
        <FormProvider {...methods}>
          <FormFieldBuilderDateDefaultPicker index={0} idPrefix="appointment" />
        </FormProvider>
      </FormFieldBuilderCommitContext.Provider>
    )
  }

  return render(<Wrapper />)
}

describe('FormFieldBuilderDateDefaultPicker', () => {
  it('highlights only the missing initial-answer components', () => {
    renderDateDefaultPicker()

    expect(screen.getByRole('textbox', { name: 'Initial answer date' })).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Initial answer time' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Initial answer time zone' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Initial answer is missing time, timezone')).toBeVisible()
  })

  it('also highlights a malformed date when other initial-answer components are blank', () => {
    renderDateDefaultPicker({ date: '2026-02-31' })

    expect(screen.getByRole('textbox', { name: 'Initial answer date' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Initial answer time' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Initial answer time zone' })).toHaveAttribute('aria-invalid', 'true')
  })
})
