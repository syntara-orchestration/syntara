import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { FeatureFlagsProvider } from '../../providers/feature-flags-provider'
import { createTestRouter } from '../../test/createTestRouter'

import type { AdjacentSteps } from './panels/hooks/useAdjacentSteps'
import { StepEditorLayout } from './StepEditorLayout'
import { getStepFormReadOnlyReason, StepFormReadOnlyContext } from './VersionViewContext'

vi.mock('@tanstack/react-router', async () => vi.importActual('@tanstack/react-router'))

function renderWithProviders(ui: ReactElement) {
  const view = render(<FeatureFlagsProvider>{ui}</FeatureFlagsProvider>)
  return {
    ...view,
    rerender: (nextUi: ReactElement) => view.rerender(<FeatureFlagsProvider>{nextUi}</FeatureFlagsProvider>),
  }
}

vi.mock('./panels/InputPanel', () => ({
  InputPanel: ({
    nodeId,
    executionData,
    sourceNodeId,
  }: {
    nodeId: string
    executionData?: unknown
    sourceNodeId?: string | null
  }) => (
    <div data-testid="input-panel">
      Input for {nodeId}
      {executionData ? <span data-testid="input-has-data">has data</span> : null}
      {sourceNodeId ? <span data-testid="input-source-node">{sourceNodeId}</span> : null}
    </div>
  ),
}))

vi.mock('./panels/OutputPanel', () => ({
  OutputPanel: ({ outputData }: { outputData?: unknown }) => (
    <div data-testid="output-panel">{outputData ? <span data-testid="output-has-data">has data</span> : null}</div>
  ),
}))

const mockUseStepExecutionData = vi.fn()

vi.mock('./panels/hooks/useStepExecutionData', () => ({
  useStepExecutionData: (...args: unknown[]): { inputData: null; outputData: null; isLoading: boolean } =>
    mockUseStepExecutionData(...args) as { inputData: null; outputData: null; isLoading: boolean },
}))

const mockUseAdjacentSteps = vi.fn<(nodeId?: string) => AdjacentSteps>()

vi.mock('./panels/hooks/useAdjacentSteps', () => ({
  useAdjacentSteps: (nodeId?: string) => mockUseAdjacentSteps(nodeId),
}))

vi.mock('./panels/StepPanelNavigationArrow', () => ({
  StepPanelNavigationArrow: ({
    direction,
    steps,
    onNavigate,
  }: {
    direction: string
    steps: { id: string; name?: string }[]
    onNavigate: (id: string) => void
  }) =>
    steps.length > 0 ? (
      <button type="button" data-testid={`nav-arrow-${direction}`} onClick={() => onNavigate(steps[0]?.id ?? '')}>
        {direction}
      </button>
    ) : null,
}))

vi.mock('../../providers/alerts/AlertContext', () => ({
  useAlerts: vi.fn(() => ({ showInfo: vi.fn() })),
}))

