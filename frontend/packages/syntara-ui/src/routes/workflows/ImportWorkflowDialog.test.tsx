import { render, screen, waitFor, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import { getFileUploadInput } from '../../test/getFileUploadInput'
import { WORKFLOW_IMPORT_FILE_TOO_LARGE_MESSAGE } from '../../utils/downloadWorkflowExport'

import { ImportWorkflowDialog } from './ImportWorkflowDialog'
import {
  IMPORT_DEFAULT_ERROR_MESSAGE,
  IMPORT_INVALID_FORMAT_MESSAGE,
  IMPORT_NAME_CONFLICT_MESSAGE,
} from './importWorkflowErrors'

const mockShowAlert = vi.fn()
const mockShowError = vi.fn()
const mockPost = vi.fn<(...args: unknown[]) => Promise<{ data?: unknown; error?: unknown }>>()
const mockNavigate = vi.fn()

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: () => ({ showAlert: mockShowAlert, showError: mockShowError }),
}))

vi.mock('../../hooks/routing/useLocation', () => ({
  useLocation: () => '/',
}))
vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual('@tanstack/react-router')
  const { MockLink, mockCreateLink } = await import('../../test/setup')
  return { ...actual, Link: MockLink, createLink: mockCreateLink, useNavigate: () => mockNavigate }
})

