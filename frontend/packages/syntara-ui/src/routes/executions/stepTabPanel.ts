/**
 * Tab/panel ARIA helpers for the step-detail view. Kept in a plain module (not the
 * component file) so the component files export only components (react-refresh) and
 * the panel component stays within its line/complexity budget.
 */

/** Shared id of the tab panel each step-detail tab controls (via aria-controls). */
export function stepTabPanelId(idBase: string): string {
  return `${idBase}-panel`
}

/**
 * ARIA props for the shared step-detail content region. When the step has tabs,
 * the region is the tabs' panel (role=tabpanel). It names itself with `aria-label`
 * (the active tab's key) rather than `aria-labelledby`: PatternFly generates tab
 * button ids with an internal, unpredictable counter (`pf-tab-{eventKey}-{uid}`),
 * so an `aria-labelledby` reference to a tab button cannot be formed reliably from
 * outside PF. Mirrors the SynUrlTabs standalone-tabpanel pattern. The tab points
 * back at this region via aria-controls (stepTabPanelId).
 */
export function stepTabPanelAttrs(
  hasTabs: boolean,
  idBase: string,
  activeTab: string
): { id: string; role: 'tabpanel'; 'aria-label': string } | Record<string, never> {
  if (!hasTabs) return {}
  return {
    id: stepTabPanelId(idBase),
    role: 'tabpanel',
    'aria-label': activeTab,
  }
}
