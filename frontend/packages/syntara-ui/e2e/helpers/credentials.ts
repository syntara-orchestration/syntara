import { type Locator, type Response } from '@playwright/test'

import { regExpPrefixMatch } from '../../src/utils/escapeRegExp'
import { expect, type Page, toAppUrl } from '../fixtures'
import {
  apiRequest,
  createCredentialViaApi,
  deleteCredentialViaApi,
  ensureProject,
  listCredentialsByName,
} from '../utils/api'

import { buildUniqueName, selectFirstProject } from './workflows'

/** PatternFly SelectOption descriptions are included in the option accessible name. */
export function credentialTypeOptionName(typeName: string): RegExp {
  return regExpPrefixMatch(typeName)
}

/**
 * Select a credential type from the PF6 Select dropdown.
 *
 * The credential type field uses a PF6 `Select` component (button toggle +
 * dropdown menu) instead of a native `<select>`. Interaction requires
 * clicking the toggle button to open the menu, then clicking the desired
 * option. The menu is portaled to the document body (PatternFly default),
 * so options are queried from the page rather than the modal container.
 *
 * Two races have produced hard failures in CI, both worked around here:
 *
 * 1. `/credential_types` may still be in flight when the caller opens the
 *    modal. Clicking the toggle then opens a menu whose list is empty or
 *    remounts when the data lands, concurrently selecting `types[0]` and
 *    re-rendering the open form.
 * 2. A modal re-render while the menu is open can corrupt the portaled
 *    menu's accessibility state (patternfly/patternfly-react#12751): the
 *    menu stays painted but role+name lookups never resolve again, so an
 *    unbounded click starves the whole test budget.
 *
 * The helper therefore gates on the type list being loaded before opening,
 * and makes the open→pick sequence bounded and retriable: a raced attempt
 * is closed and reopened instead of starved. A fresh open rebuilds a
 * healthy menu.
 */
const CREDENTIAL_TYPE_PICK_TIMEOUT_MS = 10_000
const CREDENTIAL_TYPE_MAX_ATTEMPTS = 3

export async function selectCredentialType(container: Locator, typeName: string): Promise<void> {
  const page = container.page()
  const typeToggle = container.getByRole('button', { name: 'Credential type', exact: true })

  // Race 1 gate: interactive and loaded before the menu is opened.
  await expect(typeToggle).toBeVisible()
  await expect(typeToggle).toBeEnabled({ timeout: 15_000 })
  await expect(typeToggle).not.toContainText('Loading types', { timeout: 15_000 })

  for (let attempt = 1; ; attempt++) {
    await expect(typeToggle).toHaveAttribute('aria-expanded', 'false')
    await typeToggle.click()
    await expect(typeToggle).toHaveAttribute('aria-expanded', 'true')

    const option = page.getByRole('option', { name: credentialTypeOptionName(typeName) })
    try {
      await option.click({ timeout: CREDENTIAL_TYPE_PICK_TIMEOUT_MS })
      return
    } catch (error) {
      if (attempt >= CREDENTIAL_TYPE_MAX_ATTEMPTS) {
        const bodyMenus = await page.evaluate(() =>
          Array.from(document.body.children)
            .filter((c) => (c.className || '').toString().includes('pf-v6-c-menu'))
            .map((c) => ({
              ariaHidden: c.getAttribute('aria-hidden'),
              popperPlacement: c.getAttribute('data-popper-placement'),
            }))
        )
        throw new Error(
          `selectCredentialType('${typeName}') failed after ${CREDENTIAL_TYPE_MAX_ATTEMPTS} attempts. ` +
            `Body-level popper menus after the last failure: ${JSON.stringify(bodyMenus)}`,
          { cause: error }
        )
      }
      // Race 2 recovery: whatever state the modal re-render left the menu
      // in, close it and reopen — a fresh open rebuilds a healthy menu.
      await page.keyboard.press('Escape')
      if ((await typeToggle.getAttribute('aria-expanded')) === 'true') {
        await typeToggle.click()
      }
      await expect(typeToggle).toHaveAttribute('aria-expanded', 'false', { timeout: 5_000 })
    }
  }
}

/** Secret fields use `aria-label` on the input (password role is not always `textbox`). */
export function credentialSecretInput(modal: Locator, fieldLabel: string) {
  return modal.locator(`input[aria-label="${fieldLabel}"]`)
}

