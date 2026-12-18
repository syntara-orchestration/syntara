import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { useProjectStore } from '../../../stores/useProjectStore'

import { SubWorkflowNodeForm } from './SubWorkflowNodeForm'

const mocks = vi.hoisted(() => ({ get: vi.fn(), listWorkflows: vi.fn(), workflowQuery: vi.fn(), useCanI: vi.fn() }))
const projectPermissionAlertTitle = 'You do not have permission to run workflows in the “Deployments” project'
const genericProjectPermissionAlertTitle = 'You do not have permission to run workflows in this project'

vi.mock('../../../client', () => ({
  workflowFetchClient: { GET: mocks.get },
  workflowClient: { useQuery: mocks.workflowQuery },
}))
vi.mock('../../access/accessClient', () => ({ accessFetchClient: { GET: mocks.listWorkflows } }))
vi.mock('../../../hooks/useCanI', () => ({ useCanI: mocks.useCanI }))
vi.mock('../hooks/useWorkflowEngineDefaults', () => ({
  useWorkflowEngineDefaults: vi.fn(() => ({ defaults: { continueOnFailure: true } })),
}))

function buildInvocationSchema(overrides: Record<string, unknown> = {}) {
  return {
    workflow_id: 'workflow-1',
    published_version_id: 'version-3',
    published_version: 3,
    is_eligible: true,
    triggers: [
      {
        trigger_node_id: 'sub-trigger-1',
        name: 'Subworkflow Trigger',
        input_schema: {
          type: 'object',
          required: ['host'],
          properties: {
            host: { type: 'string', description: 'Target host' },
            port: { type: 'integer', default: 22 },
          },
        },
      },
    ],
    ...overrides,
  }
}

function renderForm(props: Partial<React.ComponentProps<typeof SubWorkflowNodeForm>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <FormWithHeader {...props} />
    </QueryClientProvider>
  )
}

function submitWorkflowForm() {
  screen.getByTestId<HTMLFormElement>('sub-workflow-node-form').requestSubmit()
}

function FormWithHeader(props: Partial<React.ComponentProps<typeof SubWorkflowNodeForm>>) {
  const [headerContent, setHeaderContent] = useState<ReactNode | null>(null)
  return (
    <>
      <div data-testid="subworkflow-form-header">{headerContent}</div>
      <SubWorkflowNodeForm
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        projectId="project-1"
        onHeaderContentChange={setHeaderContent}
        {...props}
      />
    </>
  )
}

async function selectChildWorkflow(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByPlaceholderText('Search for a published workflow...'))
  await user.click(await screen.findByText('Child workflow'))
}

