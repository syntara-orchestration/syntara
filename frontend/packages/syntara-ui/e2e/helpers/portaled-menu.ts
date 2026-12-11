import { type Locator } from '@playwright/test'

import { expect, type Page } from '../fixtures'

/**
 * Pick an option from a PF Select / SynSelect dropdown menu whose content is
 * portaled to `document.body` (PatternFly default), opened from inside a
 * modal.
 *
 * Two production-proven races are worked around by the open→pick→recover
 * loop this helper provides:
 *
 * 1. The option list can still be loading when the menu is opened, and its
 *    arrival can re-render the open form (e.g. an auto-select of the first
 *    entry).
 * 2. A modal re-render landing in the menu's creation frame can latch the
 *    menu out of the accessibility tree (https://github.com/patternfly/patternfly-react/issues/12751):
 *    the menu stays painted but role+name lookups never resolve again. A
 *    fresh open rebuilds a healthy menu, so recovery is close→reopen.
 *
 * The caller supplies the pick interaction (a callback on the shared
 * `page`), because callers differ: a simple named option, a preferred entry
 * with a fallback, or a list-dependent choice. The callback should use
 * bounded interactions (`{ timeout }`) so one stalled attempt costs seconds,
 * not the whole test budget.
 */

const POPPED_MENU_MAX_ATTEMPTS = 3

export async function pickFromPortaledMenu(
  page: Page,
  toggle: Locator,
  pick: (page: Page) => Promise<void>
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')

    try {
      await pick(page)
      return
    } catch (error) {
      if (attempt >= POPPED_MENU_MAX_ATTEMPTS) {
        throw new Error(
          `pickFromPortaledMenu failed after ${POPPED_MENU_MAX_ATTEMPTS} attempts. ` +
            `Body-level popper menus after the last failure: ${JSON.stringify(await dumpPopperMenus(page))}`,
          { cause: error }
        )
      }
      // Recover whatever state the race left the menu in: a fresh open
      // rebuilds a healthy menu.
      await page.keyboard.press('Escape')
      if ((await toggle.getAttribute('aria-expanded')) === 'true') {
        await toggle.click()
      }
      await expect(toggle).toHaveAttribute('aria-expanded', 'false', { timeout: 5_000 })
    }
  }
}

/**
 * Body-level popper menu state — the evidence that identifies the
 * https://github.com/patternfly/patternfly-react/issues/12751 latch (menu painted + aria-hidden) as
 * opposed to an ordinary locator problem.
 */
export async function dumpPopperMenus(page: Page) {
  return page.evaluate(() =>
    Array.from(document.body.children)
      .filter((c) => (c.className || '').toString().includes('pf-v6-c-menu'))
      .map((c) => ({
        ariaHidden: c.getAttribute('aria-hidden'),
        popperPlacement: c.getAttribute('data-popper-placement'),
      }))
  )
}
