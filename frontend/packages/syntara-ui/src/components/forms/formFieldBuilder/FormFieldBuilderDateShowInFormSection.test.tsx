import type { FormDefinition } from '@syntara/contracts'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { DATE_FIELD_RFC3339_COMBINATION_MESSAGE } from '../../../forms/dateFieldValidationMessages'
import { parseFormDefinition } from '../../../forms/formDefinitionSchema'
import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'

import { createDefaultField } from './createDefaultField'
import type { FormDefinitionFieldServerError } from './formDefinitionFieldServerError'
import { FormFieldBuilderCommitContext } from './formFieldBuilderCommitContext'
import { FormFieldBuilderDateShowInFormSection } from './FormFieldBuilderDateShowInFormSection'
import { FormFieldBuilderDraftModeContext } from './formFieldBuilderDraftModeContext'
import { useApplyServerFormFieldErrors } from './useApplyServerFormFieldErrors'

type RenderSectionOptions = Readonly<{
  draftMode?: boolean
  isDisabled?: boolean
  serverFieldErrors?: ReadonlyArray<FormDefinitionFieldServerError>
}>

function renderSection(definition: FormDefinition, options: RenderSectionOptions = {}, onCommit = vi.fn()) {
  const serverFieldErrors = options.serverFieldErrors
  let getCurrentValues: () => FormDefinition = () => definition

  function Wrapper() {
    const methods = useForm<FormDefinition>({ defaultValues: definition })
    useApplyServerFormFieldErrors(methods, serverFieldErrors)
    getCurrentValues = () => methods.getValues()

    return (
      <FormFieldBuilderDraftModeContext.Provider value={options.draftMode ?? false}>
        <FormFieldBuilderCommitContext.Provider value={onCommit}>
          <FormProvider {...methods}>
            <FormFieldBuilderDateShowInFormSection index={0} idPrefix="field-0" isDisabled={options.isDisabled} />
          </FormProvider>
        </FormFieldBuilderCommitContext.Provider>
      </FormFieldBuilderDraftModeContext.Provider>
    )
  }

  const view = render(<Wrapper />)
  return { ...view, getValues: () => getCurrentValues() }
}

function dateFieldWithDateAndTimezoneNoTime(): FormDefinition {
  const field = createDefaultField(FormFieldTypeEnum.DATE)
  if (field.type !== FormFieldTypeEnum.DATE) {
    throw new Error('expected date field fixture')
  }
  return { fields: [{ ...field, include_timezone: true }] }
}

const MODE_CASES = [
  {
    label: 'Date',
    includes: { include_date: true, include_time: false, include_timezone: false },
  },
  {
    label: 'Time and timezone',
    includes: { include_date: false, include_time: true, include_timezone: true },
  },
  {
    label: 'Date, time, and timezone',
    includes: { include_date: true, include_time: true, include_timezone: true },
  },
] as const

function expectAccessibleCombinationError() {
  const toggle = screen.getByRole('button', { name: 'Show in form Select date components' })
  expect(toggle).toHaveAttribute('aria-describedby', 'field-0-show-in-form-error')
  expect(toggle).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByText(DATE_FIELD_RFC3339_COMBINATION_MESSAGE)).toBeVisible()
}

describe('FormFieldBuilderDateShowInFormSection', () => {
  it('renders the three supported show-in-form choices in a dropdown', async () => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due' }],
    })
    renderSection(definition)

    expect(screen.getByRole('button', { name: 'Show in form Date' })).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show in form Date' }))

    expect(screen.getByRole('option', { name: 'Date' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Time and timezone' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Date, time, and timezone' })).toBeVisible()
  })

  it.each(MODE_CASES)('stores the $label option in the existing include flags', async ({ label, includes }) => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due' }],
    })
    const onCommit = vi.fn()
    const { getValues } = renderSection(definition, {}, onCommit)

    await user.click(screen.getByRole('button', { name: 'Show in form Date' }))
    await user.click(screen.getByRole('option', { name: label }))

    expect(screen.getByRole('button', { name: 'Show in form ' + label })).toBeVisible()
    expect(getValues().fields[0]).toMatchObject(includes)
    expect(onCommit).toHaveBeenCalledTimes(1)
  })

  it('keeps only the selected components in the initial answer', async () => {
    const user = userEvent.setup()
    const definition: FormDefinition = {
      fields: [
        {
          type: FormFieldTypeEnum.DATE,
          value_name: 'appointment',
          label: 'Appointment',
          include_date: true,
          include_time: true,
          include_timezone: true,
          default: {
            date: '2026-03-15',
            time: '14:30',
            timezone: 'America/New_York',
          },
        },
      ],
    }
    const { getValues } = renderSection(definition)

    await user.click(screen.getByRole('button', { name: 'Show in form Date, time, and timezone' }))
    await user.click(screen.getByRole('option', { name: 'Time and timezone' }))

    expect(getValues().fields[0]).toMatchObject({
      include_date: false,
      include_time: true,
      include_timezone: true,
      default: { time: '14:30', timezone: 'America/New_York' },
    })
  })

  it('disables the dropdown when the field is disabled', () => {
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due' }],
    })
    renderSection(definition, { isDisabled: true })

    expect(screen.getByRole('button', { name: 'Show in form Date' })).toBeDisabled()
  })

  it('shows an accessible combination error for unsupported settings in strict mode', () => {
    renderSection(dateFieldWithDateAndTimezoneNoTime(), { draftMode: false })

    expectAccessibleCombinationError()
  })

  it('does not show inline validation for unsupported settings in draft mode', () => {
    renderSection(dateFieldWithDateAndTimezoneNoTime(), { draftMode: true })

    expect(screen.queryByText(DATE_FIELD_RFC3339_COMBINATION_MESSAGE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show in form Select date components' })).not.toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('shows a normalized server combination error in draft mode', async () => {
    renderSection(dateFieldWithDateAndTimezoneNoTime(), {
      draftMode: true,
      serverFieldErrors: [
        {
          fieldIndex: 0,
          subPath: 'include_date',
          message: 'Form "Survey": Due — ' + DATE_FIELD_RFC3339_COMBINATION_MESSAGE,
        },
      ],
    })

    await waitFor(() => {
      expectAccessibleCombinationError()
      expect(screen.queryByText(/Form "Survey"/)).not.toBeInTheDocument()
    })
  })

  it('has no accessibility violations in the default state', async () => {
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due' }],
    })
    const { container } = renderSection(definition)

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations when the dropdown is open', async () => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due' }],
    })
    const { container } = renderSection(definition)

    await user.click(screen.getByRole('button', { name: 'Show in form Date' }))

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations when the combination error is shown', async () => {
    const { container } = renderSection(dateFieldWithDateAndTimezoneNoTime(), { draftMode: false })

    expect(screen.getByText(DATE_FIELD_RFC3339_COMBINATION_MESSAGE)).toBeVisible()
    expect(await axe(container)).toHaveNoViolations()
  })
})