vi.mock('../../client', () => ({
  workflowFetchClient: { POST: (...args: unknown[]) => mockPost(...args) },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

const defaultProjects = [
  { id: 'p1', name: 'Project 1', description: 'First project' },
  { id: 'p2', name: 'Project 2', description: 'Second project' },
]
let mockProjects = [...defaultProjects]
let mockSelectedProjectId: string | null = 'p1'
const mockOnProjectSelect = vi.fn()
let mockHasValidationError = false

vi.mock('../../hooks/useProjectSelector', () => ({
  useProjectSelector: (options?: { onProjectSelect?: (project: unknown) => void; hasValidationError?: boolean }) => {
    if (options?.onProjectSelect) {
      mockOnProjectSelect.mockImplementation(options.onProjectSelect)
    }
    if (options?.hasValidationError !== undefined) {
      mockHasValidationError = options.hasValidationError
    }
    return {
      selectedProject: mockProjects.find((p) => p.id === mockSelectedProjectId) ?? null,
      selectedProjectId: mockSelectedProjectId,
      stableProjectId: mockSelectedProjectId ?? undefined,
      isAllProjects: mockSelectedProjectId === null,
      projects: mockProjects,
      ProjectSelector: (
        <div data-testid="project-selector" data-has-validation-error={String(mockHasValidationError)}>
          Project Selector
        </div>
      ),
    }
  },
}))

describe('ImportWorkflowDialog', () => {
  const defaultProps = {
    isOpen: true,
    onClose: vi.fn(),
    onSuccess: vi.fn(),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectedProjectId = 'p1'
    mockProjects = [...defaultProjects]
    mockHasValidationError = false
  })

  it('renders the dialog with required fields', () => {
    render(<ImportWorkflowDialog {...defaultProps} />)

    expect(screen.getByRole('heading', { name: 'Import workflow' })).toBeInTheDocument()
    expect(screen.getByText('Workflow file')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Upload/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/Workflow name/i)).toBeInTheDocument()
    expect(screen.getByTestId('project-selector')).toBeInTheDocument()
  })

  it('shows validation error when Import is clicked without a file', async () => {
    const user = userEvent.setup()
    render(<ImportWorkflowDialog {...defaultProps} />)

    expect(screen.getByRole('button', { name: /^Import workflow$/i })).toBeEnabled()
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(screen.getByText('Workflow file is required')).toBeInTheDocument()
    })
  })

  it('shows validation error when submitting with empty name', async () => {
    const user = userEvent.setup()
    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File(['{}'], 'test.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(screen.getByText('Workflow name is required')).toBeInTheDocument()
    })
  })

  it('enables Import button when file is provided', async () => {
    const user = userEvent.setup()
    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File(['{}'], 'test.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)

    expect(screen.getByRole('button', { name: /^Import workflow$/i })).toBeEnabled()
  })

  it('prefills the workflow name from the uploaded definition', async () => {
    const user = userEvent.setup()
    const importedName = 'Imported workflow from JSON'
    const definition = {
      schema_version: '2.0.0',
      name: importedName,
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([JSON.stringify(definition)], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)

    expect(screen.getByLabelText(/Workflow name/i)).toHaveValue(importedName)
  })

  it('sanitizes the workflow name prefilled from the uploaded definition', async () => {
    const user = userEvent.setup()
    const definition = {
      schema_version: '2.0.0',
      name: '<b>Imported workflow</b>',
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([JSON.stringify(definition)], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)

    expect(screen.getByLabelText(/Workflow name/i)).toHaveValue('Imported workflow')
  })

  it('replaces a prefilled workflow name when a different file is uploaded', async () => {
    const user = userEvent.setup()
    const firstDefinition = {
      schema_version: '2.0.0',
      name: 'First imported workflow',
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }
    const secondDefinition = {
      schema_version: '2.0.0',
      name: 'Second imported workflow',
      triggers: [{ id: 't2', type: 'webhook' }],
      nodes: [{ id: 'n2', type: 'action' }],
      edges: [{ from: 't2', to: 'n2' }],
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(
      getFileUploadInput(),
      new File([JSON.stringify(firstDefinition)], 'first-workflow.json', { type: 'application/json' })
    )

    await waitFor(() => {
      expect(screen.getByLabelText(/Workflow name/i)).toHaveValue('First imported workflow')
    })

    await user.upload(
      getFileUploadInput(),
      new File([JSON.stringify(secondDefinition)], 'second-workflow.json', { type: 'application/json' })
    )

    await waitFor(() => {
      expect(screen.getByLabelText(/Workflow name/i)).toHaveValue('Second imported workflow')
    })
  })

  it('leaves the workflow name empty when the uploaded definition has no usable name', async () => {
    const user = userEvent.setup()
    const definition = {
      schema_version: '2.0.0',
      name: '   ',
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File([JSON.stringify(definition)], 'workflow.json'))
    expect(screen.getByLabelText(/Workflow name/i)).toHaveValue('')
  })

  it('does not prefill the workflow name when the uploaded file is invalid JSON', async () => {
    const user = userEvent.setup()
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File(['not json'], 'broken.json', { type: 'application/json' }))

    await waitFor(() => {
      expect(screen.getByLabelText(/Workflow name/i)).toHaveValue('')
    })
    expect(consoleWarn).not.toHaveBeenCalled()
    consoleWarn.mockRestore()
  })

  it('does not overwrite a manually entered workflow name when a file is uploaded', async () => {
    const user = userEvent.setup()
    const customName = 'My custom workflow name'
    const definition = {
      schema_version: '2.0.0',
      name: 'Imported workflow from JSON',
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.type(screen.getByLabelText(/Workflow name/i), customName)

    const file = new File([JSON.stringify(definition)], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)

    expect(screen.getByLabelText(/Workflow name/i)).toHaveValue(customName)
  })

  it('calls onClose when Cancel is clicked', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(<ImportWorkflowDialog {...defaultProps} onClose={onClose} />)

    await user.click(screen.getByRole('button', { name: /Cancel/i }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('clears project validation state when the dialog is closed and reopened', async () => {
    const user = userEvent.setup()
    mockSelectedProjectId = null

    render(<ImportWorkflowDialog isOpen onClose={vi.fn()} onSuccess={vi.fn()} />)

    const file = new File(['{}'], 'test.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Imported WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(screen.getByTestId('project-selector')).toHaveAttribute('data-has-validation-error', 'true')
    })

    await user.click(screen.getByRole('button', { name: /Cancel/i }))

    expect(screen.getByTestId('project-selector')).toHaveAttribute('data-has-validation-error', 'false')
  })

  it('submits successfully with valid file and name', async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    mockPost.mockResolvedValue({ data: { id: 'new-wf' } })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} onSuccess={onSuccess} onClose={onClose} />)

    const file = new File([validContent], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Imported WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockPost).toHaveBeenCalled()
    })
    const callArgs = mockPost.mock.calls[0] as [string, { body: Record<string, unknown> }]
    expect(callArgs[1].body).toEqual(expect.objectContaining({ project_id: 'p1', is_import: true }))
    expect(mockShowAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'success',
        title: 'Workflow imported',
      })
    )
    expect(onSuccess).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it.each([
    { case: 'undefined (key absent)', description: undefined },
    { case: 'empty string', description: '' },
    { case: 'whitespace-only', description: '   ' },
  ])('omits description from payload when description is $case', async ({ description }) => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ data: { id: 'new-wf' } })

    const definition: Record<string, unknown> = {
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    }
    if (description !== undefined) {
      definition.description = description
    }

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([JSON.stringify(definition)], 'workflow.json', {
      type: 'application/json',
    })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockPost).toHaveBeenCalled()
    })
    const callArgs = mockPost.mock.calls[0] as [string, { body: Record<string, unknown> }]
    const workflowDefinition = callArgs[1].body.workflow_definition as Record<string, unknown>
    expect(workflowDefinition).not.toHaveProperty('description')
  })

  it('preserves description field from imported file when present', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ data: { id: 'new-wf' } })

    const validContent = JSON.stringify({
      description: 'This is my workflow',
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([validContent], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockPost).toHaveBeenCalled()
    })
    const callArgs = mockPost.mock.calls[0] as [string, { body: Record<string, unknown> }]
    const workflowDefinition = callArgs[1].body.workflow_definition as Record<string, unknown>
    expect(workflowDefinition.description).toBe('This is my workflow')
  })

  it('shows error when no project is selected on submit', async () => {
    mockSelectedProjectId = null
    const user = userEvent.setup()

    const validContent = JSON.stringify({
      triggers: [],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File([validContent], 'wf.json'))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Project required',
        description: 'Please select a project to import this workflow.',
      })
    })
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('shows friendly default message for unknown API errors', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ error: { detail: 'Duplicate name' } })

    const validContent = JSON.stringify({
      triggers: [],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([validContent], 'wf.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Import failed',
        description: IMPORT_DEFAULT_ERROR_MESSAGE,
      })
    })
  })

  it('clears the denial toast when a same-named replacement file is selected and shows a fresh denial on retry', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ error: { code: 'NODE_KIND_WRITE_DENIED', is_project_scoped: true } })
    render(<ImportWorkflowDialog {...defaultProps} />)

    const validContent = JSON.stringify({ triggers: [], nodes: [{ id: 'n1', type: 'action' }], edges: [] })
    const file = new File([validContent], 'wf.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    const dialog = screen.getByRole('dialog', { name: 'Import workflow' })
    expect(await within(dialog).findByRole('heading', { name: /Cannot import as a new workflow/ })).toBeVisible()
    expect(
      within(dialog).getByText(
        "This workflow includes one or more steps that your assigned policies don't allow you to write in this project."
      )
    ).toBeVisible()
    expect(within(dialog).getByRole('link', { name: 'Check your permissions' })).toHaveAttribute(
      'href',
      '/my-profile/permissions'
    )
    expect(await axe(dialog)).toHaveNoViolations()

    const replacement = new File([validContent.replace('n1', 'n2')], file.name, { type: file.type })
    await user.upload(getFileUploadInput(), replacement)
    expect(within(dialog).queryByRole('heading', { name: /Cannot import as a new workflow/ })).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Import workflow' }))
    expect(await within(dialog).findByRole('heading', { name: /Cannot import as a new workflow/ })).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Clear' }))
    expect(within(dialog).queryByRole('heading', { name: /Cannot import as a new workflow/ })).not.toBeInTheDocument()
  })

  it('ignores a denial that arrives after the submitted file has been replaced', async () => {
    const user = userEvent.setup()
    const response = { error: { code: 'NODE_KIND_WRITE_DENIED' } }
    let resolveImport: (value: typeof response) => void = () => undefined
    const pendingImport = new Promise<typeof response>((resolve) => {
      resolveImport = resolve
    })
    mockPost.mockReturnValueOnce(pendingImport)
    render(<ImportWorkflowDialog {...defaultProps} />)

    const validContent = JSON.stringify({ triggers: [], nodes: [{ id: 'n1', type: 'action' }], edges: [] })
    await user.upload(getFileUploadInput(), new File([validContent], 'first.json', { type: 'application/json' }))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    const submit = screen.getByRole('button', { name: 'Import workflow' })
    await user.click(submit)
    await waitFor(() => expect(mockPost).toHaveBeenCalledOnce())

    await user.upload(getFileUploadInput(), new File([validContent], 'second.json', { type: 'application/json' }))
    await act(async () => {
      resolveImport(response)
      await pendingImport
    })

    expect(submit).toBeEnabled()
    expect(screen.queryByRole('heading', { name: /Cannot import as a new workflow/ })).not.toBeInTheDocument()
  })

  it('shows friendly message when API returns a name conflict', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({
      error: {
        code: 'WORKFLOW_NAME_CONFLICT',
        detail: 'Workflow with name "Test" already exists in this project',
      },
    })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File([validContent], 'wf.json', { type: 'application/json' }))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Import failed',
        description: IMPORT_NAME_CONFLICT_MESSAGE,
      })
    })
  })

  it('shows friendly message when API returns an invalid definition', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({
      error: {
        code: 'WORKFLOW_DEFINITION_INVALID',
        detail: 'The workflow definition failed validation',
      },
    })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File([validContent], 'wf.json', { type: 'application/json' }))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Import failed',
        description: IMPORT_INVALID_FORMAT_MESSAGE,
      })
    })
  })

  it('shows file validation error inline with actionable parse details', async () => {
    const user = userEvent.setup()

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File(['not valid json'], 'bad.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(screen.getByText(/Unexpected token/i)).toBeInTheDocument()
    })
  })

  it('shows file size error inline when the uploaded file is too large', async () => {
    const user = userEvent.setup()

    render(<ImportWorkflowDialog {...defaultProps} />)

    const oversizedContent = 'x'.repeat(11 * 1024 * 1024)
    const file = new File([oversizedContent], 'large.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(screen.getByText(WORKFLOW_IMPORT_FILE_TOO_LARGE_MESSAGE)).toBeInTheDocument()
    })
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('shows default import error when the API request throws', async () => {
    const user = userEvent.setup()
    mockPost.mockRejectedValue(new Error('Network request failed'))

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    await user.upload(getFileUploadInput(), new File([validContent], 'wf.json', { type: 'application/json' }))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith({
        title: 'Import failed',
        description: IMPORT_DEFAULT_ERROR_MESSAGE,
      })
    })
    expect(screen.queryByText(IMPORT_INVALID_FORMAT_MESSAGE)).not.toBeInTheDocument()
  })

  it('registers onProjectSelect callback for clearing validation errors', () => {
    render(<ImportWorkflowDialog {...defaultProps} />)

    expect(mockOnProjectSelect).toBeDefined()
    act(() => {
      mockOnProjectSelect()
    })
  })

  it('shows warning alert when import succeeds with validation issues', async () => {
    const user = userEvent.setup()
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    mockPost.mockResolvedValue({
      data: {
        id: 'new-wf',
        has_validation_issues: true,
        validation_result: {
          warning_count: 1,
          findings: [
            {
              severity: 'warning',
              category: 'invalid_reference',
              message: 'The previously selected LLM model is no longer available and was removed',
            },
          ],
        },
      },
    })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} onSuccess={onSuccess} onClose={onClose} />)

    const file = new File([validContent], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Imported WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'warning',
          title: 'Workflow imported with warnings',
          description: 'The previously selected LLM model is no longer available and was removed',
        })
      )
    })
    expect(onSuccess).toHaveBeenCalled()
    expect(onClose).toHaveBeenCalled()
  })

  it('falls back to created-name description when warnings have no finding messages', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({
      data: {
        id: 'new-wf',
        has_validation_issues: true,
        validation_result: { warning_count: 1, findings: [] },
      },
    })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([validContent], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Imported WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'warning',
          title: 'Workflow imported with warnings',
          description: 'Created "Imported WF"',
        })
      )
    })
  })

  it('includes Open workflow action link when import returns an id', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ data: { id: 'new-wf-id' } })

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })

    render(<ImportWorkflowDialog {...defaultProps} />)

    const file = new File([validContent], 'workflow.json', { type: 'application/json' })
    await user.upload(getFileUploadInput(), file)
    await user.type(screen.getByLabelText(/Workflow name/i), 'Imported WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: 'success',
          title: 'Workflow imported',
        })
      )
    })

    const hasActionLink = mockShowAlert.mock.calls.some(
      (call) =>
        typeof call[0] === 'object' &&
        call[0] !== null &&
        'actionLinks' in call[0] &&
        (call[0] as { actionLinks?: unknown }).actionLinks !== undefined
    )
    expect(hasActionLink).toBe(true)
  })

  it('shows default import error when API returns an unmapped warning code', async () => {
    const user = userEvent.setup()
    mockPost.mockResolvedValue({ error: { code: 'WORKFLOW_DEFINITION_WARNINGS', detail: 'has warnings' } })

    render(<ImportWorkflowDialog {...defaultProps} />)

    const validContent = JSON.stringify({
      triggers: [{ id: 't1', type: 'webhook' }],
      nodes: [{ id: 'n1', type: 'action' }],
      edges: [{ from: 't1', to: 'n1' }],
    })
    await user.upload(getFileUploadInput(), new File([validContent], 'wf.json', { type: 'application/json' }))
    await user.type(screen.getByLabelText(/Workflow name/i), 'Test WF')
    await user.click(screen.getByRole('button', { name: /^Import workflow$/i }))

    await waitFor(() => {
      expect(mockShowError).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Import failed',
          description: IMPORT_DEFAULT_ERROR_MESSAGE,
        })
      )
    })
    expect(mockPost).toHaveBeenCalledTimes(1)
    expect(defaultProps.onSuccess).not.toHaveBeenCalled()
  })

  describe('accessibility', () => {
    it('has no accessibility violations', async () => {
      const { container } = render(<ImportWorkflowDialog {...defaultProps} />)

      // Wait for PF FileUpload (react-dropzone) to finish initializing
      await screen.findByRole('button', { name: /Upload/i })
      expect(await axe(container)).toHaveNoViolations()
    })

    it('has no accessibility violations when closed', async () => {
      const { container } = render(<ImportWorkflowDialog {...defaultProps} isOpen={false} />)

      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
