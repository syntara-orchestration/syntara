/**
 * Test UI-24: Identity linking controls are hidden
 *
 * Critical paths covered:
 * - Builtin admin sees empty state — no identity-linking controls (UI-24)
 * - Non-builtin local user sees the no-linked-identities state without linking controls (UI-24)
 *
 * Uses Playwright route interception to mock API responses. No backend data is
 * created or modified; route intercepts are cleared automatically after each test.
 */
import { test, expect, toAppUrl } from './fixtures'
import {
  ACCESS_URL,
  BUILTIN_USER_ID,
  NON_BUILTIN_USER_ID,
  builtinUserResponse,
  nonBuiltinUserResponse,
  oneProviderResponse,
  mockUserIdentities,
  mockUser,
  mockAuthMe,
  mockAuthProviders,
  mockIdentityProviders,
} from './utils/mockData'

test.describe('User Detail — Identity List and Controls (UI-24)', () => {
  /**
   * UI-24 Steps 1–3: Log in as the builtin admin, navigate to Identities tab,
   * verify identity linking controls are not displayed.
   */
  test('builtin admin — identity linking controls are hidden', async ({ app }) => {
    await mockUserIdentities(app, BUILTIN_USER_ID)
    await mockUser(app, BUILTIN_USER_ID, builtinUserResponse)
    // auth/me id matches the page user — builtin admin viewing their own profile.
    await mockAuthMe(app, builtinUserResponse)
    await mockAuthProviders(app, { resources: [] })

    await app.goto(toAppUrl(`${ACCESS_URL}/${BUILTIN_USER_ID}/identities`))

    await expect(app.getByRole('heading', { name: 'Built-in user' })).toBeVisible({ timeout: 15_000 })
    await expect(
      app.getByText('The built-in administrator account cannot be linked to external identity providers.')
    ).toBeVisible()
    // The builtin-user empty state replaces the whole table section — buttons are
    // never mounted. not.toBeAttached() asserts DOM non-presence, which is
    // stronger than not.toBeVisible() (which also passes for hidden-but-present elements).
    await expect(app.getByRole('button', { name: 'Transfer identity' })).not.toBeAttached()
    await expect(app.getByRole('button', { name: 'Identity actions' })).not.toBeAttached()
  })

  /**
   * UI-24 Steps 4–5 + Expected Result: Log in as a non-builtin local user, navigate to
   * their own Identities tab, and verify identity-linking controls are not shown.
   */
  test('non-builtin local user sees no linked identities or linking controls', async ({ app }) => {
    await mockUserIdentities(app, NON_BUILTIN_USER_ID)
    await mockUser(app, NON_BUILTIN_USER_ID, nonBuiltinUserResponse)
    // auth/me id matches the page user, but linking is no longer exposed in the UI.
    await mockAuthMe(app, nonBuiltinUserResponse)
    await mockAuthProviders(app, oneProviderResponse)
    await mockIdentityProviders(app)

    await app.goto(toAppUrl(`${ACCESS_URL}/${NON_BUILTIN_USER_ID}/identities`))

    // Unlinked providers are not listed; the empty state explains this.
    await expect(app.getByRole('heading', { name: 'No linked identities' })).toBeVisible()
    await expect(app.getByRole('row').filter({ hasText: 'Keycloak' })).not.toBeAttached()

    await expect(app.getByRole('button', { name: 'Identity actions' })).not.toBeAttached()
    await expect(app.getByRole('button', { name: 'Transfer identity' })).not.toBeAttached()
  })
})
