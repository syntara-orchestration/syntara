import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BuilderEditorTitleSlot } from './BuilderEditorTitleSlot'

vi.mock('./WorkflowDescriptionControl', () => ({
  WorkflowDescriptionControl: () => <span data-testid="workflow-description-control" />,
}))

const basePermissions = {
  canEdit: true,
  canCreate: true,
  canRun: true,
  canDelete: true,
  isLoading: false,
  isCheckingProjectPermissions: false,
  tooltips: { edit: '', save: '', publish: '', unpublish: '', run: '', delete: '', create: '' },
}

function mockTruncatedElement(el: HTMLElement): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: 48 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 400 })
}

function renderQolTitleSlot(overrides: Partial<ComponentProps<typeof BuilderEditorTitleSlot>> = {}) {
  return render(
    <div style={{ width: 160 }}>
      <BuilderEditorTitleSlot
        workflowName={`Workflow ${'n'.repeat(80)}`}
        workflowDescription=""
        isNew={false}
        publishedVersionId={null}
        isBuiltin={false}
        builderPermissions={basePermissions}
        ProjectSelector={<span>Typeahead</span>}
        projectDisplayName={`enterprise-${'p'.repeat(80)}`}
        dispatch={vi.fn()}
        markDirty={vi.fn()}
        keepControlsOnOneRow
        {...overrides}
      />
    </div>
  )
}

describe('BuilderEditorTitleSlot (QoL toolbar)', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      measureText: () => ({ width: 5000 }),
      font: '',
    } as unknown as CanvasRenderingContext2D)
  })

  it('exposes saved project value in tab order and shows truncation tooltip on focus', async () => {
    const user = userEvent.setup()
    const projectName = `enterprise-${'p'.repeat(80)}`
    renderQolTitleSlot({ projectDisplayName: projectName })

    const projectValue = screen.getByTestId('builder-title-project-value')
    mockTruncatedElement(projectValue)
    const projectReadout = within(screen.getByTestId('builder-title-project')).getByRole('textbox', {
      name: `Project: ${projectName}`,
    })

    await user.tab()
    expect(screen.getByRole('textbox', { name: 'Workflow name' })).toHaveFocus()

    await user.tab()
    expect(projectReadout).toHaveFocus()

    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent(projectName)
    })
  })

  it('shows workflow name truncation tooltip on focus and hides it when typing starts', async () => {
    const user = userEvent.setup()
    const longName = `Workflow ${'n'.repeat(80)}`
    renderQolTitleSlot({ workflowName: longName })

    const nameInput = screen.getByRole('textbox', { name: 'Workflow name' })
    mockTruncatedElement(nameInput)
    await user.tab()
    expect(nameInput).toHaveFocus()

    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent(longName)
    })

    await user.keyboard('x')
    await waitFor(() => {
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })
  })
})
