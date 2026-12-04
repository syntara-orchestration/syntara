import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { SynLink } from './SynLink'

describe('SynLink', () => {
  it('renders as an anchor tag with the correct href', () => {
    render(<SynLink to="/some/path">Go somewhere</SynLink>)
    expect(screen.getByRole('link', { name: 'Go somewhere' })).toHaveAttribute('href', '/some/path')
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

  it('does not invoke custom onClick for modified navigation clicks', () => {
    const onClick = vi.fn()
    render(
      <SynLink to="/path" onClick={onClick}>
        Link
      </SynLink>
    )

    const link = screen.getByRole('link', { name: 'Link' })
    // eslint-disable-next-line testing-library/prefer-user-event -- mirrors Playwright-style modifier clicks (nativeEvent without modifier flags)
    fireEvent.click(link, { ctrlKey: true, nativeEvent: new Event('click') })

    expect(onClick).not.toHaveBeenCalled()
  })
})
