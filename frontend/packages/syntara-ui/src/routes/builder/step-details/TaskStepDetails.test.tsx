import type { Activity, TaskActivity } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import { useAlerts } from '../../../providers/alerts/AlertContext'
import * as workflowStore from '../../../stores/useWorkflowStore'
import type { WorkflowStore } from '../../../stores/useWorkflowStore'

import { TaskStepDetails } from './TaskStepDetails'

type UpdateActivityFn = (activityId: string, updates: Partial<Activity>) => void

const mockUpdateActivity: Mock<UpdateActivityFn> = vi.fn()

function lastActivityUpdate(): Partial<Activity> {
  const call = mockUpdateActivity.mock.calls.at(-1)
  expect(call).toBeDefined()
  return call![1]
}

function lastActivityUpdateId(): string {
  const call = mockUpdateActivity.mock.calls.at(-1)
  expect(call).toBeDefined()
  return call![0]
}
const mockCreateAAPJobTemplateActivity = vi.fn()
const realCreateAAPJobTemplateActivity = workflowStore.createAAPJobTemplateActivity
const realCreateAAPWorkflowTemplateActivity = workflowStore.createAAPWorkflowTemplateActivity

vi.spyOn(workflowStore, 'useWorkflowStore')
vi.spyOn(workflowStore, 'useWorkflowStoreActions')
vi.spyOn(workflowStore, 'createAAPJobTemplateActivity')

// Mock the alerts hook
const mockShowError = vi.fn()
vi.mock('../../../providers/alerts/AlertContext', () => ({
  useAlerts: vi.fn(),
}))

// Mock ActionStepForm
vi.mock('../step-forms/ActionStepForm', () => ({
  ActionStepForm: ({
    onSubmit,
    onCancel,
    submitButtonText,
    initialData,
  }: {
    onSubmit: (data: Record<string, unknown>) => void
    onCancel: () => void
    submitButtonText?: string
    initialData?: Record<string, unknown>
  }) => (
    <div data-testid="action-step-form">
      <pre data-testid="action-initial-data">{JSON.stringify(initialData)}</pre>
      <button onClick={() => onSubmit({ name: 'Updated Task', executor: 'script_python' })} data-testid="submit-button">
        {submitButtonText ?? 'Add step'}
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated API Task',
            executor: 'http_request',
            method: 'POST',
            url: 'https://api.test.com',
            headers: [{ id: 'h1', key: 'Content-Type', value: 'application/json' }],
            body: '{"data": "test"}',
          })
        }
        data-testid="submit-api-button"
      >
        Submit API
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'API with Invalid Body',
            executor: 'http_request',
            method: 'POST',
            url: 'https://api.test.com',
            body: 'plain text body',
          })
        }
        data-testid="submit-api-plain-body-button"
      >
        Submit API Plain Body
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'API with Invalid Headers',
            executor: 'http_request',
            method: 'POST',
            url: 'https://api.test.com',
            headers: [{ id: 'h1', key: '', value: 'ignored' }],
          })
        }
        data-testid="submit-api-invalid-headers-button"
      >
        Submit API Invalid Headers
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'API with Credential',
            executor: 'http_request',
            method: 'GET',
            url: 'https://api.test.com',
            credential_id: 'cred-123',
          })
        }
        data-testid="submit-api-credential-button"
      >
        Submit API with Credential
      </button>
      <button onClick={onCancel} data-testid="cancel-button">
        Cancel
      </button>
    </div>
  ),
}))

