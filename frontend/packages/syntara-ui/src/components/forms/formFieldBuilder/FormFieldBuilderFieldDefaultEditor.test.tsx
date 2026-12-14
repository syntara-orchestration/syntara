import { FormFieldDisplayEnum } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type { FormDefinitionSchemaInput } from '../../../forms/formDefinitionSchema'
import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'

import { createDefaultField } from './createDefaultField'
import { FormFieldBuilderCommitContext } from './formFieldBuilderCommitContext'
import { FormFieldBuilderFieldDefaultEditor } from './FormFieldBuilderFieldDefaultEditor'

describe('FormFieldBuilderFieldDefaultEditor', () => {
  it('uses a textarea for the initial answer of a multi-line text field', async () => {
    const user = userEvent.setup()
    const commit = vi.fn()
    const field = { ...createDefaultField(FormFieldTypeEnum.TEXT), display: FormFieldDisplayEnum.MULTI_LINE }

    function Harness() {
      const form = useForm<FormDefinitionSchemaInput>({ defaultValues: { fields: [field] } })
      return (
        <FormFieldBuilderCommitContext.Provider value={commit}>
          <FormProvider {...form}>
            <FormFieldBuilderFieldDefaultEditor index={0} field={field} idPrefix="field-0" />
          </FormProvider>
        </FormFieldBuilderCommitContext.Provider>
      )
    }

    render(<Harness />)

    const textarea = screen.getByRole('textbox', { name: /Initial answer/ })
    expect(textarea.tagName).toBe('TEXTAREA')

    await user.type(textarea, 'line one{Enter}line two')
    expect(textarea).toHaveValue('line one\nline two')
    expect(commit).toHaveBeenCalled()
  })
})
