/**
 * Tests the administrator identity actions that remain available after
 * identity linking and transfer workflows are removed.
 */
import { test, expect, toAppUrl } from './fixtures'
import {
  ACCESS_URL,
  NON_BUILTIN_USER_ID,
  IDENTITY_ID_2,
  builtinUserResponse,
  nonBuiltinUserResponse,
  nonBuiltinUserIdentity,
  oneProviderResponse,
  fulfill,
  mockUser,
  mockAuthMe,
  mockAuthProviders,
  mockUserGroups,
  mockIdentityProviders,
} from './utils/mockData'

test.describe('User Detail — Admin Identity Actions (UI-26)', () => {
  /**
   * UI-26: Admin clicks Disconnect on a linked identity, confirms in the
   * confirmation dialog, and the identity is removed.
   */
  test('admin disconnects a linked identity (UI-26)', async ({ app }) => {
    let identityDetached = false

    // DELETE specific identity — registered before the broader GET route
    await app.route(`**/api/v1/users/${NON_BUILTIN_USER_ID}/identities/${IDENTITY_ID_2}`, (route) => {
      identityDetached = true
      return route.fulfill({ status: 204, body: '' })
    })

    // GET identities — starts with one, empty after detach
    await app.route(`**/api/v1/users/${NON_BUILTIN_USER_ID}/identities`, (route) =>
      route.fulfill(fulfill({ resources: identityDetached ? [] : [nonBuiltinUserIdentity] }))
    )

    await mockUserGroups(app, NON_BUILTIN_USER_ID)
    await mockUser(app, NON_BUILTIN_USER_ID, nonBuiltinUserResponse)
    await mockAuthMe(app, builtinUserResponse)
    await mockAuthProviders(app, oneProviderResponse)
    await mockIdentityProviders(app)

    await app.goto(toAppUrl(`${ACCESS_URL}/${NON_BUILTIN_USER_ID}/identities`))

    // Identity is visible in the table with Connected status
    await expect(app.getByRole('gridcell', { name: /Corporate SSO/ })).toBeVisible({ timeout: 15_000 })
    await expect(app.getByText('Connected')).toBeVisible()
    await expect(app.getByText('https://sso.example.com')).toBeVisible()

    // Open the kebab menu on the identity row and click Disconnect
    await app.getByRole('button', { name: 'Identity actions' }).click()
    await app.getByRole('menuitem', { name: 'Disconnect identity' }).click()

    // Confirmation dialog
    const dialog = app.getByRole('dialog', { name: 'Disconnect identity?' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Disconnecting will remove sign-in access')).toBeVisible()
    await expect(dialog.getByText('Corporate SSO')).toBeVisible()
    await expect(dialog.getByText('jdoe@example.com')).toBeVisible()

    // Confirm disconnect
    await dialog.getByRole('button', { name: 'Disconnect identity' }).click()

    // Success alert, identity removed, provider now shows as Not connected
    await expect(app.getByText('Identity disconnected')).toBeVisible({ timeout: 10_000 })
    const table = app.getByRole('grid')
    await expect(table.getByRole('button', { name: 'Disconnect identity' })).not.toBeAttached()
    await expect(app.getByText('Not connected')).toBeVisible()
  })
})