// Mock AAPJobTemplateForm
vi.mock('../step-forms/AAPJobTemplateForm', () => ({
  AAPJobTemplateForm: ({
    onSubmit,
    onCancel,
    submitButtonText,
    initialData,
  }: {
    onSubmit: (data: Record<string, unknown>) => void
    onCancel: () => void
    submitButtonText?: string
    onHeaderContentChange: (content: ReactNode | null) => void
    initialData?: Record<string, unknown>
  }) => (
    <div data-testid="aap-step-form" data-use-input-variables={String(initialData?.use_input_variables)}>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated AAP Task',
            job_template_id: 456,
            organization_name: initialData?.organization_name,
            job_template_name: initialData?.job_template_name,
            inventory_name: '789',
            extra_vars: '{"key": "value"}',
            limit: 'servers',
            tags: 'install',
            skip_tags: 'debug',
            verbosity: '3',
            use_input_variables: initialData?.use_input_variables === true,
          })
        }
        data-testid="aap-submit-button"
      >
        {submitButtonText ?? 'Add step'}
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated AAP Task',
            use_input_variables: true,
            organization_name: '',
            job_template_name: '',
          })
        }
        data-testid="aap-submit-input-vars-button"
      >
        Update with input variables
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated AAP Task',
            use_input_variables: false,
            organization_name: 'Default',
            job_template_name: 'Deploy App',
            job_template_id: undefined,
          })
        }
      >
        Disable input variables after re-enabling picker mode
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated AAP Task',
            use_input_variables: false,
            organization_name: '',
            job_template_name: '',
            job_template_id: undefined,
          })
        }
        data-testid="aap-submit-missing-template-button"
      >
        Submit without job template id or name
      </button>
      <button onClick={onCancel} data-testid="aap-cancel-button">
        Cancel
      </button>
    </div>
  ),
}))

// Mock AAPWorkflowTemplateForm
vi.mock('../step-forms/AAPWorkflowTemplateForm', () => ({
  AAPWorkflowTemplateForm: ({
    onSubmit,
    onCancel,
    submitButtonText,
    initialData,
  }: {
    onSubmit: (data: Record<string, unknown>) => void
    onCancel: () => void
    submitButtonText?: string
    onHeaderContentChange: (content: ReactNode | null) => void
    initialData?: Record<string, unknown>
  }) => (
    <div data-testid="aap-workflow-template-form" data-use-input-variables={String(initialData?.use_input_variables)}>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated Workflow Task',
            workflow_job_template_id: 789,
            inventory_name: 'Workflow Inventory',
            extra_vars: '{"workflow": "data"}',
          })
        }
        data-testid="workflow-submit-button"
      >
        {submitButtonText ?? 'Add step'}
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated Workflow Task',
            use_input_variables: false,
            organization_name: 'Default',
            workflow_job_template_name: 'Deploy Workflow',
            workflow_job_template_id: undefined,
          })
        }
      >
        Disable input variables after re-enabling picker mode
      </button>
      <button
        onClick={() =>
          onSubmit({
            name: 'Updated Workflow Task',
            use_input_variables: false,
            organization_name: '',
            workflow_job_template_name: '',
            workflow_job_template_id: undefined,
          })
        }
        data-testid="workflow-submit-missing-template-button"
      >
        Submit without workflow template id or name
      </button>
      <button onClick={onCancel} data-testid="workflow-cancel-button">
        Cancel
      </button>
    </div>
  ),
}))

// Mock AIAgentStepDetails
vi.mock('./AIAgentStepDetails', () => ({
  AIAgentStepDetails: ({
    taskData,
    nodeId,
    onClose,
  }: {
    taskData: Record<string, unknown>
    nodeId: string
    onClose: () => void
  }) => (
    <div data-testid="ai-agent-step-details">
      <div data-testid="agent-node-id">{nodeId}</div>
      <div data-testid="agent-task-name">{String(taskData.name)}</div>
      <button onClick={onClose} data-testid="agent-close-button">
        Close
      </button>
    </div>
  ),
}))

