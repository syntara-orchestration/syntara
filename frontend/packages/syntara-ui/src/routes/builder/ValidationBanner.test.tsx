import { ActivityTypeEnum } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { useWorkflowStore } from '../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../stores/workflowStoreTypes'

import type { ValidationError } from './builderReducer'
import { AUTHORIZED_SERVICE_ACCOUNT_REQUIRED_MESSAGE } from './step-forms/triggerFormSchema'
import {
  humanizeValidationMessage,
  mergeHumanizedMessages,
  parseValidationMessage,
} from './utils/validation/parseValidationMessage'
import { ValidationBanner } from './ValidationBanner'

async function expandAlert() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: /danger alert details/i }))
  return user
}

describe('parseValidationMessage', () => {
  it('extracts dotted path as key and single error from "key: message" format', () => {
    const result = parseValidationMessage("edges.0.to: '123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$'")

    expect(result.key).toBe('edges.0.to')
    expect(result.displayKey).toBe('edges.0.to')
    expect(result.messages).toEqual(["'123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$'"])
  })

  it('returns dotted path as both key and displayKey with remaining text as single message', () => {
    const result = parseValidationMessage(
      "nodes.0: {'id': '123_bad_id', 'type': 'script', 'name': 'Bad ID', 'parameters': {}}, errors:['123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$', 'approval' was expected]"
    )

    expect(result.key).toBe('nodes.0')
    expect(result.displayKey).toBe('nodes.0')
    expect(result.messages).toEqual([
      "{'id': '123_bad_id', 'type': 'script', 'name': 'Bad ID', 'parameters': {}}, errors:['123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$', 'approval' was expected]",
    ])
  })

  it('falls back to dotted path for both key and displayKey when no name is present', () => {
    const result = parseValidationMessage("nodes.0: {'id': 'abc'}, errors:['some error']")

    expect(result.key).toBe('nodes.0')
    expect(result.displayKey).toBe('nodes.0')
    expect(result.messages).toEqual(["{'id': 'abc'}, errors:['some error']"])
  })

  it('falls back to "Workflow" for both key and displayKey for plain messages', () => {
    const result = parseValidationMessage('Workflow must have at least one trigger')

    expect(result.key).toBe('Workflow')
    expect(result.displayKey).toBe('Workflow')
    expect(result.messages).toEqual(['Workflow must have at least one trigger'])
  })

  it('returns full remaining text as single message without splitting', () => {
    const result = parseValidationMessage(
      "nodes.0: {'id': 'abc', 'name': 'My Node'}, errors:['bad id', Missing required field]"
    )

    expect(result.key).toBe('nodes.0')
    expect(result.displayKey).toBe('nodes.0')
    expect(result.messages).toEqual(["{'id': 'abc', 'name': 'My Node'}, errors:['bad id', Missing required field]"])
  })
})

