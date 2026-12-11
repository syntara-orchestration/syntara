import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { getUserDetailDestination } from '../routes/access-management/accessManagementPaths'

import { SynLink } from './SynLink'

describe('SynLink', () => {
  it('renders as an anchor tag with the correct href', () => {
    render(<SynLink to="/some/path">Go somewhere</SynLink>)
    expect(screen.getByRole('link', { name: 'Go somewhere' })).toHaveAttribute('href', '/some/path')
  })

  it('resolves params from a typed route destination', () => {
    render(<SynLink to={getUserDetailDestination('u-123')}>User detail</SynLink>)
    expect(screen.getByRole('link', { name: 'User detail' })).toHaveAttribute(
      'href',
      '/system-administration/access-management/users/u-123'
    )
  })

  it('allows a typed destination to receive keyboard focus', async () => {
    const user = userEvent.setup()
    render(<SynLink to={getUserDetailDestination('u-123')}>User detail</SynLink>)

    await user.tab()
    expect(screen.getByRole('link', { name: 'User detail' })).toHaveFocus()
  })

  it('applies PatternFly link button classes', () => {
    render(<SynLink to="/path">Link</SynLink>)
    const link = screen.getByRole('link', { name: 'Link' })
    expect(link).toHaveClass('pf-v6-c-button', 'pf-m-link', 'pf-m-inline')
  })

  it('renders the primary variant as a link with primary button styling', () => {
    render(
      <SynLink to="/workflow-builder/new" variant="primary">
        Create workflow
      </SynLink>
    )

    const link = screen.getByRole('link', { name: 'Create workflow' })
    expect(link).toHaveAttribute('href', '/workflow-builder/new')
    expect(link).toHaveClass('pf-v6-c-button', 'pf-m-primary')
    expect(link).not.toHaveClass('pf-m-inline')
  })

  it('merges custom className with PatternFly classes', () => {
    render(
      <SynLink to="/path" className="my-class">
        Link
      </SynLink>
    )
    const link = screen.getByRole('link', { name: 'Link' })
    expect(link).toHaveClass('pf-v6-c-button', 'pf-m-link', 'pf-m-inline', 'my-class')
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<SynLink to="/path">Accessible link</SynLink>)
    expect(await axe(container)).toHaveNoViolations()
  })
})
