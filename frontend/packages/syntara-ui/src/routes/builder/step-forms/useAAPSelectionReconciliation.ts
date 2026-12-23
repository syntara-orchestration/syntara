import { useEffect, useRef } from 'react'

import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'
import { useIsVersionView } from '../VersionViewContext'

import { getAAPSelectionStaleness } from './aapSelectionStaleness'

export type AAPReconciliationBrowser = Pick<
  ReturnType<typeof useAAPBrowser>,
  | 'isActive'
  | 'error'
  | 'loadingOrgs'
  | 'loadingTemplates'
  | 'organizations'
  | 'templates'
  | 'credentialId'
  | 'integrationId'
  | 'orgSearch'
  | 'templateSearch'
>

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
 * Clearing is bound to the credential/integration binding changing — not to
 * continuous list membership. The browser's lists are only a valid judgment
 * base when they cover the full, unsearched scope: a typeahead search already
 * narrowed them, so a search that omits the saved selection must never wipe
 * it. The binding is reconciled once; the ref records which binding was last
 * reconciled so list refreshes under the same binding never wipe a selection.
 * Staleness is reported only on positive evidence — never in the read-only
 * version view, while a search is active, while lists are loading, while
 * browsing is inactive, or when a query has errored.
 */
export function useAAPSelectionReconciliation(
  browser: AAPReconciliationBrowser,
  {
    selectedOrganization,
    selectedTemplateName,
    onStaleOrganization,
    onStaleTemplate,
  }: AAPSelectionReconciliationOptions
): void {
  const isVersionView = useIsVersionView()
  const reconciledKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (isVersionView) return
    if (browser.orgSearch || browser.templateSearch) return

    const reconciliationKey = `${browser.credentialId ?? ''}|${browser.integrationId ?? ''}`
    if (reconciledKeyRef.current === reconciliationKey) return
    if (!browser.isActive || browser.loadingOrgs || browser.loadingTemplates || browser.error) return

    const staleness = getAAPSelectionStaleness(browser, {
      selectedOrganization,
      selectedTemplateName,
    })

    if (staleness.organization) {
      onStaleOrganization()
      reconciledKeyRef.current = reconciliationKey
    } else if (staleness.template) {
      onStaleTemplate()
      reconciledKeyRef.current = reconciliationKey
    }
  }, [
    isVersionView,
    browser,
    browser.orgSearch,
    browser.templateSearch,
    selectedOrganization,
    selectedTemplateName,
    onStaleOrganization,
    onStaleTemplate,
  ])
}
