import { ExecutorTypeEnum } from '@syntara/contracts'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { RegistryStepId } from '../../../constants/registryStepIds'
import type { DocKey } from '../../../utils/docs/types'

import { StepEditorOverlay } from './StepEditorOverlay'

const useDocLinkMock = vi.fn((key: DocKey) => `https://docs.example/${key}`)

vi.mock('../../../utils/docs/useDocLink', () => ({
  useDocLink: (key: DocKey) => useDocLinkMock(key),
}))

vi.mock('../StepDetailsPanel', async () => {
  const { useIsVersionView } = await import('../VersionViewContext')
  return {
    StepDetailsPanel: ({
      mode,
      docLink,
      readOnly,
      readOnlyReason,
      workflowDisplayName,
      onRunStep,
    }: {
      mode: string
      docLink?: string
      readOnly?: boolean
      readOnlyReason?: string
      workflowDisplayName?: string
      onRunStep?: () => void
    }) => (
      <div data-testid="step-details-panel">
        {mode}
        {readOnly ? <span data-testid="read-only">read-only</span> : null}
        {readOnlyReason ? <span data-testid="read-only-reason">{readOnlyReason}</span> : null}
        {docLink ? <span data-testid="doc-link">{docLink}</span> : null}
        {workflowDisplayName ? <span data-testid="workflow-display-name">{workflowDisplayName}</span> : null}
        <span data-testid="on-run-step">{onRunStep ? 'defined' : 'undefined'}</span>
        <span data-testid="fields-disabled">{String(useIsVersionView())}</span>
      </div>
    ),
  }
})

describe('StepEditorOverlay', () => {
  const baseProps = {
    isOpen: true,
    mode: 'edit' as const,
    selectedNode: {
      id: 'task-1',
      type: 'task',
      position: { x: 0, y: 0 },
      data: { id: 'task-1', type: ExecutorTypeEnum.SCRIPT_PYTHON, name: 'Task' },
    } as never,
    stepTypeId: null,
    stepSubtypeId: null,
    sourceNodeId: null,
    replacementNodeId: null,
    onConnect: vi.fn(),
    onClose: vi.fn(),
  }

  beforeEach(() => {
    useDocLinkMock.mockClear()
  })

  it('renders nothing when closed', () => {
    const { container } = render(<StepEditorOverlay {...baseProps} isOpen={false} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('renders StepDetailsPanel when open', () => {
    render(<StepEditorOverlay {...baseProps} />)
    expect(screen.getByTestId('step-details-panel')).toHaveTextContent('edit')
  })

  it('passes mode as add when mode prop is add', () => {
    render(
      <StepEditorOverlay
        {...baseProps}
        mode="add"
        stepTypeId={RegistryStepId.ACTION}
        stepSubtypeId={RegistryStepId.ACTION_SCRIPT_PYTHON}
        selectedNode={null}
      />
    )
    expect(screen.getByTestId('step-details-panel')).toHaveTextContent('add')
  })

  it('omits docLink for script steps', () => {
    render(<StepEditorOverlay {...baseProps} />)
    expect(screen.getByTestId('step-details-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('doc-link')).not.toBeInTheDocument()
  })

  it('passes step-specific docLink for edit mode based on executor type', () => {
    render(
      <StepEditorOverlay
        {...baseProps}
        selectedNode={{
          id: 'task-1',
          type: 'task',
          position: { x: 0, y: 0 },
          data: { id: 'task-1', type: ExecutorTypeEnum.HTTP_REQUEST, name: 'Task' },
        }}
      />
    )
    expect(useDocLinkMock).toHaveBeenCalledWith('restApi')
    expect(screen.getByTestId('doc-link')).toHaveTextContent('https://docs.example/restApi')
  })

  it('passes step-specific docLink for add mode based on subtype', () => {
    render(
      <StepEditorOverlay
        {...baseProps}
        mode="add"
        selectedNode={null}
        stepTypeId={RegistryStepId.LOGIC}
        stepSubtypeId={RegistryStepId.LOGIC_WAIT}
      />
    )
    expect(useDocLinkMock).toHaveBeenCalledWith('wait')
    expect(screen.getByTestId('doc-link')).toHaveTextContent('https://docs.example/wait')
  })

  it('opens the step panel read-only when canEdit is false', () => {
    render(<StepEditorOverlay {...baseProps} canEdit={false} />)
    expect(screen.getByTestId('read-only')).toBeInTheDocument()
    expect(screen.getByTestId('read-only-reason')).toHaveTextContent('permission')
    expect(screen.getByTestId('fields-disabled')).toHaveTextContent('true')
  })

  it('keeps step form fields editable when canEdit is true', () => {
    render(<StepEditorOverlay {...baseProps} canEdit />)
    expect(screen.getByTestId('fields-disabled')).toHaveTextContent('false')
  })

  it('passes workflowDisplayName through to the details panel', () => {
    render(<StepEditorOverlay {...baseProps} workflowDisplayName="Deploy workflow" />)
    expect(screen.getByTestId('workflow-display-name')).toHaveTextContent('Deploy workflow')
  })

  it('omits onRunStep when the panel is read-only', () => {
    const onRunStep = vi.fn()
    render(<StepEditorOverlay {...baseProps} canEdit={false} onRunStep={onRunStep} />)
    expect(screen.getByTestId('on-run-step')).toHaveTextContent('undefined')
  })

  it('passes onRunStep when the panel is editable', () => {
    const onRunStep = vi.fn()
    render(<StepEditorOverlay {...baseProps} onRunStep={onRunStep} />)
    expect(screen.getByTestId('on-run-step')).toHaveTextContent('defined')
  })

  it('falls back to builder docLink when step type is unknown', () => {
    render(
      <StepEditorOverlay
        {...baseProps}
        mode="add"
        selectedNode={null}
        stepTypeId={RegistryStepId.ACTION}
        stepSubtypeId={null}
      />
    )
    expect(useDocLinkMock).toHaveBeenCalledWith('builder')
    expect(screen.getByTestId('doc-link')).toHaveTextContent('https://docs.example/builder')
  })
})
