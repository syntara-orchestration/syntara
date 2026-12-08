import type { FormDefinition } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { parseFormDefinition } from '../../forms/formDefinitionSchema'
import { formDefinitionToJsonSchemaString } from '../../forms/formDefinitionToJsonSchema'
import { FormFieldTypeEnum } from '../../forms/formFieldTypeEnum'

import { createEmptyFormDefinition } from './formFieldBuilder/createDefaultField'
import { FORM_FIELD_BUILDER_INITIAL_ANSWER_DYNAMIC_UNAVAILABLE_HINT } from './formFieldBuilder/formFieldBuilderInitialAnswerCopy'
import { SynFormFieldBuilder, type SynFormFieldBuilderProps } from './SynFormFieldBuilder'

function renderBuilder(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

function ControlledSynFormFieldBuilder({
  onChange,
  ...rest
}: Omit<SynFormFieldBuilderProps, 'value' | 'onChange'> & {
  onChange?: (definition: FormDefinition) => void
}) {
  const [definition, setDefinition] = useState(createEmptyFormDefinition())
  return (
    <SynFormFieldBuilder
      {...rest}
      value={definition}
      onChange={(next) => {
        setDefinition(next)
        onChange?.(next)
      }}
    />
  )
}

function dropdownFieldDefinition() {
  return parseFormDefinition({
    fields: [
      {
        type: FormFieldTypeEnum.DROPDOWN,
        value_name: 'choice',
        label: 'Choice',
        options: {
          source: 'static',
          values: [
            { display_label: 'Alpha', value: 'alpha' },
            { display_label: 'Beta', value: 'beta' },
          ],
        },
      },
    ],
  })
}

function multiSelectFieldDefinition() {
  return parseFormDefinition({
    fields: [
      {
        type: FormFieldTypeEnum.MULTI_SELECT,
        value_name: 'tags',
        label: 'Tags',
        options: {
          source: 'static',
          values: [
            { display_label: 'One', value: 'one' },
            { display_label: 'Two', value: 'two' },
          ],
        },
      },
    ],
  })
}

describe('SynFormFieldBuilder', () => {
  it('renders design tab and adds a field', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    renderBuilder(<ControlledSynFormFieldBuilder onChange={onChange} />)

    expect(screen.getByRole('tab', { name: 'Design' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Preview' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add field' }))

    const labelInputs = screen.getAllByRole('textbox', { name: 'Field label' })
    expect(labelInputs).toHaveLength(2)
    await user.clear(labelInputs[0])
    await user.type(labelInputs[0], 'First')
    await user.clear(labelInputs[1])
    await user.type(labelInputs[1], 'Second')
    await waitFor(() => expect(labelInputs[1]).toHaveValue('Second'))
    await waitFor(() => {
      const lastCall = onChange.mock.calls.at(-1)?.[0] as FormDefinition
      expect(lastCall.fields).toHaveLength(2)
      expect(lastCall.fields[1]?.label).toBe('Second')
    })
  })

  it('syncs value name from field label while the label still looks auto-generated', async () => {
    const user = userEvent.setup()

    renderBuilder(<ControlledSynFormFieldBuilder onChange={vi.fn()} />)

    const labelInput = screen.getByRole('textbox', { name: 'Field label' })
    const valueNameInput = screen.getByRole('textbox', { name: 'Value name' })

    expect(valueNameInput).toHaveValue('field_1')

    await user.clear(labelInput)
    await user.type(labelInput, 'Customer Name')

    expect(labelInput).toHaveValue('Customer Name')
    expect(valueNameInput).toHaveValue('customer_name')
  })

  it('does not overwrite a manually edited value name when the label changes', async () => {
    const user = userEvent.setup()

    renderBuilder(<ControlledSynFormFieldBuilder onChange={vi.fn()} />)

    const labelInput = screen.getByRole('textbox', { name: 'Field label' })
    const valueNameInput = screen.getByRole('textbox', { name: 'Value name' })

    await user.clear(valueNameInput)
    await user.type(valueNameInput, 'custom_key')

    await user.clear(labelInput)
    await user.type(labelInput, 'Different label')

    expect(valueNameInput).toHaveValue('custom_key')
  })

  it('keeps all nine field type choices in the builder menu', async () => {
    const user = userEvent.setup()

    renderBuilder(<SynFormFieldBuilder designOnly value={createEmptyFormDefinition()} onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Text' }))

    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      'Text',
      'Text area',
      'Masked text',
      'Email',
      'Number',
      'Checkbox',
      'Date',
      'Dropdown',
      'Multi-select',
    ])
  })

  it('keeps focus when parent controls value from onChange (form prompt node form)', async () => {
    const user = userEvent.setup()

    function ControlledBuilder() {
      const [definition, setDefinition] = useState(createEmptyFormDefinition())
      return <SynFormFieldBuilder designOnly value={definition} onChange={setDefinition} />
    }

    renderBuilder(<ControlledBuilder />)

    await user.click(screen.getByRole('button', { name: 'Add field' }))
    const labelInputs = screen.getAllByRole('textbox', { name: 'Field label' })
    const labelInput = labelInputs.at(-1)!
    await waitFor(() => expect(labelInput).toBeInTheDocument())
    await user.click(labelInput)
    await user.clear(labelInput)
    await user.type(labelInput, 'Hello')

    expect(labelInput).toHaveValue('Hello')
    expect(labelInput).toHaveFocus()
  })

  it('shows preview when definition is valid', async () => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.TEXT, value_name: 'title', label: 'Title', required: true }],
    })

    renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)

    await user.click(screen.getByRole('tab', { name: 'Preview' }))
    const previewPanel = screen.getAllByRole('tabpanel').find((panel) => !panel.hasAttribute('hidden'))
    if (!previewPanel) {
      throw new Error('Expected visible preview tab panel')
    }
    expect(within(previewPanel).getByRole('textbox', { name: 'Title' })).toBeInTheDocument()
  })

  it('removes a field after confirmation', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const initial = createEmptyFormDefinition()

    renderBuilder(<SynFormFieldBuilder value={initial} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'Add field' }))
    const labelInputs = screen.getAllByRole('textbox', { name: 'Field label' })
    await user.type(labelInputs[1], 'Extra')

    await user.click(screen.getByRole('button', { name: 'Remove field 2' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: /Remove field\?/ })).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Remove field' }))
    await waitFor(() => {
      expect(screen.getAllByRole('textbox', { name: 'Field label' })).toHaveLength(1)
    })
  })

  it('has no accessibility violations on design tab', async () => {
    const { container } = renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it('does not show remove field control when only one field exists', () => {
    renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Remove field 1' })).not.toBeInTheDocument()
  })

  it('does not show remove option control when dropdown has a single static option', () => {
    const definition = parseFormDefinition({
      fields: [
        {
          type: FormFieldTypeEnum.DROPDOWN,
          value_name: 'choice',
          label: 'Choice',
          options: {
            source: 'static',
            values: [{ display_label: 'Only', value: 'only' }],
          },
        },
      ],
    })

    renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Remove option 1' })).not.toBeInTheDocument()
  })

  it('renders duplicate option value errors inline on the affected row', async () => {
    const duplicateMessage = 'Duplicate option values are not allowed: beta'
    renderBuilder(
      <SynFormFieldBuilder
        value={dropdownFieldDefinition()}
        onChange={vi.fn()}
        serverFieldErrors={[{ fieldIndex: 0, subPath: 'options.values.1.value', message: duplicateMessage }]}
      />
    )

    const optionValueInputs = await screen.findAllByRole('textbox', { name: 'Option value' })
    expect(optionValueInputs).toHaveLength(2)
    expect(optionValueInputs[1]).toHaveAccessibleDescription(new RegExp(duplicateMessage))
  })

  it('loads pasted JSON Schema into the builder', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const definition = parseFormDefinition({
      fields: [
        { type: FormFieldTypeEnum.TEXT, value_name: 'name', label: 'Name', required: true },
        { type: FormFieldTypeEnum.NUMBER, value_name: 'count', label: 'Count' },
      ],
    })
    const schemaJson = formDefinitionToJsonSchemaString(definition)

    renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={onChange} />)
    await user.click(screen.getByRole('tab', { name: 'JSON Schema' }))

    await user.clear(screen.getByRole('textbox', { name: 'Import JSON Schema' }))
    await user.paste(schemaJson)
    await user.click(screen.getByRole('button', { name: 'Load into builder' }))
    const replaceDialog = screen.getByRole('dialog')
    await user.click(within(replaceDialog).getByRole('button', { name: 'Replace fields' }))

    await waitFor(() => {
      expect(onChange).toHaveBeenCalled()
    })
    const last = onChange.mock.calls.at(-1)?.[0] as FormDefinition
    expect(last.fields).toHaveLength(2)
    expect(last.fields.map((field) => field.value_name)).toEqual(['name', 'count'])
  })

  it('shows exported JSON Schema when the definition is valid', async () => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.TEXT, value_name: 'title', label: 'Title', required: true }],
    })

    renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'JSON Schema' }))

    expect(screen.getByLabelText('Generated JSON Schema')).toHaveTextContent('"title"')
    expect(screen.getByLabelText('Generated JSON Schema')).toHaveTextContent('"required"')
  })

  it('changes field type from the design tab', async () => {
    const user = userEvent.setup()
    renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Text' }))
    await user.click(screen.getByRole('option', { name: 'Number' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Number' })).toBeInTheDocument()
    })
  })

  it('toggles required on a field', async () => {
    const user = userEvent.setup()
    renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)

    const required = screen.getByRole('checkbox', { name: 'Required' })
    expect(required).not.toBeChecked()
    await user.click(required)
    expect(required).toBeChecked()
  })

  it('adds a second static option and shows remove control', async () => {
    const user = userEvent.setup()
    const definition = parseFormDefinition({
      fields: [
        {
          type: FormFieldTypeEnum.DROPDOWN,
          value_name: 'choice',
          label: 'Choice',
          options: {
            source: 'static',
            values: [{ display_label: 'Only', value: 'only' }],
          },
        },
      ],
    })

    renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Add option' }))

    expect(screen.getByRole('button', { name: 'Remove option 1 for Choice' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove option 2 for Choice' })).toBeInTheDocument()
  })

  describe('field defaults and options', () => {
    it('renders date default picker for date fields', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due', default: null }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
      const dateInput = screen.getByRole('textbox', { name: 'Initial answer date' })
      await user.clear(dateInput)
      await user.type(dateInput, '03/15/2026')
      expect(dateInput).toHaveValue('03/15/2026')
    })

    it('shows initial answer time when time is enabled in show in form', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.DATE, value_name: 'due', label: 'Due', default: null }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)

      expect(screen.queryByLabelText('Initial answer time')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Show in form Date' }))
      await user.click(screen.getByRole('option', { name: 'Date, time, and timezone' }))
      expect(screen.getByLabelText('Initial answer time')).toBeInTheDocument()
    })

    it('selects time and timezone without date', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [
          {
            type: FormFieldTypeEnum.DATE,
            value_name: 'due',
            label: 'Due',
            include_date: true,
            include_time: true,
            include_timezone: true,
            default: null,
          },
        ],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)

      await user.click(screen.getByRole('button', { name: 'Show in form Date, time, and timezone' }))
      await user.click(screen.getByRole('option', { name: 'Time and timezone' }))

      expect(screen.queryByLabelText('Initial answer date')).not.toBeInTheDocument()
      expect(screen.getByLabelText('Initial answer time')).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Initial answer time zone' })).toBeInTheDocument()
    })

    it('renders checkbox default toggle', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.CHECKBOX, value_name: 'agree', label: 'Agree', default: false }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
      expect(screen.getByRole('textbox', { name: 'Checkbox label' })).toBeInTheDocument()
      const defaultChecked = screen.getByRole('checkbox', { name: /Initially checked/ })
      expect(defaultChecked).not.toBeChecked()
      await user.click(defaultChecked)
      expect(defaultChecked).toBeChecked()
    })

    it('shows checkbox preview with a single accessible name', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.CHECKBOX, value_name: 'agree', label: 'Agree', required: true }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
      await user.click(screen.getByRole('tab', { name: 'Preview' }))
      const previewPanel = screen.getAllByRole('tabpanel').find((panel) => !panel.hasAttribute('hidden'))
      if (!previewPanel) {
        throw new Error('Expected visible preview tab panel')
      }
      const agree = within(previewPanel).getByRole('checkbox', { name: 'Agree' })
      expect(agree).toBeRequired()
    })

    it('accepts number default input', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.NUMBER, value_name: 'qty', label: 'Qty', default: null }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)
      const defaultInput = screen.getByRole('spinbutton', { name: 'Initial answer' })
      await user.type(defaultInput, '12.5')
      expect(defaultInput).toHaveValue(12.5)
    })

    it('increments number initial answer from empty', async () => {
      const user = userEvent.setup()
      const definition = parseFormDefinition({
        fields: [{ type: FormFieldTypeEnum.NUMBER, value_name: 'qty', label: 'Qty', default: null }],
      })
      renderBuilder(<SynFormFieldBuilder value={definition} onChange={vi.fn()} />)

      const defaultInput = screen.getByRole('spinbutton', { name: 'Initial answer' })
      expect(defaultInput).toHaveValue(null)

      await user.click(screen.getByRole('button', { name: 'Plus' }))
      expect(defaultInput).toHaveValue(1)
    })

    it('accepts text default value', async () => {
      const user = userEvent.setup()
      renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)
      const defaultInput = screen.getByRole('textbox', { name: 'Initial answer' })
      await user.type(defaultInput, 'preset')
      expect(defaultInput).toHaveValue('preset')
    })

    it('selects a dropdown default from static options', async () => {
      const user = userEvent.setup()
      renderBuilder(<SynFormFieldBuilder value={dropdownFieldDefinition()} onChange={vi.fn()} />)

      const initialAnswer = screen.getByRole('textbox', { name: 'Initial answer' })
      await user.click(initialAnswer)
      await user.click(screen.getByRole('option', { name: 'Beta' }))
      expect(initialAnswer).toHaveValue('Beta')
    })

    it('toggles multi-select initial answers with typeahead checkboxes', async () => {
      const user = userEvent.setup()
      renderBuilder(<SynFormFieldBuilder value={multiSelectFieldDefinition()} onChange={vi.fn()} />)

      const initialAnswer = screen.getByRole('textbox', { name: 'Initial answer' })
      await user.click(initialAnswer)
      await user.click(screen.getByRole('checkbox', { name: 'One' }))
      await user.click(screen.getByRole('checkbox', { name: 'Two' }))
      expect(screen.getByRole('button', { name: 'Close One' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Close Two' })).toBeInTheDocument()

      await user.click(screen.getByRole('checkbox', { name: 'One' }))
      expect(screen.queryByRole('button', { name: 'Close One' })).not.toBeInTheDocument()
    })

    it('requires dynamic expression, label key, and value key before saving', async () => {
      const user = userEvent.setup()
      const onChange = vi.fn<(definition: FormDefinition) => void>()
      renderBuilder(<SynFormFieldBuilder value={dropdownFieldDefinition()} onChange={onChange} />)

      await user.click(screen.getByRole('button', { name: 'Dynamic' }))
      expect(screen.getByText(FORM_FIELD_BUILDER_INITIAL_ANSWER_DYNAMIC_UNAVAILABLE_HINT)).toBeInTheDocument()
      await user.type(screen.getByRole('textbox', { name: 'Dynamic options expression' }), 'steps.envs')
      expect(screen.getByRole('textbox', { name: 'Dynamic options expression' })).toHaveValue('steps.envs')
      expect(onChange).not.toHaveBeenCalled()

      await user.type(screen.getByRole('textbox', { name: 'Label key' }), 'name')
      await user.type(screen.getByRole('textbox', { name: 'Value key' }), 'id')
      await waitFor(() => expect(onChange).toHaveBeenCalled())
      expect(onChange.mock.calls.at(-1)?.[0].fields[0]).toMatchObject({
        options: {
          source: 'dynamic',
          expression: 'steps.envs',
          label_key: 'name',
          value_key: 'id',
        },
      })
    })

    it('edits static option labels and removes an option', async () => {
      const user = userEvent.setup()
      renderBuilder(<SynFormFieldBuilder value={dropdownFieldDefinition()} onChange={vi.fn()} />)

      const displayLabel = screen.getAllByRole('textbox', { name: 'Option label' })[0]
      await user.clear(displayLabel)
      await user.type(displayLabel, 'First choice')

      await user.click(screen.getByRole('button', { name: 'Remove option 2 for Choice' }))
      expect(screen.getAllByRole('textbox', { name: 'Option label' })).toHaveLength(1)
    })

    it('exposes label help for field settings', () => {
      renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)
      expect(screen.getByRole('button', { name: 'More info for Field label' })).toBeInTheDocument()
    })
  })

  it('propagates draft field edits to the parent in draft mode', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.TEXT, value_name: 'valid_name', label: 'Title' }],
    })

    renderBuilder(<SynFormFieldBuilder draftMode value={definition} onChange={onChange} />)
    onChange.mockClear()

    const valueNameInput = screen.getByRole('textbox', { name: 'Value name' })
    await user.clear(valueNameInput)
    await user.type(valueNameInput, '1bad')

    expect(
      screen.queryByText('Fix validation errors before changes are saved to the parent form.')
    ).not.toBeInTheDocument()
    expect(onChange).toHaveBeenCalled()
  })

  it('shows validation alert when value name is invalid and does not persist to parent', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const definition = parseFormDefinition({
      fields: [{ type: FormFieldTypeEnum.TEXT, value_name: 'valid_name', label: 'Title' }],
    })

    renderBuilder(<SynFormFieldBuilder value={definition} onChange={onChange} />)
    onChange.mockClear()

    const valueNameInput = screen.getByRole('textbox', { name: 'Value name' })
    await user.clear(valueNameInput)
    await user.type(valueNameInput, '1bad')

    expect(screen.getByText('Fix validation errors before changes are saved to the parent form.')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows an error when JSON Schema import is invalid', async () => {
    const user = userEvent.setup()
    renderBuilder(<SynFormFieldBuilder value={createEmptyFormDefinition()} onChange={vi.fn()} />)
    await user.click(screen.getByRole('tab', { name: 'JSON Schema' }))

    await user.click(screen.getByRole('textbox', { name: 'Import JSON Schema' }))
    await user.paste('{')
    await user.click(screen.getByRole('button', { name: 'Load into builder' }))

    expect(screen.getByText('Invalid JSON')).toBeInTheDocument()
  })
})
