import { type Locator } from '@playwright/test'

import { type Page, expect, toAppUrl } from '../fixtures'
import { pollExecutionStatus, TERMINAL_STATUSES } from '../utils/api-executions'

import { waitForUIReady } from './workflows'

/** Locator scoped to the Compass page-header region (h1, status badges, toolbar). */
export const pageHeader = (page: Page): Locator => page.locator('.pf-v6-c-compass__main-header')

/** Filter the workflows list to a single row by exact name match. */
export async function filterWorkflowRowByName(page: Page, workflowName: string): Promise<Locator> {
  await page.goto(toAppUrl('/workflows'))
  await page.getByPlaceholder('Filter by name').fill(workflowName)
  await page.getByRole('button', { name: 'Apply filter' }).click()

  const row = page.getByRole('row', { name: new RegExp(workflowName) })
  await expect(row).toBeVisible({ timeout: 15_000 })
  await waitForUIReady(page)
  return row
}

type RunPublishedFromListOptions = {
  /** When true, click Run now and wait for execution detail. Defaults to false (form-trigger path). Manual triggers should pass true or use runPublishedWorkflowFromList. */
  confirmManualRun?: boolean
}

/** Kebab → Run published version. Optionally confirms manual run and waits for execution detail. */
export async function clickRunPublishedVersionFromWorkflowList(
  page: Page,
  workflowName: string,
  options: RunPublishedFromListOptions = {}
): Promise<void> {
  const confirmManualRun = options.confirmManualRun ?? false
  const row = await filterWorkflowRowByName(page, workflowName)
  await row.getByRole('button', { name: /Actions|Kebab toggle/i }).click({ force: true })
  await page.getByRole('menuitem', { name: 'Run published version' }).click()
  if (confirmManualRun) {
    await page.getByRole('button', { name: 'Run now' }).click()
    await expect(page).toHaveURL(/\/executions\//, { timeout: 30_000 })
  }
}

/** Run a published workflow from the Workflows list (kebab → Run published version) and wait for execution detail. */
export async function runPublishedWorkflowFromList(page: Page, workflowName: string): Promise<void> {
  await clickRunPublishedVersionFromWorkflowList(page, workflowName, { confirmManualRun: true })
}

/**
 * Click Run in the workflow builder toolbar and wait for navigation to the
 * execution detail page. Handles the "Save conflict" dialog that can appear
 * when the implicit save-before-run races with an explicit save.
 */
export async function runWorkflowFromBuilder(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled({ timeout: 15_000 })
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('button', { name: /Run now|Save and run/ }).click()

  const gotConflict = await page
    .getByText('newer version available')
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false)

  if (gotConflict) {
    await page.getByRole('button', { name: 'Refresh to latest' }).click()
    await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeEnabled({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await page.getByRole('button', { name: /Run now|Save and run/ }).click()
  }

  await page.waitForURL(/\/executions\//, { timeout: 30_000 })
}

/**
 * Wait for a workflow execution to reach the approval-paused state on the
 * execution detail page.  Uses the "Waiting for input" badge scoped to the
 * page header — the badge is driven by the `input_pending` boolean
 * (set when any approval or form prompt activity is in `waiting` status) and is more
 * reliable than the "Paused" status label which depends on a WebSocket
 * `/status` patch that can be delayed or stale.
 *
 * Scoped to the page header to avoid false-matching "Waiting for input"
 * text elsewhere on the page (e.g. activity table, side panel).
 *
 * Splits the wait into two phases with a page refresh between them so that
 * a stale or late-connecting WebSocket doesn't cause a false negative —
 * the refresh forces a fresh API fetch.
 */
export async function waitForExecutionPaused(page: Page, timeout = 90_000): Promise<boolean> {
  const half = Math.floor(timeout / 2)
  const reloadHeadingBudget = 10_000
  const indicator = pageHeader(page).getByText('Waiting for input')

  const reached = await indicator
    .waitFor({ state: 'visible', timeout: half })
    .then(() => true)
    .catch(() => false)

  if (reached) return true

  await page.reload()
  await page
    .getByRole('heading', { level: 1 })
    .waitFor({ state: 'visible', timeout: reloadHeadingBudget })
    .catch(() => {})

  return indicator
    .waitFor({ state: 'visible', timeout: Math.max(half - reloadHeadingBudget, 5_000) })
    .then(() => true)
    .catch(() => false)
}

/** Terminal execution statuses, rendered by the header status badge (see executionStatusDisplayLabels). */
const TERMINAL_STATUS_BADGE = /Completed|Failed|Cancelled/i

/**
 * Wait for an execution to reach a terminal state, then for the page header's
 * status badge to reflect it.
 *
 * Polls the API first because the backend is the source of truth: activity rows
 * and live status badges are driven by WebSocket patches, which can arrive late
 * (or not at all) under CI cluster load. The reload guarantees the badge renders
 * from a fresh fetch, so a stale activity row cannot make this wait hang.
 *
 * The default timeout exceeds the global 60s test timeout, so callers using it
 * must mark the test with `test.slow()` (or run with a raised timeout).
 */
export async function waitForExecutionTerminal(page: Page, executionId: string, timeout = 90_000): Promise<void> {
  await pollExecutionStatus(page, executionId, TERMINAL_STATUSES, { timeout })

  await page.reload()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByTestId('execution-status-badge').getByText(TERMINAL_STATUS_BADGE)).toBeVisible({
    timeout: 15_000,
  })
}