describe('humanizeValidationMessage', () => {
  it('translates regex match errors into plain language', () => {
    const result = humanizeValidationMessage("'123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$'")

    expect(result).toBe(
      '"123_bad_id" is not a valid ID. Use letters, numbers, and underscores only (e.g., "my_node_1")'
    )
  })

  it('translates required property errors into plain language', () => {
    const result = humanizeValidationMessage("'language' is a required property")

    expect(result).toBe('Missing required field "language"')
  })

  it('translates non-empty errors into plain language', () => {
    const result = humanizeValidationMessage("'' should be non-empty")

    expect(result).toBe('This field must not be empty')
  })

  it('includes field name from fieldPath for non-empty errors', () => {
    const result = humanizeValidationMessage("'' should be non-empty", 'parameters.code')

    expect(result).toBe('"code" must not be empty')
  })

  it('uses last segment of dotted fieldPath for non-empty errors', () => {
    const result = humanizeValidationMessage("'' should be non-empty", 'parameters.language')

    expect(result).toBe('"language" must not be empty')
  })

  it('falls back to generic message when fieldPath is null', () => {
    const result = humanizeValidationMessage("'' should be non-empty", null)

    expect(result).toBe('This field must not be empty')
  })

  it('translates empty-array schema errors into plain language', () => {
    const result = humanizeValidationMessage('[] should be non-empty')

    expect(result).toBe('This field must not be empty')
  })

  it('uses the form copy for empty authorized service accounts', () => {
    const result = humanizeValidationMessage('[] should be non-empty', 'parameters.authorized_service_account_ids')

    expect(result).toBe(AUTHORIZED_SERVICE_ACCOUNT_REQUIRED_MESSAGE)
  })

  it('humanizes jsonschema "is too short" empty-array errors', () => {
    const result = humanizeValidationMessage('[] is too short', 'parameters.authorized_service_account_ids')

    expect(result).toBe(AUTHORIZED_SERVICE_ACCOUNT_REQUIRED_MESSAGE)
  })

  it('uses the last segment of dotted fieldPath for empty-array errors on other fields', () => {
    const result = humanizeValidationMessage('[] should be non-empty', 'parameters.tool_selections')

    expect(result).toBe('"tool_selections" must not be empty')
  })

  it('uses the form copy when authorized service accounts are missing', () => {
    const result = humanizeValidationMessage("'authorized_service_account_ids' is a required property")

    expect(result).toBe(AUTHORIZED_SERVICE_ACCOUNT_REQUIRED_MESSAGE)
  })

  it('passes through unrecognized messages unchanged', () => {
    const result = humanizeValidationMessage("'approval' was expected")

    expect(result).toBe("'approval' was expected")
  })
})

describe('mergeHumanizedMessages', () => {
  it('merges two "Missing required field" messages with "and"', () => {
    const result = mergeHumanizedMessages(['Missing required field "language"', 'Missing required field "code"'])

    expect(result).toEqual(['Missing required fields "language" and "code"'])
  })

  it('merges three or more with Oxford comma', () => {
    const result = mergeHumanizedMessages([
      'Missing required field "language"',
      'Missing required field "code"',
      'Missing required field "name"',
    ])

    expect(result).toEqual(['Missing required fields "language", "code", and "name"'])
  })

  it('keeps a single "Missing required field" unchanged', () => {
    const result = mergeHumanizedMessages(['Missing required field "language"'])

    expect(result).toEqual(['Missing required field "language"'])
  })

  it('preserves non-matching messages and puts merged fields first', () => {
    const result = mergeHumanizedMessages([
      'Missing required field "language"',
      '"bad_id" is not a valid ID. Use letters, numbers, and underscores only (e.g., "my_node_1")',
      'Missing required field "code"',
    ])

    expect(result).toEqual([
      'Missing required fields "language" and "code"',
      '"bad_id" is not a valid ID. Use letters, numbers, and underscores only (e.g., "my_node_1")',
    ])
  })
})

