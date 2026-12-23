import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { RegistryStepId } from '../../constants/registryStepIds'

import { AddStepPanel, AddStepPanelHeader } from './AddStepPanel'

const { mockStepRegistryGetAll, mockStepRegistryGet } = vi.hoisted(() => ({
  mockStepRegistryGetAll: vi.fn(),
  mockStepRegistryGet: vi.fn(),
}))

vi.mock('./registry/StepRegistry', () => ({
  StepRegistry: {
    getAll: mockStepRegistryGetAll,
    get: mockStepRegistryGet,
  },
}))

// Step-type gating is covered by AddStepPanel.stepTypeGating.test.tsx. The verdict
// map stays empty so unreported kinds stay allowed. Renders pass a project id so a
// missing project does not fail the palette closed.
vi.mock('../../hooks/useStepTypesQuery', () => ({
  useStepTypesQuery: () => ({
    query: { isPending: false },
    nodeKinds: [],
    nodeKindByKind: new Map(),
    isLoading: false,
    isUnavailable: false,
  }),
}))

const mockStepTypes = [
  {
    id: 'action',
    label: 'Action',
    icon: () => <div>ActionIcon</div>,
    category: 'action',
    description: 'Execute scripts or make API calls',
    keywords: ['script', 'api', 'http', 'python', 'bash', 'rest'],
    order: 30,
    formComponent: () => null,
    onSubmit: vi.fn(),
    selectionTitle: 'Select an action step',
    subtypes: [
      {
        id: 'action-python',
        label: 'Python Script',
        icon: () => <div>PythonIcon</div>,
        description: 'Run a Python script',
        keywords: ['python', 'py', 'script'],
      },
      {
        id: 'action-api',
        label: 'REST API',
        icon: () => <div>ApiIcon</div>,
        keywords: ['rest', 'api', 'http'],
      },
    ],
  },
  {
    id: 'aap',
    label: 'AAP Execution',
    icon: () => <div>AapIcon</div>,
    category: 'action',
    description: 'Execute AAP jobs',
    keywords: ['ansible', 'aap'],
    order: 40,
    formComponent: () => null,
    onSubmit: vi.fn(),
    selectionTitle: 'Select an AAP execution step type',
    subtypes: [
      {
        id: 'aap-job',
        label: 'Launch AAP job template',
        icon: () => <div>AapJobIcon</div>,
        keywords: ['ansible', 'aap', 'job', 'template'],
      },
      {
        id: 'aap-workflow',
        label: 'Launch AAP workflow template',
        icon: () => <div>AapWorkflowIcon</div>,
        keywords: ['ansible', 'aap', 'workflow', 'template'],
      },
    ],
  },
  {
    id: 'approval',
    label: 'Approval',
    icon: () => <div>ApprovalIcon</div>,
    category: 'logic',
    description: 'Wait for approval',
    keywords: ['approve', 'review', 'gate'],
    order: 50,
    formComponent: () => null,
    onSubmit: vi.fn(),
  },
  {
    id: 'agent',
    label: 'Task Agent',
    icon: () => <div>AgentIcon</div>,
    category: 'action',
    description: 'Run an AI agent',
    order: 20,
    formComponent: () => null,
    onSubmit: vi.fn(),
  },
  {
    id: 'trigger',
    label: 'Triggers',
    icon: () => <div>TriggerIcon</div>,
    category: 'trigger',
    description: 'Start the workflow',
    order: 10,
    formComponent: () => null,
    onSubmit: vi.fn(),
    selectionTitle: 'Select a trigger step type',
    keywords: ['start', 'begin', 'manual', 'schedule'],
    subtypes: [
      {
        id: RegistryStepId.TRIGGER_MANUAL,
        label: 'Manual',
        icon: () => <div>ManualIcon</div>,
        keywords: ['manual', 'start'],
      },
      {
        id: 'trigger-schedule',
        label: 'Schedule trigger',
        icon: () => <div>ScheduleIcon</div>,
        keywords: ['schedule', 'cron'],
      },
    ],
  },
]

async function typeSearch(user: ReturnType<typeof userEvent.setup>, value: string, searchName = 'Search steps') {
  const search = screen.getByRole('textbox', { name: searchName })
  await user.clear(search)
  if (value) {
    await user.type(search, value)
  }
}