describe('StepEditorLayout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseStepExecutionData.mockReturnValue({
      inputData: null,
      outputData: null,
      isLoading: false,
    })
    mockUseAdjacentSteps.mockReturnValue({ upstream: [], downstream: [] })
  })

  it('renders InputPanel in left column when showInputPanel is true and nodeId is provided', () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={true} nodeId="node-42" />
    )

    const inputPanel = screen.getByTestId('input-panel')
    expect(inputPanel).toBeInTheDocument()
    expect(inputPanel).toHaveTextContent('Input for node-42')
  })

  it('does not render InputPanel when showInputPanel is false', () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} nodeId="node-42" />
    )

    expect(screen.queryByTestId('input-panel')).not.toBeInTheDocument()
  })

  it('renders parameters content in center column', () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>My Parameters Content</div>} showInputPanel={false} />
    )

    expect(screen.getByText('My Parameters Content')).toBeInTheDocument()
  })

  it('renders OutputPanel in right column', () => {
    renderWithProviders(<StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} />)

    expect(screen.getByTestId('output-panel')).toBeInTheDocument()
  })

  it('passes executionId to useStepExecutionData hook', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        nodeId="node-1"
        executionId="exec-99"
      />
    )

    expect(mockUseStepExecutionData).toHaveBeenCalledWith('node-1', 'exec-99', undefined)
  })

  it('passes empty string nodeId to hook when nodeId is not provided', () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} executionId="exec-99" />
    )

    expect(mockUseStepExecutionData).toHaveBeenCalledWith('', 'exec-99', undefined)
  })

  it('passes executionData from hook to InputPanel', () => {
    mockUseStepExecutionData.mockReturnValue({
      inputData: { 'upstream-1': { value: 'test' } },
      outputData: null,
      isLoading: false,
    })

    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={true}
        nodeId="node-1"
        executionId="exec-1"
      />
    )

    expect(screen.getByTestId('input-has-data')).toBeInTheDocument()
  })

  it('passes outputData from hook to OutputPanel', () => {
    mockUseStepExecutionData.mockReturnValue({
      inputData: null,
      outputData: { result: 'hello' },
      isLoading: false,
    })

    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        nodeId="node-1"
        executionId="exec-1"
      />
    )

    expect(screen.getByTestId('output-has-data')).toBeInTheDocument()
  })

  it('passes sourceNodeId to InputPanel when provided', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={true}
        nodeId="node-1"
        sourceNodeId="source-1"
      />
    )

    const sourceNode = screen.getByTestId('input-source-node')
    expect(sourceNode).toHaveTextContent('source-1')
  })

  it('does not render sourceNodeId indicator when not provided', () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={true} nodeId="node-1" />
    )

    expect(screen.queryByTestId('input-source-node')).not.toBeInTheDocument()
  })

  describe('Update button (edit mode)', () => {
    it('calls form submit when Update button is clicked with formId in edit mode', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <form id="test-form" data-testid="test-form">
            <input type="text" />
          </form>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="edit"
          />
        </>
      )

      const form = screen.getByTestId<HTMLFormElement>('test-form')
      const submitSpy = vi.spyOn(form, 'requestSubmit')

      await user.click(screen.getByRole('button', { name: /Update/i }))

      expect(submitSpy).toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('calls onClose when Update button is clicked with formId but element is not a form', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <div id="test-form">Not a form</div>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="edit"
          />
        </>
      )

      await user.click(screen.getByRole('button', { name: /Update/i }))

      expect(onClose).toHaveBeenCalled()
    })

    it('calls onClose when Update button is clicked without formId', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={onClose}
          mode="edit"
        />
      )

      await user.click(screen.getByRole('button', { name: /Update/i }))

      expect(onClose).toHaveBeenCalled()
    })

    it('displays Update button in edit mode', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={vi.fn()}
          mode="edit"
        />
      )

      expect(screen.getByRole('button', { name: /Update/i })).toBeInTheDocument()
    })

    it('defaults to edit mode when mode prop is not provided', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={vi.fn()}
        />
      )

      expect(screen.getByRole('button', { name: /Update/i })).toBeInTheDocument()
    })
  })

  describe('Create button (add mode)', () => {
    it('calls form submit when Create button is clicked with formId in add mode', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <form id="test-form" data-testid="test-form">
            <input type="text" />
          </form>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="add"
          />
        </>
      )

      const form = screen.getByTestId<HTMLFormElement>('test-form')
      const submitSpy = vi.spyOn(form, 'requestSubmit')

      await user.click(screen.getByRole('button', { name: /Create/i }))

      expect(submitSpy).toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('calls onClose when Create button is clicked with formId but element is not a form', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <div id="test-form">Not a form</div>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="add"
          />
        </>
      )

      await user.click(screen.getByRole('button', { name: /Create/i }))

      expect(onClose).toHaveBeenCalled()
    })

    it('calls onClose when Create button is clicked without formId', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={onClose}
          mode="add"
        />
      )

      await user.click(screen.getByRole('button', { name: /Create/i }))

      expect(onClose).toHaveBeenCalled()
    })

    it('displays Create button in add mode', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={vi.fn()}
          mode="add"
        />
      )

      expect(screen.getByRole('button', { name: /Create/i })).toBeInTheDocument()
    })
  })

  it('does not render action buttons when showClose is false', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={true}
        nodeId="node-1"
        showClose={false}
      />
    )

    expect(screen.queryByRole('button', { name: /Update/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create/i })).not.toBeInTheDocument()
  })

  it('renders header icon when provided', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        headerIcon={<span data-testid="custom-icon">Icon</span>}
      />
    )

    expect(screen.getByTestId('custom-icon')).toBeInTheDocument()
  })

  it('renders header content when provided', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        headerContent={<span>Custom Header</span>}
      />
    )

    expect(screen.getByText('Custom Header')).toBeInTheDocument()
  })

  it('renders header actions when provided', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        headerActions={<button type="button">Action</button>}
      />
    )

    expect(screen.getByRole('button', { name: /Action/i })).toBeInTheDocument()
  })

  describe('Cancel button', () => {
    it('renders Cancel button when showClose is true in edit mode', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={vi.fn()}
          mode="edit"
        />
      )

      expect(screen.getByRole('button', { name: /Cancel without saving/i })).toBeInTheDocument()
    })

    it('renders Cancel button when showClose is true in add mode', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          onClose={vi.fn()}
          mode="add"
        />
      )

      expect(screen.getByRole('button', { name: /Cancel step creation/i })).toBeInTheDocument()
    })

    it('calls onClose when Cancel button is clicked without form submission in edit mode', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <form id="test-form" data-testid="test-form">
            <input type="text" />
          </form>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="edit"
          />
        </>
      )

      const form = screen.getByTestId<HTMLFormElement>('test-form')
      const submitSpy = vi.spyOn(form, 'requestSubmit')

      await user.click(screen.getByRole('button', { name: /Cancel without saving/i }))

      expect(onClose).toHaveBeenCalled()
      expect(submitSpy).not.toHaveBeenCalled()
    })

    it('calls onClose when Cancel button is clicked without form submission in add mode', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()

      renderWithProviders(
        <>
          <form id="test-form" data-testid="test-form">
            <input type="text" />
          </form>
          <StepEditorLayout
            parametersContent={<div>Parameters</div>}
            showInputPanel={true}
            nodeId="node-1"
            formId="test-form"
            onClose={onClose}
            mode="add"
          />
        </>
      )

      const form = screen.getByTestId<HTMLFormElement>('test-form')
      const submitSpy = vi.spyOn(form, 'requestSubmit')

      await user.click(screen.getByRole('button', { name: /Cancel step creation/i }))

      expect(onClose).toHaveBeenCalled()
      expect(submitSpy).not.toHaveBeenCalled()
    })

    it('does not render Cancel button when showClose is false', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={true}
          nodeId="node-1"
          showClose={false}
        />
      )

      expect(screen.queryByRole('button', { name: /Cancel/i })).not.toBeInTheDocument()
    })
  })

  it('has no accessibility violations', async () => {
    const { container } = renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={true} nodeId="node-1" />
    )

    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  it('moves focus into the step panel when a step opens', async () => {
    renderWithProviders(
      <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} nodeId="node-1" mode="edit" />
    )

    await waitFor(() => {
      expect(screen.getByTestId('step-editor-panel')).toHaveFocus()
    })
  })

  it('does not expose the step panel as a dialog', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={false}
        nodeId="node-1"
        mode="edit"
        panelHeadingText="Run script"
        headerContent={<h2>Run script</h2>}
      />
    )

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  describe('step panel heading', () => {
    it('renders a screen-reader heading when heading text is set without visible header content', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={false}
          nodeId="node-1"
          mode="edit"
          panelHeadingText="Run script"
        />
      )

      const heading = screen.getByRole('heading', { name: 'Step settings: Run script', level: 2 })
      expect(heading).toHaveClass('pf-v6-u-screen-reader')
    })

    it('renders a visible heading when heading text and header content are both present', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={false}
          nodeId="node-1"
          mode="edit"
          panelHeadingText="Run script"
          headerContent={<h2 id="visible-step-title">Run script</h2>}
        />
      )

      expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
      expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toHaveAttribute('id', 'visible-step-title')
    })
  })

  it('does not render navigation arrows when showNavigation is false', () => {
    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={true}
        nodeId="node-1"
        showNavigation={false}
        onNavigateToStep={vi.fn()}
      />
    )

    expect(screen.queryByTestId('nav-arrow-previous')).not.toBeInTheDocument()
    expect(screen.queryByTestId('nav-arrow-next')).not.toBeInTheDocument()
  })

  it('renders navigation arrows when showNavigation is true and neighbors exist', async () => {
    const user = userEvent.setup()
    const onNavigateToStep = vi.fn()
    mockUseAdjacentSteps.mockReturnValue({
      upstream: [{ id: 'prev-node', name: 'Previous', type: 'action' }],
      downstream: [{ id: 'next-node', name: 'Next', type: 'action' }],
    })

    renderWithProviders(
      <StepEditorLayout
        parametersContent={<div>Parameters</div>}
        showInputPanel={true}
        nodeId="node-1"
        showNavigation={true}
        onNavigateToStep={onNavigateToStep}
      />
    )

    expect(screen.getByTestId('nav-arrow-previous')).toBeInTheDocument()
    expect(screen.getByTestId('nav-arrow-next')).toBeInTheDocument()

    await user.click(screen.getByTestId('nav-arrow-previous'))
    expect(onNavigateToStep).toHaveBeenCalledWith('prev-node')
  })

  describe('DocumentationButton', () => {
    it('renders an enabled external link when docLink is provided', () => {
      renderWithProviders(
        <StepEditorLayout
          parametersContent={<div>Parameters</div>}
          showInputPanel={false}
          docLink="https://docs.ansible.com/workflows"
        />
      )

      const link = screen.getByRole('link', { name: /Documentation/i })
      expect(link).toHaveAttribute('href', 'https://docs.ansible.com/workflows')
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener noreferrer')
      expect(link).not.toBeDisabled()
    })

    it('hides the Documentation control when docLink is not provided', () => {
      renderWithProviders(<StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} />)

      expect(screen.queryByRole('link', { name: /Documentation/i })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Documentation/i })).not.toBeInTheDocument()
    })
  })
  it('explains blocked step types in the step editor', () => {
    const reason = "This workflow contains step types that your assigned policies don't allow you to edit."
    renderWithProviders(
      <StepFormReadOnlyContext.Provider value={reason}>
        <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} readOnly />
      </StepFormReadOnlyContext.Provider>
    )
    expect(screen.getByText(reason)).toBeInTheDocument()
    expect(screen.queryByText(/viewing a previous version/)).not.toBeInTheDocument()
  })

  it('explains blocked step types in one notice that links to the profile permissions', async () => {
    const reason = getStepFormReadOnlyReason({
      canEdit: false,
      isBuiltin: false,
      hasBlockedStepTypes: true,
      isProjectScoped: true,
      editTooltip: "This workflow contains step types that your assigned policies don't allow you to edit.",
    })
    const Router = createTestRouter()
    const { container } = render(
      <StepFormReadOnlyContext.Provider value={reason}>
        <StepEditorLayout parametersContent={<div>Parameters</div>} showInputPanel={false} readOnly />
      </StepFormReadOnlyContext.Provider>,
      {
        wrapper: ({ children }) => (
          <FeatureFlagsProvider>
            <Router>{children}</Router>
          </FeatureFlagsProvider>
        ),
      }
    )

    const permissionsLink = await screen.findByRole('link', { name: 'permissions' })
    expect(permissionsLink).toHaveAttribute('href', '/my-profile/permissions')
    expect(screen.getAllByText('Info alert:')).toHaveLength(1)
    expect(
      screen.getByText(
        (_, element) =>
          element?.tagName === 'H4' &&
          element.textContent ===
            "Info alert:This step is read-only. This workflow contains step types that your assigned policies don't allow you to edit in this project. Check your permissions."
      )
    ).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
