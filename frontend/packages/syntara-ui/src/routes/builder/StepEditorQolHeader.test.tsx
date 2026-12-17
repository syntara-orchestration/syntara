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
})
