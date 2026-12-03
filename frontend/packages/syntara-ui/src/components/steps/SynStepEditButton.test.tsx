import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { SynStepEditButton } from './SynStepEditButton'

describe('SynStepEditButton', () => {
  it('calls onClick and stops click propagation', async () => {
    const user = userEvent.setup()
    const onEdit = vi.fn()
    const onPanelClick = vi.fn()

    render(
      <div onClick={onPanelClick} onKeyDown={() => undefined} role="presentation">
        <SynStepEditButton stepTitle="Deploy" onClick={onEdit} />
      </div>
    )

    await user.click(screen.getByRole('button', { name: 'Edit Deploy' }))
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onPanelClick).not.toHaveBeenCalled()
  })

  it('merges optional className onto the button', () => {
    render(<SynStepEditButton stepTitle="Deploy" onClick={vi.fn()} className="custom-edit" />)

    expect(screen.getByRole('button', { name: 'Edit Deploy' })).toHaveClass('custom-edit')
  })

  it('keeps the step name in the accessible name and adds no tooltip that repeats the label', async () => {
    const user = userEvent.setup()
    render(<SynStepEditButton stepTitle="Deploy to production with a very long name" onClick={vi.fn()} />)

    const button = screen.getByRole('button', { name: 'Edit Deploy to production with a very long name' })
    expect(button).toHaveTextContent('Edit')
    await user.hover(button)

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(button).not.toHaveAccessibleDescription()
  })

  it('is labelled for viewing in view mode', async () => {
    const user = userEvent.setup()
    const onView = vi.fn()
    render(<SynStepEditButton stepTitle="Deploy" onClick={onView} mode="view" />)

    const button = screen.getByRole('button', { name: 'View Deploy' })
    expect(button).toHaveTextContent('View')
    await user.click(button)
    expect(onView).toHaveBeenCalledTimes(1)
  })

  it('is labelled for viewing in view mode', async () => {
    const user = userEvent.setup()
    const onView = vi.fn()
    render(<SynStepEditButton stepTitle="Deploy" onClick={onView} mode="view" />)

    const button = screen.getByRole('button', { name: 'View Deploy' })
    expect(button).toHaveTextContent('View')
    await user.hover(button)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('View step')
    await user.click(button)
    expect(onView).toHaveBeenCalledTimes(1)
  })

  it('has no axe violations', async () => {
    const { container } = render(<SynStepEditButton stepTitle="Deploy" onClick={vi.fn()} />)

    expect(await axe(container)).toHaveNoViolations()
  })
})
