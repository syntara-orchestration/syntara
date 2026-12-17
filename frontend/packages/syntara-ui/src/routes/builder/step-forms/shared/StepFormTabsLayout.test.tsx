import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { FeatureFlagsProvider } from '../../../../providers/feature-flags-provider'
import { toFeatureFlagKey } from '../../../../utils/feature-flags'
import { StepEditorPanelLayoutProvider } from '../../panels/StepEditorPanelLayoutContext'

import { StepFormTabBarProvider } from './StepFormTabBarContext'
import { StepFormTabsLayout } from './StepFormTabsLayout'

const workflowBuilderImprovementsFlagStorageKey = toFeatureFlagKey('workflow_builder_qol')

describe('StepFormTabsLayout', () => {
  it('links each tab to its panel with valid ARIA in both active states', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <StepFormTabsLayout parametersContent="Parameters content" settingsContent="Settings content" />
    )
    expect(await axe(container)).toHaveNoViolations()
    await user.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('tab navigation', () => {
    it('shows parameters content by default', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      expect(screen.getByText('Parameter content')).toBeInTheDocument()
      expect(screen.queryByText('Settings content')).not.toBeInTheDocument()
    })

    it('switches to settings content when Settings tab is clicked', async () => {
      const user = userEvent.setup()
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      await user.click(screen.getByRole('tab', { name: 'Settings' }))

      expect(screen.getByText('Settings content')).toBeInTheDocument()
      expect(screen.queryByText('Parameter content')).not.toBeInTheDocument()
    })

    it('does not render the Settings tab when settingsContent is not provided', () => {
      render(<StepFormTabsLayout parametersContent={<div>Parameter content</div>} />)

      expect(screen.queryByRole('tab', { name: 'Settings' })).not.toBeInTheDocument()
      expect(screen.getByText('Parameter content')).toBeInTheDocument()
    })
  })

  describe('settings tab visibility', () => {
    it('renders the Settings tab when settingsContent is provided', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      expect(screen.getByRole('tab', { name: 'Settings' })).toBeInTheDocument()
      expect(screen.getByText('Parameter content')).toBeInTheDocument()
    })
  })

  describe('hideSettingsTab', () => {
    it('does not render the Settings tab when hideSettingsTab is true', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
          hideSettingsTab
        />
      )

      expect(screen.queryByRole('tab', { name: 'Settings' })).not.toBeInTheDocument()
      expect(screen.getByText('Parameter content')).toBeInTheDocument()
    })

    it('renders the Settings tab when hideSettingsTab is false', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
          hideSettingsTab={false}
        />
      )

      expect(screen.getByRole('tab', { name: 'Settings' })).toBeInTheDocument()
    })
  })

  describe('execution tab', () => {
    it('does not render the Execution tab when executionContent is not provided', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      expect(screen.queryByRole('tab', { name: 'Execution' })).not.toBeInTheDocument()
    })

    it('renders tabs in Parameters, Execution, Settings order', () => {
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          executionContent={<div>Execution content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      const tabs = screen.getAllByRole('tab')
      expect(tabs.map((tab) => tab.textContent)).toEqual(['Parameters', 'Execution', 'Settings'])
    })

    it('switches to execution content when Execution tab is clicked', async () => {
      const user = userEvent.setup()
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          executionContent={<div>Execution content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      await user.click(screen.getByRole('tab', { name: 'Execution' }))

      expect(screen.getByText('Execution content')).toBeInTheDocument()
      expect(screen.queryByText('Parameter content')).not.toBeInTheDocument()
      expect(screen.queryByText('Settings content')).not.toBeInTheDocument()
    })

    it('keeps Settings reachable after Execution when both are present', async () => {
      const user = userEvent.setup()
      render(
        <StepFormTabsLayout
          parametersContent={<div>Parameter content</div>}
          executionContent={<div>Execution content</div>}
          settingsContent={<div>Settings content</div>}
        />
      )

      await user.click(screen.getByRole('tab', { name: 'Settings' }))

      expect(screen.getByText('Settings content')).toBeInTheDocument()
      expect(screen.queryByText('Execution content')).not.toBeInTheDocument()
    })
  })

  describe('parameters column header', () => {
    it('pins expand top-right and keeps Run step with the tabs cluster when panel layout is enabled', () => {
      localStorage.setItem(workflowBuilderImprovementsFlagStorageKey, 'true')

      render(
        <FeatureFlagsProvider>
          <StepEditorPanelLayoutProvider
            value={{
              isStepEditorPanelLayoutEnabled: true,
              sectionLayout: 'split',
              onSectionLayoutChange: () => undefined,
            }}
          >
            <StepFormTabBarProvider tabBarAction={<button type="button">Run step</button>}>
              <StepFormTabsLayout parametersContent={<div>Parameter content</div>} />
            </StepFormTabBarProvider>
          </StepEditorPanelLayoutProvider>
        </FeatureFlagsProvider>
      )

      const header = screen.getByTestId('step-form-tabs-header')
      expect(header).toContainElement(screen.getByRole('tablist'))
      expect(header).toContainElement(screen.getByRole('button', { name: 'Run step' }))
      expect(header).toContainElement(screen.getByRole('button', { name: 'Expand parameters and settings section' }))
    })
  })
})
