import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { StepEditorToolbar } from './StepEditorToolbar'

describe('StepEditorToolbar', () => {
  it('renders documentation link when docLink is set', () => {
    render(<StepEditorToolbar closeAriaLabel="Close" docLink="https://example.com/docs" mode="edit" showClose />)

    const link = screen.getByRole('link', { name: /Documentation/i })
    expect(link).toHaveAttribute('href', 'https://example.com/docs')
  })

  it('shows header actions in read-only mode when provided', () => {
    render(
      <StepEditorToolbar
        closeAriaLabel="Close step editor"
        headerActions={<button type="button">Reset view</button>}
        mode="edit"
        readOnly
        showClose
      />
    )

    expect(screen.getByRole('button', { name: 'Reset view' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close step editor' })).toBeInTheDocument()
  })

  it('hides header actions when not provided', () => {
    render(<StepEditorToolbar closeAriaLabel="Close step editor" mode="edit" readOnly showClose />)

    expect(screen.queryByRole('button', { name: 'Reset view' })).not.toBeInTheDocument()
  })

  it('submits the target form when Update is clicked', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(
      <>
        <form id="step-form" data-testid="step-form">
          <input type="text" />
        </form>
        <StepEditorToolbar closeAriaLabel="Cancel" formId="step-form" mode="edit" onClose={onClose} showClose />
      </>
    )

    const form = screen.getByTestId<HTMLFormElement>('step-form')
    const submitSpy = vi.spyOn(form, 'requestSubmit')

    await user.click(screen.getByRole('button', { name: 'Update' }))

    expect(submitSpy).toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('calls onClose when Update targets a non-form element', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(
      <>
        <div id="not-a-form" />
        <StepEditorToolbar closeAriaLabel="Cancel" formId="not-a-form" mode="edit" onClose={onClose} showClose />
      </>
    )

    await user.click(screen.getByRole('button', { name: 'Update' }))

    expect(onClose).toHaveBeenCalled()
  })

  it('calls onClose when Cancel is clicked', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(
      <StepEditorToolbar closeAriaLabel="Cancel without saving" mode="edit" onClose={onClose} showClose />
    )

    await user.click(screen.getByRole('button', { name: 'Cancel without saving' }))

    expect(onClose).toHaveBeenCalled()
  })

  it('calls onClose from Update when form id is missing', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()

    render(<StepEditorToolbar closeAriaLabel="Cancel" mode="add" onClose={onClose} showClose />)

    await user.click(screen.getByRole('button', { name: 'Create' }))

    expect(onClose).toHaveBeenCalled()
  })
})
