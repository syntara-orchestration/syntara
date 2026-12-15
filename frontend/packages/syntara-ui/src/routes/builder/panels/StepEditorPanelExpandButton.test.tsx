import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { StepEditorPanelExpandButton } from './StepEditorPanelExpandButton'

describe('StepEditorPanelExpandButton', () => {
  it('expands the section when clicked from split layout', async () => {
    const user = userEvent.setup()
    const onSectionLayoutChange = vi.fn()

    render(
      <StepEditorPanelExpandButton
        section="input"
        sectionLayout="split"
        onSectionLayoutChange={onSectionLayoutChange}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Expand input section' }))
    expect(onSectionLayoutChange).toHaveBeenCalledWith('input')
  })

  it('restores split layout when clicked while expanded', async () => {
    const user = userEvent.setup()
    const onSectionLayoutChange = vi.fn()

    render(
      <StepEditorPanelExpandButton
        section="output"
        sectionLayout="output"
        onSectionLayoutChange={onSectionLayoutChange}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Restore output section layout' }))
    expect(onSectionLayoutChange).toHaveBeenCalledWith('split')
  })

  it('uses action labels for layout state instead of aria-pressed', () => {
    const { rerender } = render(
      <StepEditorPanelExpandButton section="input" sectionLayout="split" onSectionLayoutChange={vi.fn()} />
    )

    const button = screen.getByRole('button', { name: 'Expand input section' })
    expect(button).not.toHaveAttribute('aria-pressed')

    rerender(<StepEditorPanelExpandButton section="input" sectionLayout="input" onSectionLayoutChange={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'Restore input section layout' })).not.toHaveAttribute('aria-pressed')
  })

  it('has no accessibility violations', async () => {
    const { container } = render(
      <StepEditorPanelExpandButton section="parameters" sectionLayout="split" onSectionLayoutChange={vi.fn()} />
    )
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
