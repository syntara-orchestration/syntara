import { render, screen } from '@testing-library/react'
import { FormProvider, useForm } from 'react-hook-form'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ActivityNameField } from './ActivityNameField'
import { StepEditorHeaderLayoutProvider } from './StepEditorHeaderLayoutProvider'

const mockUseIsVersionView = vi.fn(() => false)

vi.mock('../../VersionViewContext', () => ({
  useIsVersionView: () => mockUseIsVersionView(),
}))

type FormValues = { name: string }

function TestHarness({ layout }: Readonly<{ layout: 'legacy' | 'qol' }>) {
  const methods = useForm<FormValues>({ defaultValues: { name: 'Run script' } })
  return (
    <StepEditorHeaderLayoutProvider layout={layout}>
      <FormProvider {...methods}>
        <ActivityNameField fieldId="activity-name" control={methods.control} ariaLabel="Name" />
      </FormProvider>
    </StepEditorHeaderLayoutProvider>
  )
}

describe('ActivityNameField', () => {
  beforeEach(() => {
    mockUseIsVersionView.mockReturnValue(false)
  })

  it('uses inline title field in QoL header layout', () => {
    render(<TestHarness layout="qol" />)

    expect(screen.getByRole('button', { name: 'Edit Run script name' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
  })

  it('uses SynTextField in QoL layout when form group label is shown', () => {
    function QolLabeledHarness() {
      const methods = useForm<FormValues>({ defaultValues: { name: 'Run script' } })
      return (
        <StepEditorHeaderLayoutProvider layout="qol">
          <FormProvider {...methods}>
            <ActivityNameField fieldId="activity-name" control={methods.control} hideFormGroupLabel={false} />
          </FormProvider>
        </StepEditorHeaderLayoutProvider>
      )
    }

    render(<QolLabeledHarness />)

    expect(screen.getByRole('textbox', { name: 'Enter activity name' })).toBeInTheDocument()
  })

  it('uses SynTextField in legacy header layout', () => {
    render(<TestHarness layout="legacy" />)

    expect(screen.getByRole('textbox', { name: 'Name' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Edit Run script name' })).not.toBeInTheDocument()
  })

  it('uses SynTextField in version view even when QoL layout is active', () => {
    mockUseIsVersionView.mockReturnValue(true)

    render(<TestHarness layout="qol" />)

    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Edit Run script name' })).not.toBeInTheDocument()
  })
})
