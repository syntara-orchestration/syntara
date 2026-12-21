import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it } from 'vitest'

import { StepEditorInlineTitleField } from './StepEditorInlineTitleField'

type FormValues = { name: string }

function TestHarness({
  defaultName = 'Run script',
  withNextFocusTarget = false,
}: Readonly<{ defaultName?: string; withNextFocusTarget?: boolean }>) {
  const methods = useForm<FormValues>({ defaultValues: { name: defaultName } })
  return (
    <FormProvider {...methods}>
      <StepEditorInlineTitleField control={methods.control} fieldId="step-name" ariaLabel="Name" />
      {withNextFocusTarget ? <button type="button">Step actions</button> : null}
    </FormProvider>
  )
}

describe('StepEditorInlineTitleField', () => {
  it('activates inline edit on click and confirms with Enter', async () => {
    const user = userEvent.setup()
    render(<TestHarness />)

    await user.click(screen.getByRole('button', { name: 'Edit Run script name' }))
    const input = screen.getByRole('textbox', { name: 'Name' })

    await user.clear(input)
    await user.type(input, 'Renamed step{Enter}')

    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Renamed step', level: 2 })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit Renamed step name' })).toHaveFocus()
  })

  it('renders titled step name when value is non-empty', () => {
    render(<TestHarness defaultName="  Run script  " />)

    expect(screen.getByRole('button', { name: 'Edit Run script name' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
  })

  it('shows placeholder text when name is empty', () => {
    render(<TestHarness defaultName="" />)

    expect(screen.getByRole('button', { name: 'Edit step name' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Enter activity name', level: 2 })).toBeVisible()
  })

  it('confirms inline edits on Tab and moves focus to the next control', async () => {
    const user = userEvent.setup()
    render(<TestHarness withNextFocusTarget />)

    await user.click(screen.getByRole('button', { name: 'Edit Run script name' }))
    const input = screen.getByRole('textbox', { name: 'Name' })
    await user.clear(input)
    await user.type(input, 'Blurred name')
    await user.tab()

    expect(screen.getByRole('heading', { name: 'Blurred name', level: 2 })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Step actions' })).toHaveFocus()
  })

  it('discards inline edits on Escape', async () => {
    const user = userEvent.setup()
    render(<TestHarness />)

    await user.click(screen.getByRole('button', { name: 'Edit Run script name' }))
    const input = screen.getByRole('textbox', { name: 'Name' })
    await user.clear(input)
    await user.type(input, 'Temporary{Escape}')

    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Edit Run script name' })).toHaveFocus()
  })
})
