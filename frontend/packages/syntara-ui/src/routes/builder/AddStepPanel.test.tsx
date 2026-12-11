import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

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

const mockStepTypes = [
  {
    id: 'action',
    label: 'Action',
    icon: () => <div>ActionIcon</div>,
    category: 'action',
    description: 'Execute scripts or make API calls',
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
      },
      {
        id: 'action-api',
        label: 'REST API',
        icon: () => <div>ApiIcon</div>,
      },
    ],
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
    selectionTitle: 'Select a trigger step',
    subtypes: [
      {
        id: 'trigger-manual',
        label: 'Manual',
        icon: () => <div>ManualIcon</div>,
      },
    ],
  },
]

async function typeSearch(user: ReturnType<typeof userEvent.setup>, value: string) {
  const search = screen.getByRole('textbox', { name: 'Search steps' })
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
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    expect(screen.getByText('Add step')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Close add step panel/i })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toBeInTheDocument()
  })

  it('calls onSelectStep when a leaf step type is selected', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await user.click(screen.getByRole('button', { name: 'Task Agent' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('agent', null)
  })

  it('shows subtypes and calls onSelectStep with subtype', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await user.click(screen.getByRole('button', { name: 'Action' }))
    await user.click(screen.getByRole('button', { name: 'Python Script' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
  })

  it('shows back button for subtype list and returns to main list', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await user.click(screen.getByRole('button', { name: 'Action' }))

    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Back/i }))

    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('filters to trigger types when the canvas has no workflow steps yet', () => {
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} hasNoWorkflowSteps />)

    expect(screen.getByRole('button', { name: 'Manual' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Action' })).not.toBeInTheDocument()
  })

  it('hides close and back buttons when the canvas has no workflow steps yet', () => {
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} hasNoWorkflowSteps />)

    expect(screen.queryByRole('button', { name: /Close add step panel/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Back/i })).not.toBeInTheDocument()
  })

  it('filters out triggers when adding from edge', () => {
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} sourceNodeId="node-123" />)

    expect(screen.queryByRole('button', { name: 'Triggers' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('filters out triggers when replacing a generic step', () => {
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} replacementNodeId="node-456" />)

    expect(screen.queryByRole('button', { name: 'Triggers' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
  })

  it('finds nested steps from the root search without drilling in', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'python')

    expect(screen.getByRole('button', { name: 'Action › Python Script' })).toBeInTheDocument()
    expect(screen.getByText('Action › Python Script')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Task Agent' })).not.toBeInTheDocument()
  })

  it('matches step type names case-insensitively', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'ACTION')

    expect(screen.getByRole('button', { name: /^Action$/ })).toBeInTheDocument()
  })

  it('returns matches after typing a single letter', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'p')

    expect(screen.getByRole('button', { name: 'Action › Python Script' })).toBeInTheDocument()
  })

  it('tolerates minor typos in search', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'pythn')

    expect(screen.getByRole('button', { name: 'Action › Python Script' })).toBeInTheDocument()
  })

  it('adds a leaf action directly from search results', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'python')
    await user.click(screen.getByRole('button', { name: 'Action › Python Script' }))

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
  })

  it('adds a search result when Enter is pressed on a match', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'python')
    screen.getByRole('button', { name: 'Action › Python Script' }).focus()
    await user.keyboard('{Enter}')

    expect(mockOnSelectStep).toHaveBeenCalledWith('action', 'action-python')
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
  })

  it('continues browsing when a category result is selected from search', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'Action')
    await user.click(screen.getByRole('button', { name: /^Action$/ }))

    expect(mockOnSelectStep).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Python Script' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
    expect(screen.getByRole('button', { name: /Back/i })).toBeInTheDocument()
  })

  it('restores the current panel level after clearing search', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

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
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    await typeSearch(user, 'qxv9m2plk')

    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))

    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search steps' })).toHaveValue('')
  })

  it('keeps edge-add trigger filtering while searching', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} sourceNodeId="node-123" />)

    await typeSearch(user, 'manual')

    expect(screen.queryByRole('button', { name: /Manual/i })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
  })

  it('has no accessibility violations in the default and search states', async () => {
    const user = userEvent.setup()
    const { container } = render(<AddStepPanel onClose={mockOnClose} onSelectStep={mockOnSelectStep} />)

    expect(await axe(container)).toHaveNoViolations()

    await typeSearch(user, 'python')
    expect(screen.getByRole('button', { name: 'Action › Python Script' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()

    await typeSearch(user, 'qxv9m2plk')
    expect(within(container).getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