/** Per-field show/hide control labels include the field name (e.g. "Show Token secret"). */
export function credentialSecretToggle(modal: Locator, fieldLabel: string) {
  return modal.getByRole('button', {
    name: new RegExp(`Show ${fieldLabel} secret|Hide ${fieldLabel} secret`),
  })
}

/** Wait until `/credential_types` has loaded and the type select is interactive. */
export async function waitForCredentialTypeSelectReady(modal: Locator) {
  const typeToggle = modal.getByRole('button', { name: 'Credential type', exact: true })
  await expect(typeToggle).toBeVisible()
  await expect(typeToggle).toBeEnabled({ timeout: 15_000 })
}

/** Wait until dynamic inputs for the selected type are rendered. */
export async function waitForCredentialFormTypesReady(modal: Locator, fieldLabel = 'Token') {
  await waitForCredentialTypeSelectReady(modal)
  await expect(credentialSecretInput(modal, fieldLabel)).toBeVisible({ timeout: 15_000 })
}

/** Fill a dynamic secret field (password inputs are not `textbox` role). */
export async function fillCredentialSecret(modal: Locator, fieldLabel: string, value: string) {
  const input = credentialSecretInput(modal, fieldLabel)
  await input.click()
  await input.fill(value)
}

/** Ensure inline create modal has a project (UI label can lag behind defaultProjectId). */
export async function ensureInlineCredentialProjectSelected(modal: Locator, page: Page, projectName?: string) {
  const projectToggle = modal.getByRole('button', { name: 'Credential project', exact: true })
  await expect(projectToggle).toBeVisible()
  await expect(projectToggle).not.toContainText('Loading projects', { timeout: 20_000 })

  if (projectName) {
    await projectToggle.click()
    await page.getByRole('option', { name: projectName, exact: true }).click()
    await expect(projectToggle).toContainText(projectName, { timeout: 15_000 })
    return
  }

  const label = (await projectToggle.textContent()) ?? ''
  if (!label.includes('Select a project')) return

  await projectToggle.click()

  const preferred = page.getByRole('option', { name: /^default(\s|$)/ })
  if ((await preferred.count()) > 0) {
    await preferred.click()
    return
  }

  const realOptions = page.getByRole('option').filter({ hasNotText: /Create project|View more/i })
  await realOptions.first().waitFor({ state: 'visible', timeout: 15_000 })
  await realOptions.first().click()

  await expect(projectToggle).not.toContainText('Select a project', { timeout: 15_000 })
}

/** Open the Create Credential modal and return the dialog locator. */
export async function openCreateModal(app: Page) {
  await goToCredentialsList(app, { ensureCreateEnabled: true })
  await app.getByRole('button', { name: 'Create credential' }).first().click()
  const modal = app.getByRole('dialog')
  await expect(modal).toBeVisible()
  return modal
}

/** Navigate to the credentials list page and wait for it to load */
export async function goToCredentialsList(app: Page, options?: { ensureCreateEnabled?: boolean }) {
  if (options?.ensureCreateEnabled) {
    await ensureProject(app)
  }

  await app.goto(toAppUrl('/configuration/credentials'))
  // Page title — not the dock nav child link (hidden when Configuration is collapsed).
  await expect(app.getByRole('heading', { level: 1, name: 'Credentials' })).toBeVisible({ timeout: 20_000 })

  if (!options?.ensureCreateEnabled) return

  const createBtn = app.getByRole('button', { name: 'Create credential' }).first()
  await createBtn.waitFor({ state: 'visible', timeout: 10_000 })

  // Select a project so the Create Credential modal's Project field is pre-populated
  await selectFirstProject(app)
}

/**
 * Create a test credential — tries UI first, falls back to API.
 * Returns { name, id } for cleanup.
 */
export async function createTestCredential(
  app: Page,
  options: { prefix?: string; enabled?: boolean } = {}
): Promise<{ name: string; id: string | null }> {
  const name = buildUniqueName(options.prefix ?? 'e2e-cred')

  const project = await ensureProject(app)
  if (project) {
    const credId = await createCredentialViaApi(app, { name, projectId: project.id })
    if (credId) {
      if (options.enabled === false) {
        const resp = await apiRequest(app, 'patch', `/credentials/${credId}`, {
          data: { enabled: false },
        })
        if (!resp.ok()) {
          await disableCredential(app, name)
        }
      }
      return { name, id: credId }
    }
  }

  const uiCreated = await createTestCredentialViaUi(app, name)
  if (!uiCreated) {
    throw new Error(`Cannot create credential "${name}" via API or UI`)
  }

  if (options.enabled === false) {
    await disableCredential(app, name)
  }
  return { name, id: null }
}

