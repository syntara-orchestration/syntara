import { test, expect } from './fixtures'
import { goToCredentialsList, selectCredentialType } from './helpers/credentials'

/**
 * Regression: selectCredentialType must not open the credential-type menu
 * before /credential_types has loaded. This spec forces exactly that race by
 * parking the fetch until after the modal is open, then releases it.
 *
 * Before the helper's readiness gate, this shape opened the menu against an
 * absent list and raced the load/remount — the CI flake window whose a11y
 * consequence is https://github.com/patternfly/patternfly-react/issues/12751 (see the helper's doc
 * block).
 */
test('selectCredentialType waits for the option list load before opening the menu', async ({ app }) => {
  let delayed = true
  let typesLoaded!: () => void
  const typesLoadedPromise = new Promise<void>((resolve) => {
    typesLoaded = resolve
  })
  await app.route('**/api/v1/credential_types*', async (route) => {
    if (delayed) {
      delayed = false
      await new Promise((release) => setTimeout(release, 1_500))
      typesLoaded()
    }
    await route.continue()
  })

  await goToCredentialsList(app, { ensureCreateEnabled: true })
  await app.getByRole('button', { name: 'Create credential' }).click()
  const modal = app.getByRole('dialog')
  await expect(modal).toBeVisible()

  await expect
    .poll(async () => (await modal.getByRole('button', { name: 'Credential type', exact: true }).textContent()) ?? '')
    .toContain('Loading types')

  // The helper must gate on the load before opening, then pick cleanly.
  await Promise.all([typesLoadedPromise, selectCredentialType(modal, 'HTTP Bearer Token')])

  await expect(modal.getByRole('textbox', { name: 'Token' })).toBeVisible()
})