describe('ValidationBanner', () => {
  const mockDispatch = vi.fn()

  afterEach(() => {
    useWorkflowStore.getState().setWorkflow(null)
  })

  it('renders nothing when errors is empty', () => {
    const { container } = render(<ValidationBanner errors={[]} dismissed={false} dispatch={mockDispatch} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('renders alert with error count and list items', async () => {
    const errors: ValidationError[] = [
      { message: 'Node A is disconnected', nodeId: 'node-1' },
      { message: 'Missing trigger', nodeId: null },
    ]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} />)
    await expandAlert()

    expect(screen.getByText('Verification failed — 2 issues found')).toBeInTheDocument()
  })

  it('uses singular "issue" for a single error', async () => {
    const errors: ValidationError[] = [{ message: 'Node A is disconnected', nodeId: 'node-1' }]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} />)
    await expandAlert()

    expect(screen.getByText('Verification failed — 1 issue found')).toBeInTheDocument()
  })

  it('uses Saved with issues for advisory save-time error findings', () => {
    const errors: ValidationError[] = [{ message: "'interval' is a required property", nodeId: 't1' }]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} source="save" />)

    expect(screen.getByText('Saved with 1 issue')).toBeInTheDocument()
  })

  it('uses Saved with warnings for warning-only findings', () => {
    const errors: ValidationError[] = [{ message: 'Unused credential', nodeId: null, severity: 'warning' }]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} source="save" />)

    expect(screen.getByText('Saved with 1 warning')).toBeInTheDocument()
  })

  it('uses the authored field label for form-definition findings', async () => {
    const workflow: WorkflowDefinition = {
      schema_version: '2.0.0',
      name: 'Test workflow',
      description: '',
      triggers: [],
      workflow: {
        activities: [
          {
            id: 'form-1',
            type: ActivityTypeEnum.FORM_PROMPT,
            name: 'Intake form',
            parameters: {
              form_definition: {
                fields: [{ type: 'text', value_name: 'notes', label: 'Deployment notes' }],
              },
            },
          },
        ],
      },
    }
    useWorkflowStore.getState().setWorkflow(workflow)

    render(
      <ValidationBanner
        errors={[
          {
            message: "Invalid field type 'textarea' in form prompt field definition",
            nodeId: 'form-1',
            fieldPath: 'parameters.form_definition.fields.0.type',
          },
        ]}
        dismissed={false}
        dispatch={mockDispatch}
      />
    )
    await expandAlert()

    expect(
      screen.getByText("Deployment notes — Invalid field type 'textarea' in form prompt field definition")
    ).toBeInTheDocument()
  })

  it('dispatches DISMISS_VALIDATION_BANNER when close button is clicked', async () => {
    const errors: ValidationError[] = [{ message: 'Some error', nodeId: null }]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} />)
    const user = await expandAlert()

    await user.click(screen.getByRole('button', { name: /close/i }))

    expect(mockDispatch).toHaveBeenCalledWith({ type: 'DISMISS_VALIDATION_BANNER' })
  })

  it('renders node name as clickable term in description list', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [{ message: 'MyNode: is disconnected', nodeId: 'node-1', nodeName: 'MyNode' }]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'MyNode' })).toBeInTheDocument()
    expect(screen.getByText('is disconnected')).toBeInTheDocument()
  })

  it('renders a self-reference finding with the offending step as a navigable link', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message:
          'Sub-workflow step "Call myself" references the workflow it belongs to, which would make the workflow call itself. Point it at a different published workflow before publishing.',
        nodeId: 'call_self',
        nodeName: 'Call myself',
        severity: 'error',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    const user = await expandAlert()

    const stepLink = screen.getByRole('button', { name: 'Call myself' })
    expect(stepLink).toBeInTheDocument()
    await user.click(stepLink)
    expect(onNavigateToStep).toHaveBeenCalledWith('call_self')
  })

  it('links unprefixed webhook errors to nodeId when nodeName is missing', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message: '[] should be non-empty',
        nodeId: 'snow_trigger',
        fieldPath: 'parameters.authorized_service_account_ids',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    const user = await expandAlert()

    expect(screen.queryByText('Workflow')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'snow_trigger' }))

    expect(onNavigateToStep).toHaveBeenCalledWith('snow_trigger')
    expect(screen.getByText(AUTHORIZED_SERVICE_ACCOUNT_REQUIRED_MESSAGE)).toBeInTheDocument()
  })

  it('prefers nodeName over nodeId for unprefixed webhook errors', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message: '[] should be non-empty',
        nodeId: 'snow_trigger',
        nodeName: 'Webhook Trigger',
        fieldPath: 'parameters.authorized_service_account_ids',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'Webhook Trigger' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'snow_trigger' })).not.toBeInTheDocument()
  })

  it('calls onNavigateToStep when node term link is clicked', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [{ message: 'MyNode: is disconnected', nodeId: 'node-1', nodeName: 'MyNode' }]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    const user = await expandAlert()

    await user.click(screen.getByRole('button', { name: 'MyNode' }))

    expect(onNavigateToStep).toHaveBeenCalledWith('node-1')
  })

  it('links stale child-output findings to both the Sub-workflow call and consuming step', async () => {
    const onNavigateToNode = vi.fn()
    const errors: ValidationError[] = [
      {
        message:
          "Parent references child output 'release_tag' which is not declared by the selected Subworkflow Trigger",
        nodeId: 'call_child',
        nodeName: 'Invoke child',
      },
      {
        message:
          'Step "Deploy" uses child output "release_tag", which is not declared by the selected Subworkflow Trigger.',
        nodeId: 'deploy',
        nodeName: 'Deploy',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToNode={onNavigateToNode} />
    )
    const user = await expandAlert()

    await user.click(screen.getByRole('button', { name: 'Deploy' }))
    await user.click(screen.getByRole('button', { name: 'Invoke child' }))

    expect(onNavigateToNode).toHaveBeenNthCalledWith(1, 'deploy')
    expect(onNavigateToNode).toHaveBeenNthCalledWith(2, 'call_child')
  })

  it('groups plain errors under Workflow without a link', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      { message: 'Missing trigger', nodeId: null },
      { message: 'Some raw error', nodeId: null },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByText('Workflow')).toBeInTheDocument()
    expect(screen.getByText('Missing trigger')).toBeInTheDocument()
    expect(screen.getByText('Some raw error')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Workflow' })).not.toBeInTheDocument()
  })

  it('renders terms as plain text when onNavigateToStep is not provided', async () => {
    const errors: ValidationError[] = [
      { message: 'MyNode: is disconnected', nodeId: 'node-1', nodeName: 'MyNode' },
      { message: 'Missing trigger', nodeId: null },
    ]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} />)
    await expandAlert()

    expect(screen.getByText('MyNode')).toBeInTheDocument()
    expect(screen.getByText('is disconnected')).toBeInTheDocument()
    expect(screen.getByText('Workflow')).toBeInTheDocument()
    expect(screen.getByText('Missing trigger')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'MyNode' })).not.toBeInTheDocument()
  })

  it('humanizes and merges structured backend errors with node name term', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message: "'language' is a required property",
        nodeId: 'node-2',
        nodeName: 'Script5',
      },
      {
        message: "'code' is a required property",
        nodeId: 'node-2',
        nodeName: 'Script5',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'Script5' })).toBeInTheDocument()
    expect(screen.getByText('Missing required fields "language" and "code"')).toBeInTheDocument()
  })

  it('humanizes simple prefixed errors with node name term', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      { message: "Script4: 'language' is a required property", nodeId: 'node-1', nodeName: 'Script4' },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'Script4' })).toBeInTheDocument()
    expect(screen.getByText('Missing required field "language"')).toBeInTheDocument()
  })

  it('stacks multiple errors vertically under the same node', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message: "'123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$'",
        nodeId: 'node-0',
        nodeName: 'Bad ID',
      },
      {
        message: "'approval' was expected",
        nodeId: 'node-0',
        nodeName: 'Bad ID',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'Bad ID' })).toBeInTheDocument()
    expect(
      screen.getByText('"123_bad_id" is not a valid ID. Use letters, numbers, and underscores only (e.g., "my_node_1")')
    ).toBeInTheDocument()
    expect(screen.getByText("'approval' was expected")).toBeInTheDocument()
  })

  it('humanizes regex errors under Workflow term when no nodeId', async () => {
    const errors: ValidationError[] = [
      { message: "'123_bad_id' does not match '^[a-zA-Z_][a-zA-Z0-9_]*$'", nodeId: null },
    ]

    render(<ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} />)
    await expandAlert()

    expect(screen.getByText('Workflow')).toBeInTheDocument()
    expect(
      screen.getByText('"123_bad_id" is not a valid ID. Use letters, numbers, and underscores only (e.g., "my_node_1")')
    ).toBeInTheDocument()
  })

  it('displays field name from fieldPath for non-empty validation errors', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      {
        message: "'' should be non-empty",
        nodeId: 'node-1',
        nodeName: 'Script1',
        fieldPath: 'parameters.code',
      },
    ]

    render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    expect(screen.getByRole('button', { name: 'Script1' })).toBeInTheDocument()
    expect(screen.getByText('"code" must not be empty')).toBeInTheDocument()
  })

  it('has no accessibility violations', async () => {
    const onNavigateToStep = vi.fn()
    const errors: ValidationError[] = [
      { message: 'MyNode: is disconnected', nodeId: 'node-1', nodeName: 'MyNode' },
      { message: 'Missing trigger', nodeId: null },
    ]

    const { container } = render(
      <ValidationBanner errors={errors} dismissed={false} dispatch={mockDispatch} onNavigateToStep={onNavigateToStep} />
    )
    await expandAlert()

    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