async function createTestCredentialViaUi(app: Page, name: string): Promise<boolean> {
  try {
    await goToCredentialsList(app, { ensureCreateEnabled: true })
    await app.getByRole('button', { name: 'Create credential' }).first().click()

    const modal = app.getByRole('dialog')
    await modal.getByRole('textbox', { name: 'Credential name' }).fill(name)
    await selectCredentialType(modal, 'HTTP Bearer Token')
    await modal.getByRole('textbox', { name: 'Token' }).fill('e2e-test-token')
    await modal.getByRole('button', { name: 'Create credential' }).click()
    await expect(app.getByText('Credential created')).toBeVisible()
    return true
  } catch {
    return false
  }
}

/** Per-attempt budget for the enable/disable PATCH to come back. */
const CREDENTIAL_PATCH_TIMEOUT = 20_000

/** The PATCH that the Enabled switch issues (`PATCH /api/v1/credentials/{id}`). */
export function isCredentialPatchResponse(response: Response): boolean {
  return (
    response.request().method() === 'PATCH' && /\/api\/v1\/credentials\/[^/]+$/.test(new URL(response.url()).pathname)
  )
}

/** Wait until the usage checks finish so the Disable action is actually clickable. */
export async function waitForDisableDialogReady(dialog: Locator, credentialName?: string): Promise<void> {
  await expect(dialog.getByText('Disable credential?')).toBeVisible()
  // The spinner only clears once the affected-workflows and affected-integrations
  // API calls both resolve — give it extra time under CI load
  await expect(dialog.getByText(/Checking for workflows and integrations/)).toHaveCount(0, {
    timeout: 25_000,
  })
  if (credentialName) {
    await expect(dialog.getByText(new RegExp(credentialName))).toBeVisible()
  }
  await expect(dialog.getByRole('button', { name: 'Disable credential' })).toBeEnabled()
}

/** Per-attempt budget for landing the Enabled switch click. */
const DISABLE_TOGGLE_CLICK_TIMEOUT = 5_000
/** Per-attempt budget for the confirmation dialog to appear after the click. */
const DISABLE_DIALOG_TIMEOUT = 5_000
/** Total budget for getting the confirmation dialog open. */
const DISABLE_DIALOG_RETRY_TIMEOUT = 30_000

/**
 * Flip a credential's Enabled switch from its list row and return the disable
 * confirmation dialog, ready to act on.
 *
 * PatternFly's `Switch` hides its `<input>` behind a styled span, so every caller
 * has to click it with `force: true` — which skips the actionability wait
 * entirely, including the stability check that would otherwise have held the
 * click until the row stopped moving. The row is re-rendered whenever the
 * credentials query resolves, and `filterCredentialByName` returns as soon as it
 * has pressed *Apply filter*, without waiting for the filtered page to land. A
 * forced click inside that window hits a row React is replacing: no `onChange`
 * runs, no dialog opens, and the caller fails up to 25s later inside
 * `waitForDisableDialogReady` on a dialog that was never there.
 *
 * Re-opening on a miss is the same remedy `triggerVerifyWorkflow` uses for the
 * builder kebab. The click is skipped whenever the dialog is already up, so a
 * slow open is waited out rather than toggled back — `openDisableDialog` is
 * idempotent, but a second forced click would land on the modal backdrop.
 */
export async function openDisableDialogFromRow(app: Page, row: Locator, credentialName?: string): Promise<Locator> {
  const dialog = app.getByRole('dialog')
  const title = dialog.getByText('Disable credential?')

  await expect(async () => {
    if (!(await title.isVisible().catch(() => false))) {
      await expect(row).toBeVisible({ timeout: DISABLE_TOGGLE_CLICK_TIMEOUT })
      // Swallow the click failure: Playwright retries a click on its own when the
      // element detaches, so an unbounded one would sit inside a single attempt
      // for the whole retry budget instead of letting `toPass` start over.
      await row
        .getByRole('switch')
        .click({ force: true, timeout: DISABLE_TOGGLE_CLICK_TIMEOUT })
        .catch(() => {})
    }
    await expect(title).toBeVisible({ timeout: DISABLE_DIALOG_TIMEOUT })
  }).toPass({ timeout: DISABLE_DIALOG_RETRY_TIMEOUT, intervals: [500, 1_000, 2_000] })

  await waitForDisableDialogReady(dialog, credentialName)
  return dialog
}

