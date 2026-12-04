import type { Locator } from '@playwright/test'

import { expect, type Page } from '../fixtures'

/** Single attempt budget for `context.waitForEvent('page')` after a modified click. */
const NEW_TAB_EVENT_TIMEOUT_MS = process.env.CI ? 90_000 : 30_000

/** Full retry budget including cleanup when the tab never opens under load. */
const NEW_TAB_RETRY_TIMEOUT_MS = process.env.CI ? 120_000 : 45_000

async function closePagesOpenedSince(page: Page, baseline: Set<Page>): Promise<void> {
  for (const candidate of page.context().pages()) {
    if (candidate !== page && !baseline.has(candidate)) {
      await candidate.close().catch(() => {})
    }
  }
}

/**
 * Cmd/Ctrl+click a link or menuitem and return the newly opened tab.
 *
 * Podman Compose and Konflux runs often miss the `page` event on the first click;
 * retries close stray tabs and repeat the click (same pattern as `approvals.spec.ts`
 * header checkbox `toPass`).
 */
export async function clickOpensNewTab(page: Page, clickable: Locator): Promise<Page> {
  let openedPage: Page | undefined

  await expect(async () => {
    const baseline = new Set(page.context().pages())
    await closePagesOpenedSince(page, baseline)

    const [newPage] = await Promise.all([
      page.context().waitForEvent('page', { timeout: NEW_TAB_EVENT_TIMEOUT_MS }),
      clickable.click({ modifiers: ['ControlOrMeta'] }),
    ])

    try {
      await newPage.waitForLoadState('domcontentloaded')
      openedPage = newPage
    } catch (error) {
      await newPage.close().catch(() => {})
      throw error
    }
  }).toPass({ timeout: NEW_TAB_RETRY_TIMEOUT_MS, intervals: [500, 1_000, 2_000] })

  if (!openedPage) {
    throw new Error('clickOpensNewTab: modified click did not open a new tab')
  }

  return openedPage
}
