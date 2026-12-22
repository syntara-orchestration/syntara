import type { Locator } from '@playwright/test'

import { buildStepEditorInlineTitleEditAriaLabel } from '../../src/routes/builder/step-forms/shared/stepEditorInlineTitleA11y'
import { type Page, expect } from '../fixtures'

/**
 * Reset layout and fit view so all nodes are in the viewport (required in CI).
 * Skips each toolbar action when its button is absent. Relies on Playwright auto-wait
 * after fit view — no fixed sleeps.
 *
 * Use {@link triggerLayout} in `workflows.ts` when you only need nodes repositioned after
 * adding steps (reset only, no fit view). Use `layoutCanvas` when tests must also fit the
 * viewport (typical in CI) before clicking nodes or edge controls.
 */
export async function layoutCanvas(page: Page) {
  const layoutButton = page.getByRole('button', { name: 'Reset layout', exact: true })
  if ((await layoutButton.count()) > 0) {
    await layoutButton.click()
    await page.waitForSelector('[role="group"][aria-roledescription="node"]', { state: 'visible', timeout: 5_000 })
  }
  const fitViewButton = page.getByRole('button', { name: 'Fit view' })
  if ((await fitViewButton.count()) > 0) {
    await fitViewButton.click()
  }
}

export function canvasStepNode(page: Page, stepName: string) {
  // Match the title heading, not any text. Type subtitles repeat across steps
  // (every manual trigger subtitle is "Manual trigger").
  return page.locator('[role="group"][aria-roledescription="node"]').filter({
    has: page.getByRole('heading', { name: stepName, exact: true }),
  })
}

/** Primary title on a canvas step node (subtitle may repeat the name under StandardStepHeader). */
export function canvasStepTitleHeading(stepNode: Locator, stepName: string) {
  return stepNode.getByRole('heading', { name: stepName, exact: true })
}

/** Assert a step's canvas title is visible without Playwright strict-mode ambiguity. */
export async function expectCanvasStepTitleVisible(page: Page, stepName: string, options?: { timeout?: number }) {
  const node = canvasStepNode(page, stepName)
  await expect(node).toBeVisible(options)
  await expect(canvasStepTitleHeading(node, stepName)).toBeVisible(options)
}

/**
 * Open the three-panel step editor from the canvas. SynStep nodes use the header Edit
 * control; generic placeholder nodes still open on body click.
 */
export async function clickCanvasStepToOpenEditor(stepElement: Locator, stepName: string) {
  const editButton = stepElement.getByRole('button', { name: `Edit ${stepName}`, exact: true })
  if ((await editButton.count()) > 0) {
    await editButton.click({ timeout: 5_000 })
    return
  }
  await stepElement.click({ timeout: 5_000 })
}

/**
 * Assert the step editor is open for `stepName`. Legacy layout uses the Name textbox;
 * `workflow_builder_qol` shows the title in the QoL header (inline title button + h2).
 */
export async function expectStepEditorOpenForStep(page: Page, stepName: string) {
  const panel = page.getByTestId('step-editor-panel')
  await expect(panel).toBeVisible({ timeout: 5_000 })
  const nameTextbox = panel.getByRole('textbox', { name: 'Name', exact: true })
  const titleHeading = panel.getByRole('heading', { name: stepName, exact: true, level: 2 })
  const inlineTitleButton = panel.getByRole('button', {
    name: buildStepEditorInlineTitleEditAriaLabel(stepName),
    exact: true,
  })

  await expect(async () => {
    if (await nameTextbox.isVisible()) {
      await expect(nameTextbox).toHaveValue(stepName)
      return
    }
    if (await titleHeading.isVisible()) {
      return
    }
    if (await inlineTitleButton.isVisible()) {
      return
    }
    throw new Error(`step editor not open for "${stepName}"`)
  }).toPass({ timeout: 20_000, intervals: [250, 500, 1_000, 2_000] })
}

/**
 * Click a workflow step on the React Flow canvas and wait for its editor to open.
 *
 * Retrying the open matches {@link openStepForEditing} in `workflows.ts`: under CI load
 * the click can land while the viewport is still transforming. The success condition is
 * the editor showing this step's name (Name field or QoL header title).
 */
export async function clickStep(page: Page, stepName: string) {
  await layoutCanvas(page)
  const node = canvasStepNode(page, stepName)
  await expect(async () => {
    await expect(node).toBeVisible({ timeout: 5_000 })
    await clickCanvasStepToOpenEditor(node, stepName)
    await expectStepEditorOpenForStep(page, stepName)
  }).toPass({ timeout: 45_000, intervals: [500, 1_000, 2_000] })
}

/** @deprecated Prefer `clickStep`; kept for older specs importing `clickNode`. */
export const clickNode = clickStep