/**
 * Flip a credential's Enabled switch off from its list row, returning once the
 * server has recorded it.
 *
 * The switch is driven by `useOptimisticCredentialEnabled`, a correct React 19
 * `useOptimistic` + `startTransition` Action: it flips the UI *before* the PATCH
 * is issued and rolls back on failure. So `not.toBeChecked()` is satisfied by
 * optimistic state alone, and any navigation that follows tears the document
 * down mid-request — the server never records the change, and because
 * `queryClient` sets no `staleTime` the return trip refetches and renders the
 * credential still enabled.
 *
 * The response wait is armed immediately before the Disable click, not before
 * the toggle click: between the two sits the affected-workflows and
 * affected-integrations usage check, which is budgeted 25s on its own and would
 * otherwise consume most of this wait.
 */
export async function disableCredentialFromRow(app: Page, row: Locator): Promise<void> {
  const dialog = await openDisableDialogFromRow(app, row)

  const patchDone = app.waitForResponse(isCredentialPatchResponse, { timeout: CREDENTIAL_PATCH_TIMEOUT })
  await dialog.getByRole('button', { name: 'Disable credential' }).click()

  const response = await patchDone
  expect(response.ok(), `PATCH /credentials returned ${response.status()}`).toBe(true)
  await expect(dialog).not.toBeVisible()
  await expect(row.getByRole('switch')).not.toBeChecked()
}

async function disableCredential(app: Page, name: string): Promise<void> {
  await goToCredentialsList(app)
  await filterCredentialByName(app, name)
  await disableCredentialFromRow(app, app.getByRole('row', { name: new RegExp(name) }))
}

/**
 * Delete a credential by name via the authenticated API (best-effort cleanup).
 */
export async function deleteCredentialByName(app: Page, name: string) {
  if (app.isClosed()) return
  try {
    const credentials = await listCredentialsByName(app, name)
    for (const cred of credentials) {
      await deleteCredentialViaApi(app, cred.id)
    }
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Delete a credential by ID via the API (best-effort cleanup).
 */
export async function deleteCredentialById(app: Page, credentialId: string | null) {
  if (!credentialId || app.isClosed()) return
  await deleteCredentialViaApi(app, credentialId)
}

/**
 * Create a credential of any type via the UI.
 * Navigates to credentials list, opens create modal, fills fields, and submits.
 */
export async function createCredentialOfTypeViaUI(
  app: Page,
  options: {
    name: string
    type: string
    fields: Record<string, string>
  }
) {
  await goToCredentialsList(app, { ensureCreateEnabled: true })
  await app.getByRole('button', { name: 'Create credential' }).first().click()

  const modal = app.getByRole('dialog')
  await modal.getByRole('textbox', { name: 'Credential name' }).fill(options.name)
  await selectCredentialType(modal, options.type)

  for (const [fieldName, value] of Object.entries(options.fields)) {
    await modal.getByRole('textbox', { name: fieldName }).fill(value)
  }

  await modal.getByRole('button', { name: 'Create credential' }).click()
  await expect(app.getByText('Credential created')).toBeVisible()
}

/** Check if a response is a successful credentials API request (excludes credential_types). */
export const isCredentialsResponse = (resp: Response) =>
  resp.url().includes('/credentials') &&
  !resp.url().includes('/credential_types') &&
  resp.url().includes('for_action=use') &&
  resp.status() === 200

/** Filter the credentials list by keyword. */
export async function filterCredentialByName(app: Page, name: string) {
  await app.getByPlaceholder('Filter by keyword').fill(name)
  await app.getByRole('button', { name: 'Apply filter' }).click()
}

/**
 * Navigate to credentials list, filter by name, and click the credential name
 * link to open its detail page.
 */
export async function navigateToCredentialDetail(app: Page, credentialName: string) {
  await goToCredentialsList(app)
  await filterCredentialByName(app, credentialName)

  const table = app.getByRole('grid', { name: 'Credentials table' })
  await table.getByRole('link', { name: credentialName, exact: true }).click()
  await expect(app).toHaveURL(/configuration\/credentials\//)
  // Wait for the credential data to load — confirms the detail API responded
  await expect(app.locator('h1').filter({ hasText: credentialName })).toBeVisible({ timeout: 15_000 })
}
