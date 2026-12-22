import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { AddStepSearchEmptyState } from './AddStepSearchEmptyState'

describe('AddStepSearchEmptyState', () => {
  it('renders the no-results message and clears search when requested', async () => {
    const user = userEvent.setup()
    const onClearSearch = vi.fn()

    render(<AddStepSearchEmptyState onClearSearch={onClearSearch} />)

    expect(screen.getByRole('heading', { name: 'No matching steps' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onClearSearch).toHaveBeenCalledTimes(1)
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<AddStepSearchEmptyState onClearSearch={vi.fn()} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
