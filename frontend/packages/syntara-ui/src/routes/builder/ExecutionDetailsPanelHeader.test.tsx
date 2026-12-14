import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { RunDetailsPanelHeader } from './ExecutionDetailsPanelHeader'

function renderHeader(inputPending: boolean) {
  return render(
    <RunDetailsPanelHeader
      execution={{ status: 'paused', input_pending: inputPending }}
      isRunning
      viewMode="overview"
      onViewModeChange={vi.fn()}
    />
  )
}

describe('RunDetailsPanelHeader', () => {
  it('shows the waiting for input badge when the run is waiting on input', async () => {
    const { container } = renderHeader(true)

    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('omits the waiting for input badge otherwise', () => {
    renderHeader(false)

    expect(screen.queryByText('Waiting for input')).not.toBeInTheDocument()
  })
})
