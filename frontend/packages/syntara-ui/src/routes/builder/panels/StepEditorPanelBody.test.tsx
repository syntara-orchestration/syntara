import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FeatureFlagsProvider } from '../../../providers/feature-flags-provider'
import { toFeatureFlagKey } from '../../../utils/feature-flags'

import { StepEditorPanelBody } from './StepEditorPanelBody'

const workflowBuilderImprovementsFlagStorageKey = toFeatureFlagKey('workflow_builder_qol')

vi.mock('./hooks/useAdjacentSteps', () => ({
  useAdjacentSteps: () => ({ upstream: [], downstream: [] }),
}))

vi.mock('./InputPanel', () => ({
  InputPanel: () => <div role="region" aria-label="Input panel mock" />,
}))

vi.mock('./OutputPanel', () => ({
  OutputPanel: () => <div role="region" aria-label="Output panel mock" />,
}))

vi.mock('./RightSidePill', () => ({
  RightSidePill: () => null,
}))

vi.mock('./StepPanelNavigationArrow', () => ({
  StepPanelNavigationArrow: () => null,
}))

function renderBody() {
  return render(
    <FeatureFlagsProvider>
      <StepEditorPanelBody
        showInputPanel
        showNavigation={false}
        nodeId="node-1"
        inputData={null}
        outputData={null}
        parametersContent={<div>Parameters content</div>}
        workflowMetadata={{
          id: 'wf-1',
          name: 'Workflow',
          version: 1,
          published: false,
          author: 'tester',
        }}
      />
    </FeatureFlagsProvider>
  )
}

describe('StepEditorPanelBody', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('renders resize dividers when workflow_builder_qol is disabled', () => {
    renderBody()

    expect(screen.getByRole('separator', { name: 'Resize input and parameters panels' })).toBeInTheDocument()
    expect(screen.getByRole('separator', { name: 'Resize parameters and output panels' })).toBeInTheDocument()
  })

  it('renders resize dividers when workflow_builder_qol is enabled', () => {
    localStorage.setItem(workflowBuilderImprovementsFlagStorageKey, 'true')
    renderBody()

    expect(screen.getByRole('separator', { name: 'Resize input and parameters panels' })).toBeInTheDocument()
    expect(screen.getByRole('separator', { name: 'Resize parameters and output panels' })).toBeInTheDocument()
  })
})
