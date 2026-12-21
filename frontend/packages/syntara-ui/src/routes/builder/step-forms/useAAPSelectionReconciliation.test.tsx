import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { VersionViewProvider } from '../VersionViewProvider'

import type { AAPStalenessBrowser } from './aapSelectionStaleness'
import { useAAPSelectionReconciliation } from './useAAPSelectionReconciliation'

const ORGS = [
  { id: 1, name: 'Org 1' },
  { id: 2, name: 'Org 2' },
]
const TEMPLATES = [{ id: 10, name: 'Template 1', description: null }]

function createBrowser(overrides: Partial<AAPStalenessBrowser> = {}): AAPStalenessBrowser {
  return {
    isActive: true,
    error: null,
    loadingOrgs: false,
    loadingTemplates: false,
    organizations: ORGS,
    templates: TEMPLATES,
    ...overrides,
  }
}

function renderReconciliation(
  overrides: Partial<Parameters<typeof useAAPSelectionReconciliation>[1]> = {},
  browserOverrides: Partial<AAPStalenessBrowser> = {},
  options: { versionView?: boolean } = {}
) {
  const props = {
    selectedOrganization: 'Org 1',
    selectedTemplateName: 'Template 1',
    onStaleOrganization: vi.fn(),
    onStaleTemplate: vi.fn(),
    ...overrides,
  }
  const browser = createBrowser(browserOverrides)

  const wrapper = options.versionView
    ? ({ children }: { children: React.ReactNode }) => (
        <VersionViewProvider value={true}>{children}</VersionViewProvider>
      )
    : undefined

  return renderHook((p) => useAAPSelectionReconciliation(browser, p), {
    initialProps: props,
    wrapper,
  })
}

describe('useAAPSelectionReconciliation', () => {
  it('does not call the callbacks when both selections are present', () => {
    const { result } = renderReconciliation()

    expect(result.current).toBeUndefined()
  })

  it('calls onStaleOrganization when the organization is not offered', () => {
    const onStaleOrganization = vi.fn()
    renderReconciliation({ onStaleOrganization, selectedOrganization: 'Gone Org' })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
  })

  it('calls onStaleTemplate when the template is not offered', () => {
    const onStaleTemplate = vi.fn()
    renderReconciliation({ onStaleTemplate, selectedTemplateName: 'Gone Template' })

    expect(onStaleTemplate).toHaveBeenCalledTimes(1)
  })

  it('does not call the template callback when the organization is stale', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()
    renderReconciliation({ onStaleOrganization, onStaleTemplate, selectedOrganization: 'Gone Org' })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness in the version view', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()

    renderReconciliation(
      { onStaleOrganization, onStaleTemplate, selectedOrganization: 'Gone Org' },
      {},
      { versionView: true }
    )

    expect(onStaleOrganization).not.toHaveBeenCalled()
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness while lists are loading', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()

    renderReconciliation(
      { onStaleOrganization, onStaleTemplate, selectedOrganization: 'Gone Org', selectedTemplateName: 'Gone Template' },
      { loadingOrgs: true, loadingTemplates: true }
    )

    expect(onStaleOrganization).not.toHaveBeenCalled()
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness when a query errored', () => {
    const onStaleOrganization = vi.fn()

    renderReconciliation({ onStaleOrganization, selectedOrganization: 'Gone Org' }, { error: new Error('boom') })

    expect(onStaleOrganization).not.toHaveBeenCalled()
  })

  it('does not report staleness while browsing is inactive', () => {
    const onStaleOrganization = vi.fn()

    renderReconciliation({ onStaleOrganization, selectedOrganization: 'Gone Org' }, { isActive: false })

    expect(onStaleOrganization).not.toHaveBeenCalled()
  })
})
