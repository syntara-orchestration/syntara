import { render, screen } from '@testing-library/react'
import { describe, it, expect } from 'vitest'
import { axe } from 'vitest-axe'

import { InputPendingBadge } from './InputPendingBadge'

describe('InputPendingBadge', () => {
  it('renders badge when input_pending is true', () => {
    render(<InputPendingBadge inputPending={true} />)
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()
  })

  it('does not render when input_pending is false', () => {
    render(<InputPendingBadge inputPending={false} />)
    expect(screen.queryByText('Waiting for input')).not.toBeInTheDocument()
  })

  it('does not render when input_pending is undefined', () => {
    render(<InputPendingBadge inputPending={undefined} />)
    expect(screen.queryByText('Waiting for input')).not.toBeInTheDocument()
  })

  it('renders with warning status and warning triangle icon', () => {
    render(<InputPendingBadge inputPending={true} />)

    // Check that the badge is rendered
    expect(screen.getByText('Waiting for input')).toBeInTheDocument()

    // Verify the warning triangle icon is present (accessible img role)
    expect(screen.getByRole('img', { hidden: true })).toBeInTheDocument()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<InputPendingBadge inputPending={true} />)
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
