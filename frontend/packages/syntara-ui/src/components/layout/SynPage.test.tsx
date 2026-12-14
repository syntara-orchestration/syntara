import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { SYN_COMPACT_PAGE_CHROME_CLASS, SynPage, SynPageBody } from './SynPage'

describe('SynPage', () => {
  it('renders children', () => {
    render(
      <SynPage>
        <div data-testid="child">Child Content</div>
      </SynPage>
    )

    expect(screen.getByTestId('child')).toBeInTheDocument()
    expect(screen.getByText('Child Content')).toBeInTheDocument()
  })

  it('renders multiple children', () => {
    render(
      <SynPage>
        <div data-testid="child1">First</div>
        <div data-testid="child2">Second</div>
        <div data-testid="child3">Third</div>
      </SynPage>
    )

    expect(screen.getByTestId('child1')).toBeInTheDocument()
    expect(screen.getByTestId('child2')).toBeInTheDocument()
    expect(screen.getByTestId('child3')).toBeInTheDocument()
  })

  it('applies compact page chrome by default', () => {
    render(
      <SynPage>
        <div data-testid="syn-page-child">Content</div>
      </SynPage>
    )

    /* eslint-disable testing-library/no-node-access -- Stack root has no accessible role; class is the contract for AppShell `:has()`. */
    const stack = screen.getByTestId('syn-page-child').parentElement
    /* eslint-enable testing-library/no-node-access */
    expect(stack).toHaveClass(SYN_COMPACT_PAGE_CHROME_CLASS)
  })

  it('omits compact chrome when spaciousPageChrome is set', () => {
    render(
      <SynPage spaciousPageChrome>
        <div data-testid="syn-page-child">Content</div>
      </SynPage>
    )

    /* eslint-disable testing-library/no-node-access -- Stack root has no accessible role; class is the contract for AppShell `:has()`. */
    const stack = screen.getByTestId('syn-page-child').parentElement
    /* eslint-enable testing-library/no-node-access */
    expect(stack).not.toHaveClass(SYN_COMPACT_PAGE_CHROME_CLASS)
  })

  it('SynPageBody renders a filled stack item for main column content', () => {
    render(
      <SynPage>
        <SynPageBody data-testid="app-page-main">
          <div data-testid="main-region">Main</div>
        </SynPageBody>
      </SynPage>
    )

    expect(screen.getByTestId('main-region')).toBeInTheDocument()
    expect(screen.getByTestId('app-page-main')).toHaveClass('pf-m-fill')
  })

  it('SynPageBody applies centered flex layout when isCentered is set', () => {
    render(
      <SynPage>
        <SynPageBody data-testid="app-page-main" isCentered>
          <div>Centered</div>
        </SynPageBody>
      </SynPage>
    )

    expect(screen.getByTestId('app-page-main')).toHaveStyle({
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    })
  })

  describe('Accessibility', () => {
    it('has no accessibility violations when SynPage wraps SynPageBody', async () => {
      const { container } = render(
        <SynPage>
          <SynPageBody>
            <main>
              <h1>Page title</h1>
              <p>Body</p>
            </main>
          </SynPageBody>
        </SynPage>
      )
      const results = await axe(container)
      expect(results).toHaveNoViolations()
    })
  })
})
