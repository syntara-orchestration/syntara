import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'

export type AAPSelectionStaleness = {
  /** True when the selected organization is absent from the loaded org list. */
  organization: boolean
  /** True when the selected template is absent from the loaded template list. */
  template: boolean
}

const NO_STALE: AAPSelectionStaleness = { organization: false, template: false }

/** The parts of the AAP browser result that staleness detection depends on. */
export type AAPStalenessBrowser = Pick<
  ReturnType<typeof useAAPBrowser>,
  'isActive' | 'error' | 'loadingOrgs' | 'loadingTemplates' | 'organizations' | 'templates'
>

/**
 * Determine which saved selections the currently loaded AAP resource lists no
 * longer offer.
 *
 * The lists are fetched per credential, so a selection that survives a
 * credential switch is retained, while one the new credential cannot see is
 * stale: a stale organization invalidates the template selection with it, and
 * a stale template clears only itself. Staleness is reported only on positive
 * evidence — never while lists are loading, while browsing is inactive, or
 * when a query has errored. The template flag additionally requires a
 * non-empty loaded list (an empty list may just mean the credential cannot
 * browse; the saved template reference is preserved so it can resolve later).
 * Transient failures surface through the browser error alert instead.
 */
export function getAAPSelectionStaleness(
  browser: AAPStalenessBrowser,
  selections: Readonly<{ selectedOrganization: string | undefined; selectedTemplateName: string | undefined }>
): AAPSelectionStaleness {
  const { isActive, error, loadingOrgs, loadingTemplates, organizations, templates } = browser

  if (!isActive || error || loadingOrgs || loadingTemplates) {
    return NO_STALE
  }

  // An organization list with no matching entries — including an empty one —
  // means the saved organization is not visible to this credential, so clear it.
  const organizationStale =
    !!selections.selectedOrganization && !organizations.some((org) => org.name === selections.selectedOrganization)

  // An empty template list carries no evidence of staleness: the saved template
  // reference is preserved (an imported workflow may still resolve its id later).
  const templateStale =
    !!selections.selectedTemplateName &&
    templates.length > 0 &&
    !templates.some((template) => template.name === selections.selectedTemplateName)

  return {
    organization: organizationStale,
    // The template flag is meaningless once the organization cascade clears it
    template: !organizationStale && templateStale,
  }
}
