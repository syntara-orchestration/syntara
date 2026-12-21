import { useEffect } from 'react'

import { useIsVersionView } from '../VersionViewContext'

import { getAAPSelectionStaleness, type AAPStalenessBrowser } from './aapSelectionStaleness'

export type AAPSelectionReconciliationOptions = Readonly<{
  /** Currently selected organization name; empty or undefined when none. */
  selectedOrganization: string | undefined
  /** Currently selected template name; empty or undefined when none. */
  selectedTemplateName: string | undefined
  /** Clear a stale organization selection and its downstream template cascade. */
  onStaleOrganization: () => void
  /** Clear a stale template selection; the organization is retained. */
  onStaleTemplate: () => void
}>

/**
 * Reconcile saved organization/template selections against the resource lists
 * loaded under the currently selected credential.
 *
 * When the credential changes, `useAAPBrowser` re-fetches its lists under the
 * new credential. Once those lists arrive, a selection the new credential can
 * no longer see is stale: a stale organization clears the whole cascade
 * (organization, template, prompt-on-launch overrides), while a stale template
 * clears only itself. Selections that remain visible are retained untouched.
 * Staleness is reported only on positive evidence — never while lists are
 * loading, browsing is inactive, or a query has errored.
 */
export function useAAPSelectionReconciliation(
  browser: AAPStalenessBrowser,
  {
    selectedOrganization,
    selectedTemplateName,
    onStaleOrganization,
    onStaleTemplate,
  }: AAPSelectionReconciliationOptions
): void {
  const isVersionView = useIsVersionView()

  const staleness = getAAPSelectionStaleness(browser, {
    selectedOrganization,
    selectedTemplateName,
  })

  useEffect(() => {
    // The read-only version view displays the saved selections exactly as
    // stored — never reconcile them against the live resource lists.
    if (isVersionView) return
    if (staleness.organization) onStaleOrganization()
    else if (staleness.template) onStaleTemplate()
  }, [staleness.organization, staleness.template, isVersionView, onStaleOrganization, onStaleTemplate])
}
