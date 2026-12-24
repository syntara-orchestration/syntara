import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { useTriggerRemovalPublishConfirm } from './useTriggerRemovalPublishConfirm'

function Harness({ error, onRetry }: Readonly<{ error: unknown; onRetry: () => void }>) {
  const { guardPublishError, triggerRemovalConfirmDialog } = useTriggerRemovalPublishConfirm()
  return (
    <>
      <button type="button" onClick={() => guardPublishError(error, onRetry)}>
        guard
      </button>
      {triggerRemovalConfirmDialog}
    </>
  )
}

const confirmationError = {
  cause: { code: 'WORKFLOW_PUBLISH_TRIGGER_REMOVAL_CONFIRMATION_REQUIRED', affected_count: 2 },
}

describe('useTriggerRemovalPublishConfirm', () => {
  it('opens a confirm dialog on the trigger-removal 409 and retries on confirm', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<Harness error={confirmationError} onRetry={onRetry} />)

    await user.click(screen.getByRole('button', { name: 'guard' }))

    expect(screen.getByText(/used by 2 published workflow\(s\)/)).toBeInTheDocument()
    expect(onRetry).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Publish anyway' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('cancelling the trigger-removal confirmation does not retry publishing', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<Harness error={confirmationError} onRetry={onRetry} />)

    await user.click(screen.getByRole('button', { name: 'guard' }))
    expect(screen.getByRole('button', { name: 'Publish anyway' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onRetry).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Publish anyway' })).not.toBeInTheDocument()
  })

  it('does not open the dialog or retry on a malformed confirmation (missing count)', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(
      <Harness
        error={{ cause: { code: 'WORKFLOW_PUBLISH_TRIGGER_REMOVAL_CONFIRMATION_REQUIRED' } }}
        onRetry={onRetry}
      />
    )

    await user.click(screen.getByRole('button', { name: 'guard' }))

    expect(screen.queryByRole('button', { name: 'Publish anyway' })).not.toBeInTheDocument()
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('ignores unrelated errors and does not retry', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    render(<Harness error={{ code: 'OTHER' }} onRetry={onRetry} />)

    await user.click(screen.getByRole('button', { name: 'guard' }))

    expect(screen.queryByText(/used by/)).not.toBeInTheDocument()
    expect(onRetry).not.toHaveBeenCalled()
  })
})
