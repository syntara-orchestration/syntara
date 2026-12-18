import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StepEditorLayoutHeaderRow } from './StepEditorLayoutHeaderRow'

const baseToolbarProps = {
  closeAriaLabel: 'Cancel without saving',
  isStepEditorQolEnabled: false,
  mode: 'edit' as const,
  showClose: true,
}

describe('StepEditorLayoutHeaderRow', () => {
  it('renders QoL header when useQolHeader is true', () => {
    render(
      <StepEditorLayoutHeaderRow
        useQolHeader
        resolvedWorkflowName="Deploy"
        resolvedStepTitleText="Run script"
        headingId="heading-1"
        hasVisibleHeading
        hasHeaderContent={false}
        panelLabel="Workflow step settings"
        toolbarProps={baseToolbarProps}
      />
    )

    expect(screen.getByTestId('step-editor-qol-header')).toBeInTheDocument()
    expect(screen.getByTestId('step-editor-workflow-name')).toHaveTextContent('Deploy')
  })

  it('renders legacy screen-reader heading when only panelHeadingText is set', () => {
    render(
      <StepEditorLayoutHeaderRow
        useQolHeader={false}
        resolvedWorkflowName="Workflow"
        resolvedStepTitleText="Run script"
        panelHeadingText="Run script"
        headingId="heading-2"
        hasVisibleHeading={false}
        hasHeaderContent={false}
        panelLabel="Step settings: Run script"
        toolbarProps={baseToolbarProps}
      />
    )

    const heading = screen.getByRole('heading', { name: 'Step settings: Run script', level: 2 })
    expect(heading).toHaveClass('pf-v6-u-screen-reader')
  })

  it('renders header icon and legacy visible header content', () => {
    render(
      <StepEditorLayoutHeaderRow
        useQolHeader={false}
        resolvedWorkflowName="Workflow"
        resolvedStepTitleText="Run script"
        panelHeadingText="Run script"
        headerContent={<h2>Visible title</h2>}
        headerIcon={<span data-testid="step-icon">icon</span>}
        headingId="heading-3"
        hasVisibleHeading
        hasHeaderContent
        panelLabel="Step settings: Run script"
        toolbarProps={baseToolbarProps}
      />
    )

    expect(screen.getByTestId('step-icon')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Visible title', level: 2 })).toBeVisible()
  })

  it('passes editable header slot into the QoL header', () => {
    render(
      <StepEditorLayoutHeaderRow
        useQolHeader
        resolvedWorkflowName="Deploy"
        resolvedStepTitleText="Run script"
        headerContent={<button type="button">Rename step</button>}
        headingId="heading-4"
        hasVisibleHeading
        hasHeaderContent
        panelLabel="Workflow step settings"
        toolbarProps={baseToolbarProps}
      />
    )

    expect(screen.getByRole('button', { name: 'Rename step' })).toBeInTheDocument()
    expect(screen.getByTestId('step-editor-qol-header')).toBeInTheDocument()
  })

  it('omits visible heading id on QoL header when heading is screen-reader only', () => {
    render(
      <StepEditorLayoutHeaderRow
        useQolHeader
        resolvedWorkflowName="Deploy"
        resolvedStepTitleText="Run script"
        headingId="heading-sr"
        hasVisibleHeading={false}
        hasHeaderContent={false}
        panelLabel="Workflow step settings"
        toolbarProps={baseToolbarProps}
      />
    )

    expect(screen.getByTestId('step-editor-qol-header')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Run script', level: 2 })).toBeVisible()
  })
})
