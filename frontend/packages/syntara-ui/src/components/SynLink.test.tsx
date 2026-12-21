import { RhUiEditIcon } from '@patternfly/react-icons'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { getUserDetailDestination } from '../routes/access-management/accessManagementPaths'

import { SynLink } from './SynLink'
import type { SynLinkMenuItemProps } from './SynLink'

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

  it('renders without inline styling when isInline is false', () => {
    render(
      <SynLink to="/path" isInline={false}>
        Link
      </SynLink>
    )
    const link = screen.getByRole('link', { name: 'Link' })
    expect(link).toHaveClass('pf-v6-c-button', 'pf-m-link')
    expect(link).not.toHaveClass('pf-m-inline')
  })

  it('rejects button-only props on the menu item link type', () => {
    expectTypeOf<SynLinkMenuItemProps>().not.toHaveProperty('isInline')
    expectTypeOf<SynLinkMenuItemProps>().not.toHaveProperty('variant')
    expectTypeOf<SynLinkMenuItemProps>().not.toHaveProperty('icon')
    expectTypeOf<SynLinkMenuItemProps>().not.toHaveProperty('isAriaDisabled')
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

  it('renders a plain anchor without button styling when asMenuItem is true', () => {
    render(
      <SynLink to="/configuration/integrations/1/edit" asMenuItem>
        Edit integration
      </SynLink>
    )

    const link = screen.getByRole('link', { name: 'Edit integration' })
    expect(link).toHaveAttribute('href', '/configuration/integrations/1/edit')
    expect(link).not.toHaveClass('pf-v6-c-button')
  })

  it('forwards type to the anchor when asMenuItem is true', () => {
    render(
      <SynLink to="/path" asMenuItem type="button">
        Menu action
      </SynLink>
    )

    expect(screen.getByRole('link', { name: 'Menu action' })).toHaveAttribute('type', 'button')
  })

  it('renders icon and respects isAriaDisabled on the button-styled link', () => {
    render(
      <SynLink to="/path" icon={<RhUiEditIcon aria-hidden />} isAriaDisabled>
        Edit
      </SynLink>
    )

    const link = screen.getByRole('link', { name: 'Edit' })
    expect(link).toHaveAttribute('aria-disabled', 'true')
    expect(within(link).getByRole('img', { hidden: true })).toBeInTheDocument()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<SynLink to="/path">Accessible link</SynLink>)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('invokes custom onClick on modified navigation clicks', async () => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    render(
      <SynLink to="/path" onClick={onClick}>
        Link
      </SynLink>
    )

    await user.keyboard('{Control>}')
    await user.click(screen.getByRole('link', { name: 'Link' }))
    await user.keyboard('{/Control}')

    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
