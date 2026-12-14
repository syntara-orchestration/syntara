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
  it('shows only the waiting for input badge when a paused run is waiting on input', async () => {
    const { container } = renderHeader(true)

    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
    expect(screen.queryByText('Paused')).not.toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('shows Paused without the badge when the run is not waiting on input', () => {
    renderHeader(false)

    expect(screen.getByText('Paused')).toBeInTheDocument()
    expect(screen.queryByText('Waiting for input')).not.toBeInTheDocument()
  })
})
