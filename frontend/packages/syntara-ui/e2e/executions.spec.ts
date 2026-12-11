import { test, expect, toAppUrl } from './fixtures'
import { APP_TITLE } from './helpers/appTitle'

test.describe('Execution list (requires running executions)', () => {
  test.skip(!!process.env.CI, 'CI deploys a fresh backend with no running executions to assert on')

  test('user views executions and opens a running execution', async ({ app }) => {
    test.slow()
    await app.goto(toAppUrl('/executions'))
    await expect(app.getByRole('heading', { name: 'Workflow Runs' })).toBeVisible()
    await expect(app).toHaveTitle(`Workflow Runs | ${APP_TITLE}`)

    const executionsTable = app.getByRole('grid').filter({ has: app.getByRole('columnheader', { name: 'Status' }) })
    const runningRows = executionsTable.getByRole('row').filter({ has: app.getByText(/Running/i) })
    const hasRunning = await runningRows
      .waitFor({ state: 'visible', timeout: 15_000 })
      .then(() => true)
      .catch(() => false)
    test.skip(!hasRunning, 'Mock API has no running execution; seed data required')

    const [runningRow] = await runningRows.all()
    const runDetailButton = runningRow.getByRole('link').filter({ has: app.locator('code') })
    await runDetailButton.click()
    await expect(app).toHaveURL((url) => /^\/executions\/[^/]+$/.test(new URL(url).pathname), { timeout: 30_000 })
    await expect(app.getByRole('heading', { name: 'Current run details' })).toBeVisible({ timeout: 45_000 })
  })
})
