import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { RegistryStepId } from '../../constants/registryStepIds'
import type { NodeKind } from '../../hooks/useStepTypesQuery'

import { AddStepPanel } from './AddStepPanel'
import { STEP_TYPE_NO_PROJECT_TOOLTIP, STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP } from './stepTypePaletteGating'

const { mockStepRegistryGetAll, mockStepRegistryGet, mockNodeKindByKind, mockIsUnavailable, mockIsLoading } =
  vi.hoisted(() => ({
    mockStepRegistryGetAll: vi.fn(),
    mockStepRegistryGet: vi.fn(),
    mockNodeKindByKind: { current: new Map<string, unknown>() },
    mockIsUnavailable: { current: false },
    mockIsLoading: { current: false },
  }))

vi.mock('./registry/StepRegistry', () => ({
  StepRegistry: {
    getAll: mockStepRegistryGetAll,
    get: mockStepRegistryGet,
  },
}))

vi.mock('../../hooks/useStepTypesQuery', () => ({
  useStepTypesQuery: () => ({
    query: { isPending: false },
    nodeKinds: [],
    nodeKindByKind: mockNodeKindByKind.current,
    isUnavailable: mockIsUnavailable.current,
    isLoading: mockIsLoading.current,
  }),
}))

function kind(overrides: Partial<NodeKind> & { kind: string }): NodeKind {
  return {
    category: 'action',
    can_write: true,
    blocked_by: null,
    ...overrides,
  }
}

function setNodeKinds(...kinds: NodeKind[]) {
  mockNodeKindByKind.current = new Map(kinds.map((entry) => [entry.kind, entry]))
}

/** The search field has its own status live region; this is the switch announcement. */
function restrictedStepsStatus() {
  return within(screen.getByRole('group', { name: 'Restricted steps' })).getByRole('status')
}

const scriptDeny = {
  kind: 'script_bash',
  label: 'Script',
  is_project_scoped: true,
} as const
const projectDenialMessage = "Your assigned policies don't allow you to write one or more steps in this project."
const denialMessage = "Your assigned policies don't allow you to write one or more steps."

const scriptEntry = {
  id: 'script_bash',
  label: 'Script',
  icon: () => <div>ScriptIcon</div>,
  category: 'task',
  order: 10,
  formComponent: () => null,
  onSubmit: vi.fn(),
}

const apiEntry = {
  id: 'http_request',
  label: 'REST API',
  icon: () => <div>ApiIcon</div>,
  category: 'task',
  order: 20,
  formComponent: () => null,
  onSubmit: vi.fn(),
}

const agentEntry = {
  id: 'agentic',
  label: 'Task Agent',
  icon: () => <div>AgentIcon</div>,
  category: 'task',
  order: 30,
  formComponent: () => null,
  onSubmit: vi.fn(),
}