describe('SubWorkflowNodeForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProjectStore.setState({ selectedProjectId: 'project-1', selectedProjectName: 'Deployments' })
    mocks.listWorkflows.mockResolvedValue({
      data: {
        resources: [
          {
            id: 'workflow-1',
            name: 'Child workflow',
            current_version: 9,
            published_version_number: 3,
            is_enabled: true,
            project_id: 'project-1',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        next: null,
      },
    })
    mocks.workflowQuery.mockImplementation(() => ({ data: undefined, isError: false, refetch: vi.fn() }))
    mocks.get.mockResolvedValue({ data: buildInvocationSchema(), response: new Response() })
    mocks.useCanI.mockReturnValue({ allowed: true, isChecking: false, isError: false })
  })

  it('renders the workflow selector and loads schema fields after a child is selected', async () => {
    const user = userEvent.setup()
    renderForm()

    expect(screen.getByLabelText('Name')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Input Mapping JSON' })).not.toBeInTheDocument()
    await selectChildWorkflow(user)

    expect(screen.getByRole('heading', { name: 'Inputs', level: 3 })).toBeInTheDocument()
    expect(await screen.findByRole('textbox', { name: 'host' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'port' })).toHaveValue('')
    const triggerField = screen.getByRole('textbox', { name: 'Workflow trigger' })
    expect(triggerField).toHaveValue('Subworkflow Trigger')
    expect(triggerField).toHaveAttribute('readonly')
    await user.click(screen.getByRole('button', { name: 'More info for Workflow trigger' }))
    expect(
      await screen.findByText(
        'The selected Sub-workflow Trigger determines which entry point is invoked when this sub-workflow runs. A workflow with one trigger selects it automatically; choose a trigger here when the workflow has multiple entry points.'
      )
    ).toBeInTheDocument()
  })

  it('shows the backend timeout fallback in the settings tab', async () => {
    const user = userEvent.setup()
    renderForm()

    await user.click(screen.getByRole('tab', { name: 'Settings' }))

    expect(screen.getByRole('spinbutton', { name: 'Timeout (seconds)' })).toHaveAttribute(
      'placeholder',
      'System default'
    )
  })

  it('submits the selected workflow, trigger, and typed mapping values', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'Call child')
    await selectChildWorkflow(user)
    await user.click(screen.getByRole('textbox', { name: 'host' }))
    await user.paste('${lookup.hostname}')
    await user.clear(screen.getByRole('textbox', { name: 'port' }))
    await user.type(screen.getByRole('textbox', { name: 'port' }), '8443')
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Call child',
          workflow_id: 'workflow-1',
          trigger_node_id: 'sub-trigger-1',
          input_mapping: { host: '${lookup.hostname}', port: 8443 },
        })
      )
    })
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('workflow_version_id')
  })

  it('fills the sole trigger when editing an older reference without a saved trigger ID', async () => {
    const onSubmit = vi.fn()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [{ trigger_node_id: 'sub-trigger-1', name: 'Subworkflow Trigger' }],
      }),
      response: new Response(),
    })
    renderForm({ onSubmit, initialData: { name: 'Legacy child step', workflow_id: 'workflow-1' } })

    await waitFor(() => expect(screen.queryByLabelText('Loading child workflow inputs')).not.toBeInTheDocument())
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' })
      )
    })
  })

  it('shows an unavailable-trigger warning without using the only remaining trigger schema', async () => {
    const onSubmit = vi.fn()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [
          {
            trigger_node_id: 'maintenance-trigger',
            name: 'Maintenance entry',
            input_schema: {
              type: 'object',
              required: ['maintenance_id'],
              properties: { maintenance_id: { type: 'string' } },
            },
          },
        ],
      }),
      response: new Response(),
    })
    const { container } = renderForm({
      onSubmit,
      initialData: {
        name: 'Call removed trigger',
        workflow_id: 'workflow-1',
        trigger_node_id: 'removed-trigger',
        input_mapping: { maintenance_id: 'MAINT-123' },
      },
    })

    expect(await screen.findByText('The configured Sub-workflow Trigger is unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Workflow trigger' })).toHaveTextContent('Select a trigger...')
    expect(screen.queryByRole('textbox', { name: 'maintenance_id' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Inputs', level: 3 })).not.toBeInTheDocument()

    submitWorkflowForm()
    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger_node_id: 'removed-trigger',
          input_mapping: { maintenance_id: 'MAINT-123' },
        })
      )
    })
    // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to a panel ID
    // that may not exist in the DOM when only the active tab is rendered (shared StepFormTabsLayout).
    expect(await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })).toHaveNoViolations()
  })

  it('submits an incomplete step when no workflow or trigger is selected', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'Incomplete child step')
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Incomplete child step',
          workflow_id: '',
          trigger_node_id: '',
          input_mapping: {},
        })
      )
    })
  })

  it('submits the partial mapping when a required child input is blank', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'Partial mapping')
    await selectChildWorkflow(user)
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          workflow_id: 'workflow-1',
          trigger_node_id: 'sub-trigger-1',
          input_mapping: {},
        })
      )
    })
  })

  it('submits the current selection while another workflow schema lookup is pending', async () => {
    const onSubmit = vi.fn()
    mocks.listWorkflows.mockResolvedValue({
      data: {
        resources: [
          {
            id: 'workflow-1',
            name: 'Child workflow',
            current_version: 9,
            published_version_number: 3,
            is_enabled: true,
            project_id: 'project-1',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'workflow-2',
            name: 'Other child workflow',
            current_version: 1,
            published_version_number: 1,
            is_enabled: true,
            project_id: 'project-1',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
        next: null,
      },
    })
    mocks.get.mockImplementation((_path: string, options: { params: { path: { workflow_id: string } } }) => {
      if (options.params.path.workflow_id === 'workflow-2') return new Promise(() => undefined)
      return Promise.resolve({ data: buildInvocationSchema(), response: new Response() })
    })

    renderForm({
      onSubmit,
      initialData: {
        name: 'Saved child step',
        workflow_id: 'workflow-1',
        trigger_node_id: 'sub-trigger-1',
        input_mapping: { host: 'saved-host' },
      },
    })

    expect(await screen.findByRole('textbox', { name: 'host' })).toHaveValue('saved-host')
    expect(await screen.findByRole('progressbar', { name: 'Loading workflows' })).toBeInTheDocument()
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          workflow_id: 'workflow-1',
          trigger_node_id: 'sub-trigger-1',
          input_mapping: { host: 'saved-host' },
        })
      )
    })
  })

  it('allows selecting one trigger when the child has multiple', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [
          {
            trigger_node_id: 'trigger-1',
            name: 'One',
            input_schema: { type: 'object', properties: { a: { type: 'string' } } },
          },
          {
            trigger_node_id: 'trigger-2',
            name: 'Two',
            input_schema: { type: 'object', properties: { b: { type: 'string' } } },
          },
        ],
      }),
      response: new Response(),
    })
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'Multiple triggers')
    await selectChildWorkflow(user)
    await user.click(screen.getByRole('button', { name: 'More info for Workflow trigger' }))
    expect(
      await screen.findByText(
        'The selected Sub-workflow Trigger determines which entry point is invoked when this sub-workflow runs. A workflow with one trigger selects it automatically; choose a trigger here when the workflow has multiple entry points.'
      )
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Workflow trigger' }))
    await user.click(screen.getByText('Two'))
    await user.type(await screen.findByRole('textbox', { name: 'b' }), 'value')
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ trigger_node_id: 'trigger-2', input_mapping: { b: 'value' } })
      )
    })
  })

  it('preserves input mappings when switching between triggers', async () => {
    const user = userEvent.setup()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [
          {
            trigger_node_id: 'trigger-1',
            name: 'One',
            input_schema: { type: 'object', properties: { a: { type: 'string' } } },
          },
          {
            trigger_node_id: 'trigger-2',
            name: 'Two',
            input_schema: { type: 'object', properties: { b: { type: 'string' } } },
          },
        ],
      }),
      response: new Response(),
    })
    renderForm()

    await selectChildWorkflow(user)

    // Select trigger-1 and enter value
    await user.click(screen.getByRole('button', { name: 'Workflow trigger' }))
    await user.click(screen.getByText('One'))
    await user.type(await screen.findByRole('textbox', { name: 'a' }), 'first-value')

    // Switch to trigger-2 and enter different value
    await user.click(screen.getByRole('button', { name: 'Workflow trigger' }))
    await user.click(screen.getByText('Two'))
    await user.type(await screen.findByRole('textbox', { name: 'b' }), 'second-value')

    // Switch back to trigger-1 - value should be preserved
    await user.click(screen.getByRole('button', { name: 'Workflow trigger' }))
    await user.click(screen.getByText('One'))

    expect(await screen.findByRole('textbox', { name: 'a' })).toHaveValue('first-value')
  })

  it('submits an empty trigger selection when the child has multiple triggers', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [
          { trigger_node_id: 'trigger-1', name: 'One', input_schema: { type: 'object', properties: {} } },
          { trigger_node_id: 'trigger-2', name: 'Two', input_schema: { type: 'object', properties: {} } },
        ],
      }),
      response: new Response(),
    })
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'Choose a trigger')
    await selectChildWorkflow(user)
    await screen.findByRole('button', { name: 'Workflow trigger' })
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ workflow_id: 'workflow-1', trigger_node_id: '', input_mapping: {} })
      )
    })
  })

  it('uses free-form JSON when the selected trigger has no input schema', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({
        triggers: [{ trigger_node_id: 'sub-trigger-1', name: 'Subworkflow Trigger' }],
      }),
      response: new Response(),
    })
    renderForm({ onSubmit })

    await user.type(screen.getByLabelText('Name'), 'JSON mapping')
    await selectChildWorkflow(user)
    expect(screen.getByText('Inputs (JSON)')).toBeInTheDocument()
    const mappingInput = await screen.findByRole('textbox', { name: 'Input Mapping JSON' })
    await user.clear(mappingInput)
    await user.click(mappingInput)
    await user.paste('{"payload":{"count":3}}')
    submitWorkflowForm()

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ input_mapping: { payload: { count: 3 } } }))
    })
  })

  it('shows a read-permission warning for an existing child the user cannot read', async () => {
    mocks.get.mockResolvedValue({
      error: { detail: 'Forbidden' },
      response: new Response(null, { status: 403 }),
    })
    renderForm({ initialData: { workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' } })

    expect(await screen.findByText('You do not have permission to read this child workflow.')).toBeInTheDocument()
    expect(mocks.useCanI).toHaveBeenLastCalledWith('run', 'execution', {
      resourceProject: 'project-1',
      enabled: false,
    })
  })

  it('shows a non-blocking preview when the editor cannot execute the selected child workflow', async () => {
    const onSubmit = vi.fn()
    mocks.useCanI.mockReturnValue({ allowed: false, isChecking: false, isError: false })
    const { container } = renderForm({
      initialData: { name: 'Call child', workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' },
      onSubmit,
      projectName: 'Deployments',
    })

    expect(await screen.findByText(projectPermissionAlertTitle)).toBeInTheDocument()
    expect(
      screen.getByText(
        'You can still configure this step and save the parent workflow. The user or service account that runs the parent may have different permissions.'
      )
    ).toBeInTheDocument()
    expect(mocks.useCanI).toHaveBeenCalledWith('run', 'execution', {
      resourceProject: 'project-1',
      enabled: true,
    })

    submitWorkflowForm()
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ workflow_id: 'workflow-1' })))
    // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to a panel ID
    // that may not exist in the DOM when only the active tab is rendered (shared StepFormTabsLayout).
    expect(await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })).toHaveNoViolations()
  })

  it('does not show permission warnings when the editor can execute the selected child', async () => {
    mocks.useCanI.mockReturnValue({ allowed: true, isChecking: false, isError: false })
    renderForm({ initialData: { name: 'Call child', workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' } })

    await screen.findByRole('textbox', { name: 'host' })

    expect(screen.queryByText(projectPermissionAlertTitle)).not.toBeInTheDocument()
    expect(screen.queryByText('Unable to verify execution permission')).not.toBeInTheDocument()
  })

  it('does not report denied execution while the permission check is pending', () => {
    mocks.useCanI.mockReturnValue({ allowed: false, isChecking: true, isError: false })
    renderForm({ initialData: { workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' } })

    expect(screen.queryByText(projectPermissionAlertTitle)).not.toBeInTheDocument()
  })

  it('does not treat a failed permission check as a denial and allows retrying', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    mocks.useCanI.mockReturnValue({ allowed: false, isChecking: false, isError: true, refetch })
    renderForm({ initialData: { workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' } })

    expect(screen.getByText('Unable to verify execution permission')).toBeInTheDocument()
    expect(screen.queryByText(projectPermissionAlertTitle)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('uses generic project wording when the selected project display name is unavailable', async () => {
    mocks.useCanI.mockReturnValue({ allowed: false, isChecking: false, isError: false })
    useProjectStore.setState({ selectedProjectId: 'another-project', selectedProjectName: 'Another project' })
    renderForm({
      initialData: { workflow_id: 'workflow-1', trigger_node_id: 'sub-trigger-1' },
      projectName: null,
    })

    expect(await screen.findByText(genericProjectPermissionAlertTitle)).toBeInTheDocument()
  })

  it('shows a warning when the selected workflow is no longer eligible', async () => {
    mocks.get.mockResolvedValue({
      data: buildInvocationSchema({ is_eligible: false, triggers: [] }),
      response: new Response(),
    })
    renderForm({ initialData: { workflow_id: 'workflow-1' } })

    expect(await screen.findByText('This workflow has no eligible Sub-workflow Trigger.')).toBeInTheDocument()
    expect(mocks.useCanI).toHaveBeenLastCalledWith('run', 'execution', {
      resourceProject: 'project-1',
      enabled: false,
    })
  })

  it('has no accessibility violations after selecting an eligible child', async () => {
    const user = userEvent.setup()
    const { container } = renderForm()
    await selectChildWorkflow(user)

    await screen.findByRole('textbox', { name: 'host' })
    // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to a panel ID
    // that may not exist in the DOM when only the active tab is rendered (shared StepFormTabsLayout).
    expect(await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })).toHaveNoViolations()
  })
})
