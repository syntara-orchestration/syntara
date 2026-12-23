import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { StepEditorInlineTitleField } from './step-forms/shared/StepEditorInlineTitleField'
import { StepEditorQolHeader } from './StepEditorQolHeader'

type FormValues = { name: string }

function EditableTitleSlot() {
  const methods = useForm<FormValues>({ defaultValues: { name: 'Run script' } })
  return (
    <FormProvider {...methods}>
      <StepEditorInlineTitleField control={methods.control} fieldId="qol-step-name" ariaLabel="Name" />
    </FormProvider>
  )
}

describe('StepEditorQolHeader', () => {
  it('shows workflow label and read-only step title', () => {
    render(<StepEditorQolHeader workflowName="Deploy to Production" stepTitleText="Run script" readOnly />)

    expect(screen.getByRole('group', { name: 'Step editor header' })).toBeInTheDocument()
    expect(screen.getByText('Deploy to Production')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
  })

  it('wraps long workflow names with a tooltip', () => {
    const longName = 'Production deployment workflow name exceeds limit'
    render(<StepEditorQolHeader workflowName={longName} stepTitleText="Run script" readOnly />)

    expect(screen.getByText(longName)).toBeVisible()
  })

  it('shows read-only title instead of slot when readOnly', () => {
    render(
      <StepEditorQolHeader
        workflowName="My workflow"
        stepTitleText="Read only step"
        readOnly
        stepTitleSlot={<button type="button">Should not render</button>}
      />
    )

    expect(screen.getByRole('heading', { name: 'Read only step', level: 2 })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Should not render' })).not.toBeInTheDocument()
  })

  it('renders editable title slot when not read-only', () => {
    render(
      <StepEditorQolHeader
        workflowName="My workflow"
        stepTitleText="Unused"
        stepTitleSlot={<button type="button">Edit me</button>}
      />
    )

    expect(screen.getByRole('button', { name: 'Edit me' })).toBeInTheDocument()
  })

  it('renders read-only title when headingId is provided', () => {
    render(
      <StepEditorQolHeader workflowName="My workflow" stepTitleText="Named step" readOnly headingId="step-title-id" />
    )

    expect(screen.getByRole('heading', { name: 'Named step', level: 2 })).toBeVisible()
  })

  it('has no axe violations with inline title editing active', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <StepEditorQolHeader
        workflowName="My workflow"
        stepTitleText="Run script"
        stepTitleSlot={<EditableTitleSlot />}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Edit Run script name' }))
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeVisible()

    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