describe('AddStepPanel step-type gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStepRegistryGetAll.mockReturnValue([scriptEntry, apiEntry, agentEntry])
    mockStepRegistryGet.mockImplementation((id: string) =>
      [scriptEntry, apiEntry, agentEntry].find((entry) => entry.id === id)
    )
    mockIsUnavailable.current = false
    mockIsLoading.current = false
    setNodeKinds(kind({ kind: 'script_bash' }), kind({ kind: 'http_request' }), kind({ kind: 'agentic' }))
  })

  it('lists every kind the caller may write', () => {
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.getByRole('button', { name: 'Script' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'REST API' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Task Agent' })).toBeInTheDocument()
  })

  it('hides a blocked kind from the palette by default', () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.queryByRole('button', { name: 'Script' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'REST API' })).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('switch', { name: 'Show restricted steps' })).not.toBeChecked()
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('1 restricted step type is hidden.')
  })

  it('announces the revealed step type and keeps focus on the switch', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)
    const toggle = screen.getByRole('switch', { name: 'Show restricted steps' })
    const status = restrictedStepsStatus()
    expect(status).toBeEmptyDOMElement()

    // Close, search, then the restricted-steps switch.
    await user.tab()
    await user.tab()
    await user.tab()
    expect(toggle).toHaveFocus()
    await user.keyboard(' ')

    expect(toggle).toHaveFocus()
    expect(status).toHaveTextContent('1 restricted step type is now shown.')
    const script = screen.getByRole('button', { name: 'Script' })
    expect(script).toHaveAttribute('aria-disabled', 'true')
    expect(within(script).getByTestId('step-type-lock-icon')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'REST API' })).not.toHaveAttribute('aria-disabled')
    expect(within(screen.getByRole('button', { name: 'REST API' })).queryByTestId('step-type-lock-icon')).toBeNull()
    expect(screen.queryByTestId('add-step-hidden-count')).not.toBeInTheDocument()

    await user.keyboard(' ')
    expect(status).toBeEmptyDOMElement()
    expect(screen.queryByRole('button', { name: 'Script' })).not.toBeInTheDocument()
  })

  it('does not show the switch when nothing is blocked', () => {
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('add-step-hidden-count')).not.toBeInTheDocument()
  })

  it('does not add a step when a revealed blocked palette entry is activated', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )
    const onSelectStep = vi.fn()
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId="project-1" />)
    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))
    await user.click(screen.getByRole('button', { name: 'Script' }))

    expect(onSelectStep).not.toHaveBeenCalled()
  })

  it('still adds a step for an allowed palette entry', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )
    const onSelectStep = vi.fn()
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId="project-1" />)
    await user.click(screen.getByRole('button', { name: 'REST API' }))

    expect(onSelectStep).toHaveBeenCalledWith('http_request', null)
  })

  it('explains the block in a tooltip naming the step type on hover', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)
    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))
    await user.hover(screen.getByRole('button', { name: 'Script' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(projectDenialMessage)
  })

  it('points at the switch when every entry in the list is blocked', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request', can_write: false, blocked_by: { ...scriptDeny, kind: 'http_request' } }),
      kind({ kind: 'agentic', can_write: false, blocked_by: { ...scriptDeny, kind: 'agentic' } })
    )
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.queryAllByRole('button', { name: /Script|REST API|Task Agent/ })).toHaveLength(0)
    expect(screen.getByTestId('add-step-all-restricted')).toHaveTextContent('Show restricted steps')
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('3 restricted step types are hidden.')

    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))

    expect(screen.queryByTestId('add-step-all-restricted')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Task Agent' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('disables every entry instead of claiming everything is allowed when the endpoint fails', async () => {
    mockIsUnavailable.current = true
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    // Failing closed keeps every entry listed (disabled) rather than an empty palette.
    expect(screen.getByRole('button', { name: 'Script' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'REST API' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Task Agent' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    expect(screen.getByTestId('add-step-permissions-unavailable')).toHaveTextContent(
      STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP
    )

    await user.hover(screen.getByRole('button', { name: 'Script' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP)
  })

  it('fails closed when no project is selected instead of allowing everything', async () => {
    // With no project the real hook is disabled and returns an empty registry.
    mockNodeKindByKind.current = new Map()
    const onSelectStep = vi.fn()
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId={null} />)

    for (const name of ['Script', 'REST API', 'Task Agent']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
    }
    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    expect(screen.getByTestId('add-step-permissions-unavailable')).toHaveTextContent(STEP_TYPE_NO_PROJECT_TOOLTIP)

    await user.click(screen.getByRole('button', { name: 'REST API' }))
    expect(onSelectStep).not.toHaveBeenCalled()

    await user.hover(screen.getByRole('button', { name: 'Script' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent(STEP_TYPE_NO_PROJECT_TOOLTIP)
  })

  it('fails closed when the project id is omitted', () => {
    mockNodeKindByKind.current = new Map()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Script' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('shows a loading state instead of disabling every entry while verdicts load', () => {
    mockIsLoading.current = true

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.getByText('Checking step permissions…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Script' })).not.toBeInTheDocument()
  })

  it('uses the same tooltip for a missing allow as for an explicit deny', async () => {
    setNodeKinds(
      kind({ kind: 'script_bash', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)
    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))
    await user.hover(screen.getByRole('button', { name: 'Script' }))

    expect(await screen.findByRole('tooltip')).toHaveTextContent(projectDenialMessage)
  })
})

describe('AddStepPanel step-type gating for container entries', () => {
  const actionEntry = {
    ...apiEntry,
    id: RegistryStepId.ACTION,
    label: 'Action',
    selectionTitle: 'Select an action step',
    subtypes: [scriptEntry, apiEntry],
  }
  const aapEntry = {
    ...apiEntry,
    id: RegistryStepId.AAP_EXECUTION,
    label: 'AAP Execution',
    selectionTitle: 'Select an AAP execution step',
    subtypes: [
      {
        ...apiEntry,
        id: RegistryStepId.AAP_JOB_TEMPLATE,
        label: 'Launch AAP job template',
        permissionLabel: 'AAP Job Template',
      },
      {
        ...apiEntry,
        id: RegistryStepId.AAP_WORKFLOW_TEMPLATE,
        label: 'Launch AAP workflow template',
        permissionLabel: 'AAP Workflow Template',
      },
    ],
  }
  const palette = [actionEntry, aapEntry]

  beforeEach(() => {
    vi.clearAllMocks()
    mockStepRegistryGetAll.mockReturnValue(palette)
    mockStepRegistryGet.mockImplementation((id: string) => palette.find((entry) => entry.id === id))
    mockIsUnavailable.current = false
    mockIsLoading.current = false
    setNodeKinds(
      kind({ kind: scriptEntry.id }),
      kind({ kind: apiEntry.id }),
      ...aapEntry.subtypes.map(({ id }) => kind({ kind: id }))
    )
  })

  it('counts a Script restriction in the palette and Action, and keeps the switch setting across categories', async () => {
    setNodeKinds(
      kind({ kind: scriptEntry.id, can_write: false, blocked_by: scriptDeny }),
      kind({ kind: apiEntry.id }),
      ...aapEntry.subtypes.map(({ id }) => kind({ kind: id }))
    )
    const onSelectStep = vi.fn()
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId="project-1" />)

    expect(screen.getByRole('switch', { name: 'Show restricted steps' })).not.toBeChecked()
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('1 restricted step type is hidden.')
    await user.click(screen.getByRole('button', { name: 'Action' }))

    expect(screen.getByRole('button', { name: 'REST API' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Script' })).not.toBeInTheDocument()
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('1 restricted step type is hidden.')

    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('switch', { name: 'Show restricted steps' })).toBeChecked()
    expect(restrictedStepsStatus()).toBeEmptyDOMElement()
    expect(screen.queryByTestId('add-step-hidden-count')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'AAP Execution' }))
    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.getByRole('switch', { name: 'Show restricted steps' })).toBeChecked()

    const script = screen.getByRole('button', { name: 'Script' })
    expect(script).toHaveAttribute('aria-disabled', 'true')
    expect(within(script).getByTestId('step-type-lock-icon')).toBeInTheDocument()
    await user.click(script)
    expect(onSelectStep).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'REST API' }))
    expect(onSelectStep).toHaveBeenCalledWith(actionEntry.id, apiEntry.id)
  })

  it('counts three restricted types and opens the locked AAP category with both templates disabled', async () => {
    setNodeKinds(
      kind({ kind: scriptEntry.id, can_write: false, blocked_by: scriptDeny }),
      kind({ kind: apiEntry.id }),
      ...aapEntry.subtypes.map(({ id, permissionLabel }) =>
        kind({ kind: id, can_write: false, blocked_by: { kind: id, label: permissionLabel } })
      )
    )
    const onSelectStep = vi.fn()
    const user = userEvent.setup()

    render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId="project-1" />)

    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('3 restricted step types are hidden.')
    expect(screen.queryByRole('button', { name: 'AAP Execution' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('1 restricted step type is hidden.')
    await user.click(screen.getByRole('button', { name: 'Back' }))

    await user.click(screen.getByRole('switch', { name: 'Show restricted steps' }))
    expect(restrictedStepsStatus()).toHaveTextContent('3 restricted step types are now shown.')
    const aap = screen.getByRole('button', { name: 'AAP Execution' })
    expect(aap).not.toHaveAttribute('aria-disabled')
    expect(within(aap).getByTestId('step-type-lock-icon')).toBeInTheDocument()
    await user.hover(aap)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(denialMessage)
    await user.click(aap)

    const toggle = screen.getByRole('switch', { name: 'Show restricted steps' })
    expect(toggle).toBeChecked()
    expect(restrictedStepsStatus()).toBeEmptyDOMElement()
    for (const { label } of aapEntry.subtypes) {
      const template = screen.getByRole('button', { name: label })
      expect(template).toHaveAttribute('aria-disabled', 'true')
      expect(within(template).getByTestId('step-type-lock-icon')).toBeInTheDocument()
      await user.hover(template)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(denialMessage)
      await user.click(template)
      await user.keyboard('{Enter} ')
    }
    expect(onSelectStep).not.toHaveBeenCalled()

    await user.click(toggle)
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('2 restricted step types are hidden.')
    expect(screen.getByTestId('add-step-all-restricted')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Launch AAP/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('add-step-hidden-count')).toHaveTextContent('3 restricted step types are hidden.')
    expect(screen.queryByRole('button', { name: 'AAP Execution' })).not.toBeInTheDocument()
  })

  it.each([
    { projectId: 'project-1', isUnavailable: true, message: STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP },
    { projectId: null, isUnavailable: false, message: STEP_TYPE_NO_PROJECT_TOOLTIP },
  ])(
    'keeps categories inert when permissions are unknown ($message)',
    async ({ projectId, isUnavailable, message }) => {
      mockIsUnavailable.current = isUnavailable
      const onSelectStep = vi.fn()
      const user = userEvent.setup()
      render(<AddStepPanel onClose={vi.fn()} onSelectStep={onSelectStep} projectId={projectId} />)

      const aap = screen.getByRole('button', { name: 'AAP Execution' })
      expect(aap).toHaveAttribute('aria-disabled', 'true')
      expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
      await user.hover(aap)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(message)
      await user.click(aap)
      await user.keyboard('{Enter} ')
      expect(screen.queryByRole('button', { name: /Launch AAP/ })).not.toBeInTheDocument()
      expect(onSelectStep).not.toHaveBeenCalled()
    }
  )

  it('omits the switch and count when all step types are allowed', async () => {
    const user = userEvent.setup()
    render(<AddStepPanel onClose={vi.fn()} onSelectStep={vi.fn()} projectId="project-1" />)

    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('add-step-hidden-count')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Action' }))
    expect(screen.getByRole('button', { name: 'Script' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: 'Show restricted steps' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('add-step-hidden-count')).not.toBeInTheDocument()
  })
})
