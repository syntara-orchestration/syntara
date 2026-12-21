import { describe, expect, it } from 'vitest'

import { getAAPSelectionStaleness, type AAPStalenessBrowser } from './aapSelectionStaleness'

const ORGS = [
  { id: 1, name: 'Org 1' },
  { id: 2, name: 'Org 2' },
]
const TEMPLATES = [
  { id: 10, name: 'Template 1', description: null },
  { id: 11, name: 'Template 2', description: null },
]

function createStalenessBrowser(overrides: Partial<AAPStalenessBrowser> = {}): AAPStalenessBrowser {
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

const SELECTIONS = { selectedOrganization: 'Org 1', selectedTemplateName: 'Template 1' }

describe('getAAPSelectionStaleness', () => {
  it('reports nothing when both selections are present in the loaded lists', () => {
    expect(getAAPSelectionStaleness(createStalenessBrowser(), SELECTIONS)).toEqual({
      organization: false,
      template: false,
    })
  })

  it('reports a stale organization and suppresses the template flag for the cascade', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser(), {
      selectedOrganization: 'Gone Org',
      selectedTemplateName: 'Gone Template',
    })

    expect(staleness).toEqual({ organization: true, template: false })
  })

  it('reports a stale template while the organization stays valid', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser(), {
      ...SELECTIONS,
      selectedTemplateName: 'Gone Template',
    })

    expect(staleness).toEqual({ organization: false, template: true })
  })

  it('reports nothing while lists are loading', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser({ loadingOrgs: true, loadingTemplates: true }), {
      selectedOrganization: 'Gone Org',
      selectedTemplateName: 'Gone Template',
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })

  it('reports nothing when a query has errored', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser({ error: new Error('upstream unavailable') }), {
      selectedOrganization: 'Gone Org',
      selectedTemplateName: 'Template 1',
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })

  it('reports nothing while browsing is inactive', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser({ isActive: false }), {
      selectedOrganization: 'Gone Org',
      selectedTemplateName: 'Template 1',
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })

  it('reports nothing when no selection is present', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser(), {
      selectedOrganization: undefined,
      selectedTemplateName: undefined,
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })

  it('treats empty-string selections as absent', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser(), {
      selectedOrganization: '',
      selectedTemplateName: '',
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })

  it('reports a stale organization but keeps the template when the org list is empty', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser({ organizations: [], templates: [] }), {
      selectedOrganization: 'Gone Org',
      selectedTemplateName: 'Gone Template',
    })

    expect(staleness).toEqual({ organization: true, template: false })
  })

  it('reports nothing for the template while the loaded template list is empty', () => {
    const staleness = getAAPSelectionStaleness(createStalenessBrowser({ templates: [] }), {
      selectedOrganization: 'Org 1',
      selectedTemplateName: 'Gone Template',
    })

    expect(staleness).toEqual({ organization: false, template: false })
  })
})
