import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { VersionViewProvider } from '../VersionViewProvider'

import {
  useAAPSelectionReconciliation,
  type AAPReconciliationBrowser,
  type AAPSelectionReconciliationOptions,
} from './useAAPSelectionReconciliation'

const ORGS = [
  { id: 1, name: 'Org 1' },
  { id: 2, name: 'Org 2' },
]
const TEMPLATES = [{ id: 10, name: 'Template 1', description: null }]

function createBrowser(overrides: Partial<AAPReconciliationBrowser> = {}): AAPReconciliationBrowser {
  return {
    isActive: true,
    error: null,
    loadingOrgs: false,
    loadingTemplates: false,
    organizations: ORGS,
    templates: TEMPLATES,
    credentialId: 'cred-1',
    integrationId: undefined,
    orgSearch: '',
    templateSearch: '',
    ...overrides,
  }
}

function createOptions(overrides: Partial<AAPSelectionReconciliationOptions> = {}): AAPSelectionReconciliationOptions {
  return {
    selectedOrganization: 'Org 1',
    selectedTemplateName: 'Template 1',
    onStaleOrganization: vi.fn(),
    onStaleTemplate: vi.fn(),
    ...overrides,
  }
}

function mount(
  browserOverrides: Partial<AAPReconciliationBrowser> = {},
  optionOverrides: Partial<AAPSelectionReconciliationOptions> = {},
  options: { versionView?: boolean } = {}
) {
  const wrapper = options.versionView
    ? ({ children }: { children: React.ReactNode }) => (
        <VersionViewProvider value={true}>{children}</VersionViewProvider>
      )
    : undefined

  return renderHook(
    (p: { browser: AAPReconciliationBrowser; options: AAPSelectionReconciliationOptions }) =>
      useAAPSelectionReconciliation(p.browser, p.options),
    {
      initialProps: {
        browser: createBrowser(browserOverrides),
        options: createOptions(optionOverrides),
      },
      wrapper,
    }
  )
}

describe('useAAPSelectionReconciliation', () => {
  it('does not call the callbacks when both selections are present', () => {
    const { result } = mount()

    expect(result.current).toBeUndefined()
  })

  it('calls onStaleOrganization once when the organization is not offered', () => {
    const onStaleOrganization = vi.fn()
    mount({}, { selectedOrganization: 'Gone Org', onStaleOrganization })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
  })

  it('calls onStaleTemplate once when the template is not offered', () => {
    const onStaleTemplate = vi.fn()
    mount({}, { selectedTemplateName: 'Gone Template', onStaleTemplate })

    expect(onStaleTemplate).toHaveBeenCalledTimes(1)
  })

  it('does not call the template callback when the organization is stale', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()
    mount({}, { selectedOrganization: 'Gone Org', onStaleOrganization, onStaleTemplate })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('fires only once per credential binding even when the lists change', () => {
    const onStaleOrganization = vi.fn()
    const options = createOptions({ selectedOrganization: 'Gone Org', onStaleOrganization })

    const { rerender } = mount({ organizations: [], credentialId: 'cred-1' }, options)
    expect(onStaleOrganization).toHaveBeenCalledTimes(1)

    rerender({
      browser: createBrowser({ organizations: [], credentialId: 'cred-1' }),
      options,
    })
    rerender({
      browser: createBrowser({ organizations: ORGS, credentialId: 'cred-1' }),
      options,
    })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
  })

  it('reconciles again when the credential changes', () => {
    const onStaleOrganization = vi.fn()
    const options = createOptions({ selectedOrganization: 'Gone Org', onStaleOrganization })

    const { rerender } = mount({ organizations: [], credentialId: 'cred-1' }, options)
    expect(onStaleOrganization).toHaveBeenCalledTimes(1)

    rerender({
      browser: createBrowser({ organizations: [], credentialId: 'cred-2' }),
      options,
    })

    expect(onStaleOrganization).toHaveBeenCalledTimes(2)
  })

  it('reconciles again when the integration changes', () => {
    const onStaleOrganization = vi.fn()
    const options = createOptions({ selectedOrganization: 'Gone Org', onStaleOrganization })

    const { rerender } = mount({ organizations: [], credentialId: 'cred-1', integrationId: 'int-1' }, options)
    expect(onStaleOrganization).toHaveBeenCalledTimes(1)

    rerender({
      browser: createBrowser({ organizations: [], credentialId: 'cred-1', integrationId: 'int-1' }),
      options,
    })
    expect(onStaleOrganization).toHaveBeenCalledTimes(1)

    rerender({
      browser: createBrowser({ organizations: [], credentialId: 'cred-1', integrationId: 'int-2' }),
      options,
    })

    expect(onStaleOrganization).toHaveBeenCalledTimes(2)
  })

  it('defers clearing while an organization search is active, then reconciles when it clears', () => {
    const onStaleOrganization = vi.fn()
    const options = createOptions({ selectedOrganization: 'Gone Org', onStaleOrganization })

    const { rerender } = mount({ organizations: [], orgSearch: 'eng' }, options)
    expect(onStaleOrganization).not.toHaveBeenCalled()

    // Search clears; full list is back and the selection is still absent.
    rerender({
      browser: createBrowser({ organizations: [], orgSearch: '' }),
      options,
    })

    expect(onStaleOrganization).toHaveBeenCalledTimes(1)
  })

  it('defers clearing while a template search is active', () => {
    const onStaleTemplate = vi.fn()

    mount({ templates: [], templateSearch: 'rip' }, { selectedTemplateName: 'Template 1', onStaleTemplate })

    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness in the version view', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()

    mount(
      { organizations: [] },
      { selectedOrganization: 'Gone Org', onStaleOrganization, onStaleTemplate },
      { versionView: true }
    )

    expect(onStaleOrganization).not.toHaveBeenCalled()
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness while lists are loading', () => {
    const onStaleOrganization = vi.fn()
    const onStaleTemplate = vi.fn()

    mount(
      { loadingOrgs: true, loadingTemplates: true },
      { selectedOrganization: 'Gone Org', selectedTemplateName: 'Gone Template', onStaleOrganization, onStaleTemplate }
    )

    expect(onStaleOrganization).not.toHaveBeenCalled()
    expect(onStaleTemplate).not.toHaveBeenCalled()
  })

  it('does not report staleness when a query errored', () => {
    const onStaleOrganization = vi.fn()
    mount({ error: new Error('boom') }, { selectedOrganization: 'Gone Org', onStaleOrganization })

    expect(onStaleOrganization).not.toHaveBeenCalled()
  })

  it('does not report staleness while browsing is inactive', () => {
    const onStaleOrganization = vi.fn()
    mount({ isActive: false }, { selectedOrganization: 'Gone Org', onStaleOrganization })

    expect(onStaleOrganization).not.toHaveBeenCalled()
  })
})
