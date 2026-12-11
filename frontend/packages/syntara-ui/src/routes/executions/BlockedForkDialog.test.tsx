import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { BlockedForkDialog } from './BlockedForkDialog'

function renderDialog(overrides: Partial<React.ComponentProps<typeof BlockedForkDialog>> = {}) {
  const props: React.ComponentProps<typeof BlockedForkDialog> = {
    blockedFork: { losesAllTriggers: false, isProjectScoped: true },
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  }
  return { ...render(<BlockedForkDialog {...props} />), props }
}

describe('BlockedForkDialog', () => {
  it('does not render without a blocked fork', () => {
    renderDialog({ blockedFork: null })

    expect(screen.queryByText("Some steps can't be forked")).not.toBeInTheDocument()
  })

  it('explains that one or more steps and their connections will be left out', () => {
    renderDialog()

    expect(screen.getByText("Some steps can't be forked")).toBeInTheDocument()
    expect(
      screen.getByText(
        "Your assigned policies don't allow you to write one or more steps in this project. Fork the run without those steps?"
      )
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Connections to those steps will be removed. Review and reconnect the affected steps after forking.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/No trigger will be copied/)).not.toBeInTheDocument()
  })

  it('warns when no trigger survives', () => {
    renderDialog({ blockedFork: { losesAllTriggers: true } })

    expect(
      screen.getByText('No trigger will be copied. Add a permitted trigger before running this workflow.')
    ).toBeInTheDocument()
  })

  it('confirms and cancels', async () => {
    const user = userEvent.setup()
    const { props } = renderDialog()

    await user.click(screen.getByRole('button', { name: 'Fork without those steps' }))
    expect(props.onConfirm).toHaveBeenCalledOnce()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(props.onCancel).toHaveBeenCalled()
  })
})