describe('TaskStepDetails Component', () => {
  const mockOnClose = vi.fn()
  const renderTaskStepDetails = (taskData: TaskActivity, nodeId: string) =>
    render(
      <TaskStepDetails taskData={taskData} nodeId={nodeId} onClose={mockOnClose} onHeaderContentChange={vi.fn()} />
    )

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(workflowStore.useWorkflowStore).mockImplementation((selector?: (state: WorkflowStore) => unknown) => {
      const store = {
        updateActivity: mockUpdateActivity,
      }
      return selector ? selector(store as unknown as WorkflowStore) : store
    })
    vi.mocked(workflowStore.useWorkflowStoreActions).mockImplementation(() => ({
      updateActivity: mockUpdateActivity,
      setWorkflow: vi.fn(),
      loadWorkflowWithEdges: vi.fn(),
      updateWorkflow: vi.fn(),
      markClean: vi.fn(),
      markDirty: vi.fn(),
      setEdges: vi.fn(),
      addTrigger: vi.fn(),
      removeTrigger: vi.fn(),
      updateTrigger: vi.fn(),
      addActivity: vi.fn(),
      removeActivity: vi.fn(),
      replaceActivity: vi.fn(),
      duplicateActivity: vi.fn(),
      updateSwitchActivity: vi.fn(),
      moveActivityBefore: vi.fn(),
      moveActivityAfter: vi.fn(),
      reorderActivitiesFromEdges: vi.fn(),
      batchRemoveNodesAndEdges: vi.fn(),
      batchAddActivitiesAndEdges: vi.fn(),
      updateNodePositions: vi.fn(),
      clearNodePositions: vi.fn(),
    }))
    vi.mocked(workflowStore.createAAPJobTemplateActivity).mockImplementation(mockCreateAAPJobTemplateActivity)
    vi.mocked(useAlerts).mockReturnValue({
      showSuccess: vi.fn(),
      showError: mockShowError,
      showAlert: vi.fn(),
      showWarning: vi.fn(),
      showInfo: vi.fn(),
      dismissAlert: vi.fn(),
      clearAllAlerts: vi.fn(),
    })
    // Setup mockCreateAAPJobTemplateActivity to return proper activity structure
    mockCreateAAPJobTemplateActivity.mockImplementation(
      (options: {
        id: string
        name: string
        jobTemplateId?: number
        config?: Record<string, unknown>
        settings?: unknown
      }) => ({
        type: 'aap_job_template' as const,
        id: options.id,
        name: options.name,
        parameters: {
          ...(options.jobTemplateId !== undefined && { job_template_id: options.jobTemplateId }),
          ...options.config,
        },
        ...(options.settings ? { settings: options.settings } : {}),
      })
    )
  })

  it('renders ActionStepForm for script task', () => {
    const taskData = {
      type: 'script_python' as const,
      id: 'task-1',
      name: 'Script Task',
      parameters: {
        code: 'print("hello")',
      },
    }

    renderTaskStepDetails(taskData, 'task-1')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('renders ActionStepForm for API task', () => {
    const taskData = {
      type: 'http_request' as const,
      id: 'task-2',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
      },
    }

    renderTaskStepDetails(taskData, 'task-2')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('renders AAPStepForm for aap_job_template task', () => {
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap',
      name: 'AAP Task',
      parameters: {
        job_template_id: 123,
        inventory_id: 456,
        extra_vars: { foo: 'bar' },
      },
    }

    renderTaskStepDetails(taskData, 'task-aap')

    expect(screen.getByTestId('aap-step-form')).toBeInTheDocument()
  })

  it('renders AAPStepForm with minimal config (only job_template_id)', () => {
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap-minimal',
      name: 'Minimal AAP Task',
      parameters: {
        job_template_id: 789,
      },
    }

    renderTaskStepDetails(taskData, 'task-aap-minimal')

    expect(screen.getByTestId('aap-step-form')).toBeInTheDocument()
  })

  it('renders AAPStepForm for expression mode config (job_template_name without job_template_id)', () => {
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap-expr',
      name: 'Expression AAP Task',
      parameters: {
        job_template_name: '${trigger.template}',
        organization_name: '${trigger.org}',
        credential_id: 'cred-abc',
      },
    }

    renderTaskStepDetails(taskData, 'task-aap-expr')

    expect(screen.getByTestId('aap-step-form')).toBeInTheDocument()
  })

  it('does not enable use_input_variables for a normally-selected template whose extra_vars contains a dragged expression', () => {
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap-dragged-var',
      name: 'AAP Task',
      parameters: {
        job_template_id: 123,
        organization_name: 'Default',
        job_template_name: 'Deploy App',
        extra_vars: { message: '${trigger.input_value}' },
      },
    }

    renderTaskStepDetails(taskData, 'task-aap-dragged-var')

    expect(screen.getByTestId('aap-step-form')).toHaveAttribute('data-use-input-variables', 'false')
  })

  it('submits dragged extra_vars with a selected template and omits input-variable mode', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap-dragged-var',
      name: 'AAP Task',
      parameters: {
        job_template_id: 123,
        organization_name: 'Default',
        job_template_name: 'Deploy App',
        extra_vars: { message: '${trigger.input_value}' },
      },
    }

    vi.mocked(workflowStore.createAAPJobTemplateActivity).mockImplementation(realCreateAAPJobTemplateActivity)
    renderTaskStepDetails(taskData, 'task-aap-dragged-var')

    await user.click(screen.getByTestId('aap-submit-button'))

    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    const [updatedNodeId, submittedActivity] = mockUpdateActivity.mock.calls[0] as [
      string,
      { parameters: Record<string, unknown> },
    ]
    expect(updatedNodeId).toBe('task-aap-dragged-var')
    expect(submittedActivity.parameters).toMatchObject({
      job_template_id: 456,
      extra_vars: { key: 'value' },
    })
    expect(submittedActivity.parameters).not.toHaveProperty('use_input_variables')
  })

  it('renders AIAgentNodeDetails for agentic task', () => {
    const taskData = {
      type: 'agentic' as const,
      id: 'task-agent',
      name: 'Task Agent',
      parameters: {
        model: 'claude-3-sonnet',
        prompt: 'Analyze the data',
        tool_selections: ['calculator', 'web_search'],
      },
    }

    renderTaskStepDetails(taskData, 'task-agent')

    expect(screen.getByTestId('ai-agent-step-details')).toBeInTheDocument()
    expect(screen.getByTestId('agent-node-id')).toHaveTextContent('task-agent')
    expect(screen.getByTestId('agent-task-name')).toHaveTextContent('Task Agent')
  })

  it('returns null for unsupported executor type', () => {
    const taskData = {
      type: 'unsupported' as never,
      id: 'task-3',
      name: 'Unsupported Task',
      parameters: {},
    }

    const { container } = renderTaskStepDetails(taskData, 'task-3')

    expect(container).toBeEmptyDOMElement()
  })

  it('calls updateActivity on successful form submission', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'script_python' as const,
      id: 'task-1',
      name: 'Original Task',
      parameters: {
        code: 'print("original")',
      },
    }

    renderTaskStepDetails(taskData, 'task-1')

    await user.click(screen.getByTestId('submit-button'))

    expect(mockUpdateActivity).toHaveBeenCalledWith('task-1', expect.objectContaining({ name: 'Updated Task' }))
  })

  it('updates an AAP job template with use_input_variables and no job template id', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap',
      name: 'AAP Task',
      parameters: {
        use_input_variables: true,
      },
    }

    renderTaskStepDetails(taskData, 'task-aap')

    await user.click(screen.getByTestId('aap-submit-input-vars-button'))

    expect(mockShowError).not.toHaveBeenCalled()
    expect(mockUpdateActivity).toHaveBeenCalledWith('task-aap', expect.objectContaining({ name: 'Updated AAP Task' }))
  })

  // Enabling "Use input variables" on a JT node and saving strips job_template_id
  // from the stored config (see buildExpressionModeActivity). Re-opening the node and disabling
  // the toggle again never restores job_template_id, so the save below should still succeed
  // (the JT must be referenced correctly) instead of failing with a "positive integer" error.
  it('updates an AAP job template when disabling use_input_variables after it was previously enabled', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap',
      name: 'AAP Task',
      parameters: {
        use_input_variables: true,
        organization_name: 'Default',
        job_template_name: 'Deploy App',
      },
    }

    vi.mocked(workflowStore.createAAPJobTemplateActivity).mockImplementation(realCreateAAPJobTemplateActivity)
    renderTaskStepDetails(taskData, 'task-aap')

    await user.click(screen.getByRole('button', { name: 'Disable input variables after re-enabling picker mode' }))

    expect(mockShowError).not.toHaveBeenCalled()
    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    const savedActivity = lastActivityUpdate()
    expect(savedActivity).toMatchObject({
      name: 'Updated AAP Task',
      parameters: {
        job_template_name: 'Deploy App',
        organization_name: 'Default',
      },
    })
    expect(savedActivity.parameters).not.toHaveProperty('job_template_id')
  })

  it('shows an error when neither job template id nor name is provided', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap',
      name: 'AAP Task',
      parameters: {
        job_template_id: 123,
      },
    }

    renderTaskStepDetails(taskData, 'task-aap')

    await user.click(screen.getByRole('button', { name: 'Submit without job template id or name' }))

    expect(mockUpdateActivity).not.toHaveBeenCalled()
    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Update failed',
      description: 'Job Template ID must be a valid positive integer',
    })
  })

  it('updates an AAP workflow template when disabling use_input_variables after it was previously enabled', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_workflow_job_template' as const,
      id: 'task-workflow',
      name: 'Workflow Task',
      parameters: {
        use_input_variables: true,
        organization_name: 'Default',
        workflow_job_template_name: 'Deploy Workflow',
      },
    }

    vi.spyOn(workflowStore, 'createAAPWorkflowTemplateActivity').mockImplementation(
      realCreateAAPWorkflowTemplateActivity
    )
    renderTaskStepDetails(taskData, 'task-workflow')

    await user.click(screen.getByRole('button', { name: 'Disable input variables after re-enabling picker mode' }))

    expect(mockShowError).not.toHaveBeenCalled()
    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    const savedWorkflowActivity = lastActivityUpdate()
    expect(savedWorkflowActivity).toMatchObject({
      name: 'Updated Workflow Task',
      parameters: {
        workflow_job_template_name: 'Deploy Workflow',
        organization_name: 'Default',
      },
    })
    expect(savedWorkflowActivity.parameters).not.toHaveProperty('workflow_job_template_id')
  })

  it('shows an error when neither workflow template id nor name is provided', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_workflow_job_template' as const,
      id: 'task-workflow',
      name: 'Workflow Task',
      parameters: {
        workflow_job_template_id: 123,
      },
    }

    renderTaskStepDetails(taskData, 'task-workflow')

    await user.click(screen.getByTestId('workflow-submit-missing-template-button'))

    expect(mockUpdateActivity).not.toHaveBeenCalled()
    expect(mockShowError).toHaveBeenCalledWith({
      title: 'Update failed',
      description: 'Workflow Template ID must be a valid positive integer',
    })
  })

  it('calls updateActivity on successful AAP form submission', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap',
      name: 'AAP Task',
      parameters: {
        job_template_id: 123,
        inventory_id: 456,
        job_credentials: [1, 2, 3],
        extra_vars: { env: 'prod' },
        limit: 'webservers',
        tags: 'deploy',
        skip_tags: 'testing',
        verbosity: 2 as const,
      },
    }

    renderTaskStepDetails(taskData, 'task-aap')

    await user.click(screen.getByTestId('aap-submit-button'))

    // AAP nodes use aap_job_template type directly in v2
    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    expect(lastActivityUpdateId()).toBe('task-aap')
    expect(lastActivityUpdate()).toMatchObject({ name: 'Updated AAP Task' })
    expect(lastActivityUpdate().parameters).toMatchObject({ job_template_id: 456 })
  })

  it('renders form with initial data', () => {
    const taskData = {
      type: 'script_python' as const,
      id: 'task-1',
      name: 'Task',
      parameters: {
        code: 'print("test")',
      },
    }

    renderTaskStepDetails(taskData, 'task-1')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('returns null for approval node (type approval)', () => {
    const taskData = {
      type: 'approval' as const,
      id: 'task-approval',
      name: 'Approval Task',
      parameters: {
        approver_timeout: 3600,
      },
    } as unknown as TaskActivity

    const { container } = renderTaskStepDetails(taskData, 'task-approval')

    expect(container).toBeEmptyDOMElement()
  })

  it('handles API form submission with headers and body', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
      },
    }

    renderTaskStepDetails(taskData, 'task-api')

    await user.click(screen.getByTestId('submit-api-button'))

    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    expect(lastActivityUpdateId()).toBe('task-api')
    expect(lastActivityUpdate()).toMatchObject({ name: 'Updated API Task' })
    expect(lastActivityUpdate().parameters).toMatchObject({
      method: 'POST',
      url: 'https://api.test.com',
      headers: { 'Content-Type': 'application/json' },
      body: { data: 'test' },
    })
  })

  it('loads stored headers into initial data for http_request', () => {
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api-headers',
      name: 'API With Headers',
      parameters: {
        method: 'POST' as const,
        url: 'https://api.example.com',
        headers: { Accept: 'application/json', 'X-Custom': 'value' },
      },
    }

    renderTaskStepDetails(taskData, 'task-api-headers')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('stores credential_id in snake_case in workflow config (AAP-73929)', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api-cred',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
      },
    }

    renderTaskStepDetails(taskData, 'task-api-cred')

    await user.click(screen.getByTestId('submit-api-credential-button'))

    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    expect(lastActivityUpdate().parameters).toMatchObject({ credential_id: 'cred-123' })
    // Must NOT use camelCase — backend looks for credential_id
    expect(lastActivityUpdate().parameters).not.toHaveProperty('credentialId')
  })

  it('preserves query_params when updating http_request step details', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api-query',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
        query_params: { page: '1', limit: '10' },
      },
    }

    renderTaskStepDetails(taskData, 'task-api-query')

    await user.click(screen.getByTestId('submit-api-credential-button'))

    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    expect(lastActivityUpdateId()).toBe('task-api-query')
    expect(lastActivityUpdate().parameters).toMatchObject({
      query_params: { page: '1', limit: '10' },
      credential_id: 'cred-123',
    })
  })

  it('handles API form submission with plain text body', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
      },
    }

    renderTaskStepDetails(taskData, 'task-api')

    await user.click(screen.getByTestId('submit-api-plain-body-button'))

    expect(mockUpdateActivity).toHaveBeenCalledTimes(1)
    expect(lastActivityUpdate().parameters).toMatchObject({ body: 'plain text body' })
  })

  it('renders API task with inputs/parameters', () => {
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api-params',
      name: 'API Task with Params',
      parameters: {
        method: 'POST' as const,
        url: 'https://api.example.com',
      },
      inputs: {
        userId: '{{user.id}}',
        timestamp: '{{now}}',
      },
    }

    renderTaskStepDetails(taskData, 'task-api-params')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('renders API task with string body in config', () => {
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api-string-body',
      name: 'API Task with String Body',
      parameters: {
        method: 'POST' as const,
        url: 'https://api.example.com',
        body: 'raw string body',
      },
    }

    renderTaskStepDetails(taskData, 'task-api-string-body')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('shows error when updateActivity throws', async () => {
    const user = userEvent.setup()
    mockUpdateActivity.mockImplementationOnce(() => {
      throw new Error('The update failed')
    })
    const taskData = {
      type: 'script_python' as const,
      id: 'task-1',
      name: 'Task',
      parameters: {
        code: 'print("test")',
      },
    }

    renderTaskStepDetails(taskData, 'task-1')

    await user.click(screen.getByTestId('submit-button'))

    expect(mockShowError).toHaveBeenCalledWith({ title: 'Update failed', description: 'The update failed' })
  })

  it('shows error when updateActivity throws during API form submission', async () => {
    const user = userEvent.setup()
    mockUpdateActivity.mockImplementationOnce(() => {
      throw new Error('The update failed')
    })
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api',
      name: 'API Task',
      parameters: {
        url: 'https://api.test.com',
        method: 'GET' as const,
      },
    }

    renderTaskStepDetails(taskData, 'task-api')

    await user.click(screen.getByTestId('submit-api-button'))

    expect(mockShowError).toHaveBeenCalledWith({ title: 'Update failed', description: 'The update failed' })
  })

  it('skips header entries with empty keys when submitting', async () => {
    const user = userEvent.setup()
    const taskData = {
      type: 'http_request' as const,
      id: 'task-api',
      name: 'API Task',
      parameters: {
        method: 'GET' as const,
        url: 'https://api.example.com',
      },
    }

    renderTaskStepDetails(taskData, 'task-api')

    await user.click(screen.getByTestId('submit-api-invalid-headers-button'))

    // Empty-key entries are silently skipped, activity still updates
    expect(mockUpdateActivity).toHaveBeenCalled()
    const updatedActivity = mockUpdateActivity.mock.calls[0][1] as { parameters: { headers?: unknown } }
    expect(updatedActivity.parameters.headers).toBeUndefined()
  })

  it('renders AAPWorkflowTemplateForm for aap_workflow_job_template task', () => {
    const taskData = {
      type: 'aap_workflow_job_template' as const,
      id: 'task-workflow',
      name: 'Workflow Task',
      parameters: {
        workflow_job_template_id: 123,
        inventory_id: 456,
        extra_vars: { env: 'production' },
      },
    }

    renderTaskStepDetails(taskData, 'task-workflow')

    expect(screen.getByTestId('aap-workflow-template-form')).toBeInTheDocument()
  })

  it('renders AAPWorkflowTemplateForm for expression mode workflow config', () => {
    const taskData = {
      type: 'aap_workflow_job_template' as const,
      id: 'task-workflow-expr',
      name: 'Expression Workflow Task',
      parameters: {
        workflow_job_template_name: '${trigger.workflow}',
        organization_name: '${trigger.org}',
        credential_id: 'cred-xyz',
      },
    }

    renderTaskStepDetails(taskData, 'task-workflow-expr')

    expect(screen.getByTestId('aap-workflow-template-form')).toBeInTheDocument()
  })

  it('handles undefined config gracefully', () => {
    const taskData = {
      type: 'script_python' as const,
      id: 'task-no-config',
      name: 'Task without config',
      // config is undefined
    } as TaskActivity

    renderTaskStepDetails(taskData, 'task-no-config')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
  })

  it('loads Bash script settings and backend-specific parameters', () => {
    const taskData = {
      type: 'script_bash' as const,
      id: 'task-script-settings',
      name: 'Bash Script',
      parameters: {
        code: 'echo test',
        execution_profile: { type: 'execution_target' as const, execution_target_id: 'target-1' },
        credential_bindings: [{ credential_recipe_id: 'registry/pull', credential_ref: 'credential-1' }],
      },
    }

    renderTaskStepDetails(taskData, 'task-script-settings')

    expect(screen.getByTestId('action-step-form')).toBeInTheDocument()
    expect(screen.getByTestId('action-initial-data')).toHaveTextContent('"executor":"script_bash"')
    expect(screen.getByTestId('action-initial-data')).toHaveTextContent('"code":"echo test"')
    expect(screen.getByTestId('action-initial-data').textContent).not.toContain('language')
  })

  it('handles AAP task with camelCase legacy fields', () => {
    const taskData = {
      type: 'aap_job_template' as const,
      id: 'task-aap-legacy',
      name: 'Legacy AAP Task',
      parameters: {
        jobTemplateId: 999,
        organizationId: 111,
        organization: 'Legacy Org',
        inventoryName: 'Legacy Inventory',
        extraVars: { legacy: true },
      },
    }

    renderTaskStepDetails(taskData, 'task-aap-legacy')

    expect(screen.getByTestId('aap-step-form')).toBeInTheDocument()
  })
})
