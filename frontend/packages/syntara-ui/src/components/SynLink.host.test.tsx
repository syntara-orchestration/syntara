import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { SynLink } from './SynLink'

describe('SynLink host rendering', () => {
  it('renders non-link button variants as inline when variant is link', () => {
    render(
      <SynLink to="/secondary" variant="secondary">
        Secondary action
      </SynLink>
    )

    const link = screen.getByRole('link', { name: 'Secondary action' })
    expect(link).toHaveClass('pf-m-secondary')
    expect(link).not.toHaveClass('pf-m-inline')
  })
})
