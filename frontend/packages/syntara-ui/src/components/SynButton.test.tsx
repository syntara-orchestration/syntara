import { render, screen } from '@testing-library/react'

import { SynButton } from './SynButton'

describe('SynButton', () => {
  it('renders with compact size by default', () => {
    render(<SynButton variant="primary">Save</SynButton>)
    const button = screen.getByRole('button', { name: 'Save' })
    expect(button.className).toMatch(/pf-m-sm/)
  })

  it('uses default size for control variant to match input group height', () => {
    render(<SynButton variant="control" aria-label="Apply filter" icon={null} />)
    const button = screen.getByRole('button', { name: 'Apply filter' })
    expect(button.className).not.toMatch(/pf-m-sm/)
  })

  it('allows overriding size', () => {
    render(
      <SynButton variant="primary" size="lg">
        Large
      </SynButton>
    )
    const button = screen.getByRole('button', { name: 'Large' })
    expect(button.className).toMatch(/pf-m-display-lg/)
  })
})
