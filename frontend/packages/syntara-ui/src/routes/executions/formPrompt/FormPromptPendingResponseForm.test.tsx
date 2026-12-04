import type { FormsAPI } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'

import { FormPromptPendingResponseForm } from './FormPromptPendingResponseForm'

type FormDefinition = FormsAPI.components['schemas']['FormDefinition']

vi.mock('../../../components/forms/SynDynamicForm', () => ({
  SynDynamicForm: ({
    definition,
    isReadOnly = false,
    hideSubmitButton = false,
    submitLabel = 'Send',
  }: {
    definition?: { fields?: Array<{ value_name: string; label: string }> }
    isReadOnly?: boolean
    hideSubmitButton?: boolean
    submitLabel?: string
  }) => (
    <form aria-label="Form prompt fields">
      {definition?.fields?.map((field) => (
        <label key={field.value_name} htmlFor={field.value_name}>
          {field.label}
          <input id={field.value_name} name={field.value_name} disabled={isReadOnly} />
        </label>
      ))}
      {!hideSubmitButton && !isReadOnly && <button type="submit">{submitLabel}</button>}
    </form>
  ),
}))

const definition: FormDefinition = {
  fields: [
    {
      value_name: 'summary',
      type: FormFieldTypeEnum.TEXT,
      label: 'Summary',
      required: true,
    },
  ],
}

const baseProps = {
  responseFormId: 'form-prompt-response-fp-1',
  definition,
  submitLabel: 'Send',
  isDisabled: false,
  isReadOnly: false,
  onSubmit: vi.fn(),
}

describe('FormPromptPendingResponseForm', () => {
  it('renders the dynamic form fields', () => {
    render(<FormPromptPendingResponseForm {...baseProps} />)

    expect(screen.getByRole('form', { name: 'Form prompt fields' })).toBeInTheDocument()
    expect(screen.getByText('Summary')).toBeInTheDocument()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<FormPromptPendingResponseForm {...baseProps} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('does not expose interactive controls when read-only', async () => {
    const { container } = render(<FormPromptPendingResponseForm {...baseProps} isReadOnly />)

    expect(screen.getByLabelText('Summary')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
