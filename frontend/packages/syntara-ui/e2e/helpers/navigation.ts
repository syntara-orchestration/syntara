import { type Page, expect, toAppUrl } from '../fixtures'

/**
 * Navigate by clicking the sidebar link instead of page.goto. A full page
 * reload re-runs the app's auth/permission bootstrap — a burst of can_i
 * requests that can take tens of seconds when parallel workers share one API —
 * while sidebar navigation reuses the logged-in session and skips it.
 */
export async function navigateViaSidebar(page: Page, linkName: string, path: string): Promise<void> {
  const sidebar = page.getByRole('navigation', { name: 'Main navigation' })
  await sidebar.getByRole('link', { name: linkName, exact: true }).click()
  await expect(page).toHaveURL(toAppUrl(path))
  // The app-level loading overlay can still be up right after login (the
  // nav shell renders before the permission bootstrap finishes), and under
  // parallel load it may take many seconds to clear. Wait for the route to
  // settle so callers' assertions start from rendered content.
  await expect(page.getByLabel('Loading')).toHaveCount(0, { timeout: 30_000 })
  // page.goto wiped app-global toasts on every navigation; client-side
  // navigation preserves them for their 8s auto-dismiss lifetime. A lingering
  // toast both overlays the route (PF6 toasts intercept pointer events over
  // the content beneath) and its close button ("Close Success alert: alert:
  // Credential created") matches non-exact role-name locators such as
  // getByRole('button', { name: 'Create' }). Close whatever is still mounted
  // so callers start from the clean route state a full reload used to give.
  const toastCloseButtons = page.locator(
    '.pf-v6-c-alert-group [data-ouia-component-type="PF6/Alert"] button[aria-label^="Close "]'
  )
  for (const close of await toastCloseButtons.all()) {
    // The toast may auto-dismiss between resolving the list and clicking.
    await close.click({ timeout: 2_000 }).catch(() => {})
  }
}
