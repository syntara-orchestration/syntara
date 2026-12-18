import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StepEditorQolHeader } from './StepEditorQolHeader'

describe('StepEditorQolHeader', () => {
  it('shows workflow label and read-only step title', () => {
    render(<StepEditorQolHeader workflowName="Deploy to Production" stepTitleText="Run script" readOnly />)

    expect(screen.getByTestId('step-editor-qol-header')).toBeInTheDocument()
    expect(screen.getByTestId('step-editor-workflow-name')).toHaveTextContent('Deploy to Production')
    expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
  })

  it('wraps long workflow names with a tooltip', () => {
    const longName = 'Production deployment workflow name exceeds limit'
    render(<StepEditorQolHeader workflowName={longName} stepTitleText="Run script" readOnly />)

    expect(screen.getByTestId('step-editor-workflow-name')).toHaveTextContent(longName)
  })

  it('shows read-only title instead of slot when readOnly', () => {
    render(
      <StepEditorQolHeader
        workflowName="My workflow"
        stepTitleText="Read only step"
        readOnly
        stepTitleSlot={<button type="button">Should not render</button>}
      />
    )

    expect(screen.getByRole('heading', { name: 'Read only step', level: 2 })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Should not render' })).not.toBeInTheDocument()
  })

  it('renders editable title slot when not read-only', () => {
    render(
      <StepEditorQolHeader
        workflowName="My workflow"
        stepTitleText="Unused"
        stepTitleSlot={<button type="button">Edit me</button>}
      />
    )

    expect(screen.getByRole('button', { name: 'Edit me' })).toBeInTheDocument()
  })

  it('sets headingId on the title segment for labelled-by wiring', () => {
    render(
      <StepEditorQolHeader workflowName="My workflow" stepTitleText="Run script" readOnly headingId="step-title-1" />
    )

    expect(document.getElementById('step-title-1')).toContainElement(
      screen.getByRole('heading', { name: 'Run script', level: 2 }),
    )
  })
})