describe('AddStepPanelHeader', () => {
  const mockOnBack = vi.fn()
  const mockOnClose = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the panel title', () => {
    render(
      <AddStepPanelHeader
        panelTitle="Add step"
        isShowingSubtypeList={false}
        hasNoWorkflowSteps={false}
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    expect(screen.getByText('Add step')).toBeInTheDocument()
  })

  it('shows back button when showing subtypes and not hasNoWorkflowSteps', () => {
    render(
      <AddStepPanelHeader
        panelTitle="Select a step"
        isShowingSubtypeList
        hasNoWorkflowSteps={false}
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument()
  })

  it('does not show back button when hasNoWorkflowSteps', () => {
    render(
      <AddStepPanelHeader
        panelTitle="Select a step"
        isShowingSubtypeList
        hasNoWorkflowSteps
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    expect(screen.queryByRole('button', { name: /Back/i })).not.toBeInTheDocument()
  })

  it('shows close button when not hasNoWorkflowSteps', () => {
    render(
      <AddStepPanelHeader
        panelTitle="Add step"
        isShowingSubtypeList={false}
        hasNoWorkflowSteps={false}
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    expect(screen.getByRole('button', { name: /Close add step panel/i })).toBeInTheDocument()
  })

  it('hides close button when hasNoWorkflowSteps', () => {
    render(
      <AddStepPanelHeader
        panelTitle="Add step"
        isShowingSubtypeList={false}
        hasNoWorkflowSteps
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    expect(screen.queryByRole('button', { name: /Close add step panel/i })).not.toBeInTheDocument()
  })

  it('calls onBack when back button is clicked', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanelHeader
        panelTitle="Select a step"
        isShowingSubtypeList
        hasNoWorkflowSteps={false}
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    await user.click(screen.getByRole('button', { name: /Back/i }))

    expect(mockOnBack).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when close button is clicked', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanelHeader
        panelTitle="Add step"
        isShowingSubtypeList={false}
        hasNoWorkflowSteps={false}
        onBack={mockOnBack}
        onClose={mockOnClose}
      />
    )

    await user.click(screen.getByRole('button', { name: /Close add step panel/i }))

    expect(mockOnClose).toHaveBeenCalledTimes(1)
  })
})

describe('AddStepPanel Component', () => {
  const mockOnClose = vi.fn()
  const mockOnSelectStep = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockStepRegistryGetAll.mockReturnValue(mockStepTypes)
    mockStepRegistryGet.mockImplementation(
      (id: string) => mockStepTypes.find((stepType) => stepType.id === id) as never
    )
  })

  it('renders the panel with title and close button', () => {
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    expect(screen.getByText('Add step')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Close add step panel/i })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toBeInTheDocument()
  })

  it('calls onSelectStep when a leaf step type is selected', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await user.click(screen.getByRole('button', { name: 'Task Agent' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('agent', null)
  })

  it('shows subtypes and calls onSelectStep with subtype', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    await user.click(screen.getByRole('button', { name: 'Python Script' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
  })

  it('shows back button for subtype list and returns to main list', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await user.click(screen.getByRole('button', { name: 'Action' }))

    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Back/i }))

    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('filters to trigger types when the canvas has no workflow steps yet', () => {
    render(
      <AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" hasNoWorkflowSteps />
    )

    expect(screen.getByRole('button', { name: 'Manual' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Action' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search trigger steps' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Select a trigger step type' })).toBeInTheDocument()
  })

  it('keeps the trigger selection heading while searching on a blank workflow', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" hasNoWorkflowSteps />
    )

    await typeSearch(user, 'schedule', 'Search trigger steps')

    expect(screen.getByRole('heading', { name: 'Select a trigger step type' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Add step' })).not.toBeInTheDocument()
  })

  it('hides close and back buttons when the canvas has no workflow steps yet', () => {
    render(
      <AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" hasNoWorkflowSteps />
    )

    expect(screen.queryByRole('button', { name: /Close add step panel/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Back/i })).not.toBeInTheDocument()
  })

  it('filters out triggers when adding from edge', () => {
    render(
      <AddStepPanel
        onClose={mockOnClose}
        onSelectStep={mockOnSelectStep}
        projectId="project-1"
        sourceNodeId="node-123"
      />
    )

    expect(screen.queryByRole('button', { name: 'Triggers' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('filters out triggers when replacing a generic step', () => {
    render(
      <AddStepPanel
        onClose={mockOnClose}
        onSelectStep={mockOnSelectStep}
        projectId="project-1"
        replacementNodeId="node-456"
      />
    )

    expect(screen.queryByRole('button', { name: 'Triggers' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('finds nested steps from the root search without drilling in', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')

    expect(screen.getByRole('heading', { name: 'Action' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(screen.getByText('Run a Python script')).toBeInTheDocument()
    expect(screen.queryByText('Action › Python Script')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Task Agent' })).not.toBeInTheDocument()
  })

  it('matches step type names case-insensitively', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'ACTION')

    expect(screen.getByRole('heading', { name: 'Action' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
  })

  it('returns matches after typing a single letter', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'p')

    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
  })

  it('tolerates minor typos in search', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'pythn')

    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(screen.getByText('Run a Python script')).toBeInTheDocument()
  })

  it('matches aliases and category-plus-name queries', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'http')
    expect(screen.getByRole('button', { name: 'REST API' })).toBeInTheDocument()

    await typeSearch(user, 'action python')
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'REST API' })).not.toBeInTheDocument()
  })

  it('keeps short queries like api from matching unrelated steps', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'api')

    expect(screen.getByRole('button', { name: 'REST API' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approval' })).not.toBeInTheDocument()
  })

  it('groups category matches as a heading with indented step cards', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'aap')

    expect(screen.getByRole('heading', { name: 'AAP Execution' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Launch AAP job template' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Launch AAP workflow template' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^AAP Execution$/ })).not.toBeInTheDocument()
  })

  it('announces the number of matching steps for screen readers after typing settles', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('1 matching step for python')
    })

    await typeSearch(user, 'agent')
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('1 matching step for agent')
    })

    await typeSearch(user, 'qxv9m2plk')
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('No matching steps for qxv9m2plk')
    })
  })

  it('clears the live region immediately when search is cleared', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('1 matching step for python')
    })

    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(screen.getByRole('status')).toHaveTextContent('')
  })

  it('associates result descriptions with the result button', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')
    const result = screen.getByRole('button', { name: 'Python Script' })
    expect(result).toHaveAttribute('aria-describedby', expect.stringContaining('step-type-secondary-action-python'))
    expect(result).toHaveAttribute('aria-describedby', expect.stringContaining('add-step-group-action'))
  })

  it('expands category-wide aliases into a static heading with step cards', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'begin')

    expect(screen.getByRole('heading', { name: 'Triggers' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manual' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Schedule trigger' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Triggers$/ })).not.toBeInTheDocument()
  })

  it('selects expanded category children from a category-wide alias', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'begin')
    await user.click(screen.getByRole('button', { name: 'Manual' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('trigger', RegistryStepId.TRIGGER_MANUAL)
  })

  it('selects an expanded category child with Enter', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'begin')
    screen.getByRole('button', { name: 'Schedule trigger' }).focus()
    await user.keyboard('{Enter}')

    expect(mockOnSelectStep).toHaveBeenCalledWith('trigger', 'trigger-schedule')
  })

  it('selects expanded trigger cards on a blank workflow', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" hasNoWorkflowSteps />
    )

    await typeSearch(user, 'begin', 'Search trigger steps')
    await user.click(screen.getByRole('button', { name: 'Manual' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('trigger', RegistryStepId.TRIGGER_MANUAL)
  })

  it('excludes triggers from connected add even for category-wide aliases', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanel
        onClose={mockOnClose}
        onSelectStep={mockOnSelectStep}
        projectId="project-1"
        sourceNodeId="node-123"
      />
    )

    await typeSearch(user, 'begin')

    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Manual' })).not.toBeInTheDocument()
  })

  it('does not match unsupported javascript alias', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'javascript')

    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Python Script' })).not.toBeInTheDocument()
  })

  it('adds a leaf action directly from search results', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')
    await user.click(screen.getByRole('button', { name: 'Python Script' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
  })

  it('adds a search result when Enter is pressed on a match', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'python')
    screen.getByRole('button', { name: 'Python Script' }).focus()
    await user.keyboard('{Enter}')

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
  })

  it('adds a leaf step directly when a standalone search result is selected', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'agent')
    await user.click(screen.getByRole('button', { name: 'Task Agent' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('agent', null)
  })

  it('moves focus to the subtype heading and restores it to search on Back', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.getByTestId('add-step-panel-title')).toHaveFocus()
    expect(screen.getByRole('heading', { name: 'Select an action step' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Back/i }))
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveFocus()
  })

  it('restores the current panel level after clearing search', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()

    await typeSearch(user, 'agent')
    expect(screen.getByRole('button', { name: 'Task Agent' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Python Script' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reset' }))

    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument()
  })

  it('shows an empty state with a clear action when nothing matches', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'qxv9m2plk')

    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))

    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
    const search = screen.getByRole('textbox', { name: 'Search steps' })
    expect(search).toHaveValue('')
    expect(search).toHaveFocus()
  })

  it('returns focus to search when Clear search is activated with the keyboard', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />)

    await typeSearch(user, 'qxv9m2plk')
    screen.getByRole('button', { name: 'Clear search' }).focus()
    await user.keyboard('{Enter}')

    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveFocus()
  })

  it('keeps edge-add trigger filtering while searching', async () => {
    const user = userEvent.setup()
    render(
      <AddStepPanel
        onClose={mockOnClose}
        onSelectStep={mockOnSelectStep}
        projectId="project-1"
        sourceNodeId="node-123"
      />
    )

    await typeSearch(user, 'manual')

    expect(screen.queryByRole('button', { name: /Manual/i })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
  })

  it('has no accessibility violations in the default and search states', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} projectId="project-1" />
    )

    expect(await axe(container)).toHaveNoViolations()

    await typeSearch(user, 'python')
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()

    await typeSearch(user, 'qxv9m2plk')
    expect(within(container).getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
