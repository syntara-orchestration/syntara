import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { axe } from 'vitest-axe'

import { SynPageHeader } from './SynPageHeader'

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SynPageHeader', () => {
  it('renders string title as heading', () => {
    render(<SynPageHeader title="Test Title" />)

    expect(screen.getByRole('heading', { name: 'Test Title' })).toBeInTheDocument()
  })

  it('renders without toolbar when toolbar is omitted', () => {
    render(<SynPageHeader title="No Toolbar" />)

    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument()
  })

  it('renders toolbar actions', () => {
    render(
      <SynPageHeader
        title="With Actions"
        toolbar={
          <>
            <button type="button">Action 1</button>
            <button type="button">Action 2</button>
          </>
        }
      />
    )

    expect(screen.getByRole('button', { name: 'Action 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Action 2' })).toBeInTheDocument()
  })

  it('renders heading at h1 level', () => {
    render(<SynPageHeader title="Main Heading" />)

    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Main Heading')
  })

  it('does not render breadcrumbs when fewer than two items', () => {
    render(<SynPageHeader title="Page" breadcrumbs={[{ label: 'Only' }]} />)

    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Page' })).toBeInTheDocument()
  })

  it('renders breadcrumbs above the title when two or more items', () => {
    render(
      <SynPageHeader
        title="Create user"
        breadcrumbs={[
          { label: 'Access management', href: '/system-administration/access-management' },
          { label: 'Users', href: '/system-administration/access-management/users' },
          { label: 'Create user' },
        ]}
      />
    )

    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Users' })).toHaveAttribute(
      'href',
      '/system-administration/access-management/users'
    )
    expect(screen.getByRole('heading', { name: 'Create user' })).toBeInTheDocument()
  })

  it('renders doc link button when docLink is provided', () => {
    render(<SynPageHeader title="Workflows" docLink="https://docs.ansible.com/workflows" />)

    const link = screen.getByRole('link', { name: /View documentation/i })
    expect(link).toHaveAttribute('href', 'https://docs.ansible.com/workflows')
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('does not render doc link button when docLink is omitted', () => {
    render(<SynPageHeader title="Workflows" />)

    expect(screen.queryByRole('link', { name: /View documentation/i })).not.toBeInTheDocument()
  })

  it('renders titleAddons before the doc link', () => {
    render(
      <SynPageHeader
        title="worker-east-01"
        docLink="https://docs.example.com/execution-plane"
        titleAddons={<span>Default</span>}
      />
    )

    const title = screen.getByRole('heading', { level: 1, name: 'worker-east-01' })
    const addon = screen.getByText('Default')
    const docLink = screen.getByRole('link', { name: /View documentation/i })

    expect(title.compareDocumentPosition(addon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(addon.compareDocumentPosition(docLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps toolbar actions visible when the title is long', () => {
    const longTitle = 'Production MCP integration with an intentionally long name that should wrap in the header'

    render(
      <SynPageHeader
        title={longTitle}
        docLink="https://docs.example.com/integrations"
        breadcrumbs={[
          { label: 'Configuration', href: '/configuration' },
          { label: 'Integrations', href: '/configuration/integrations' },
          { label: longTitle },
        ]}
        toolbar={
          <>
            <button type="button">Enabled</button>
            <button type="button">Edit integration</button>
            <button type="button" aria-label="Integration actions">
              More
            </button>
          </>
        }
      />
    )

    expect(screen.getByRole('heading', { level: 1, name: longTitle })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit integration' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Integration actions' })).toBeVisible()
  })

  it('has no accessibility violations with breadcrumbs', async () => {
    const { container } = render(
      <SynPageHeader
        title="Settings"
        breadcrumbs={[
          { label: 'Configuration', href: '/configuration/integrations' },
          { label: 'Settings', href: '/system-administration/settings' },
          { label: 'System' },
        ]}
      />
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('preserves toolbar action order with project selector and multiple actions', () => {
    render(
      <SynPageHeader
        title="Workflows"
        projectSelector={<button type="button">Project: All projects</button>}
        toolbar={
          <>
            <button type="button">Import workflow</button>
            <button type="button">Create workflow</button>
            <button type="button" aria-label="Project actions">
              More
            </button>
          </>
        }
      />
    )

    expect(screen.getByRole('heading', { name: 'Workflows' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Project: All projects' })).toBeInTheDocument()
    const importBtn = screen.getByRole('button', { name: 'Import workflow' })
    const createBtn = screen.getByRole('button', { name: 'Create workflow' })
    const kebab = screen.getByRole('button', { name: 'Project actions' })
    expect(importBtn).toBeInTheDocument()
    expect(createBtn).toBeInTheDocument()
    expect(kebab).toBeInTheDocument()
    expect(importBtn.compareDocumentPosition(createBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(createBtn.compareDocumentPosition(kebab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('has no accessibility violations with multi-action toolbar and project selector', async () => {
    const { container } = render(
      <SynPageHeader
        title="Workflows"
        projectSelector={<button type="button">Project: All projects</button>}
        toolbar={
          <>
            <button type="button">Import workflow</button>
            <button type="button">Create workflow</button>
            <button type="button" aria-label="Project actions">
              More
            </button>
          </>
        }
      />
    )

    expect(await axe(container)).toHaveNoViolations()
  })
})
