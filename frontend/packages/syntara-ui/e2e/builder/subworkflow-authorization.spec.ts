/**
 * E2E Tests: Sub-workflow authorization previews
 *
 * Critical paths covered:
 * - An editor with child-schema read access but no execution permission sees the non-blocking preview.
 * - A denied child-schema request shows a config warning, hides nested outputs, and retains aggregate fields.
 */
import { test, expect, toAppUrl } from '../fixtures'
import { clickAddConnectedStep } from '../helpers/add-connected-step'
import { selectCategoryAndType } from '../helpers/v2-nodes'
import { buildUniqueName, clickNode, closeNodeEditorPanel, saveWorkflow } from '../helpers/workflows'
import { createWorkflowViaApi, deleteWorkflowViaApi, ensureProject, publishWorkflowViaApi } from '../utils/api'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

test('shows the execution-permission preview when the editor can read but cannot run the child', async ({ app }) => {
  const childName = buildUniqueName('e2e-permission-preview-child')
  const parentName = buildUniqueName('e2e-permission-preview-parent')
  let childWorkflowId: string | undefined
  let parentWorkflowId: string | undefined

  try {
    const project = await ensureProject(app)
    if (!project) throw new Error('Default project is required for the authorization preview test')

    const child = await createWorkflowViaApi({
      app,
      name: childName,
      triggers: [
        {
          id: 'child_entry',
          type: 'subworkflow_trigger',
          name: 'Child entry',
          parameters: { input_schema: { type: 'object', properties: {} } },
        },
      ],
    })
    childWorkflowId = child.id
    await publishWorkflowViaApi(app, child.id, child.versionNumber)

    const parent = await createWorkflowViaApi({
      app,
      name: parentName,
      triggers: [{ id: 'parent_entry', type: 'manual_trigger', name: 'Parent entry', parameters: {} }],
      nodes: [
        {
          id: 'prepare_data',
          type: 'script',
          name: 'Prepare data',
          parameters: { language: 'python', code: 'print(1)' },
        },
      ],
      edges: [{ from: 'parent_entry', to: 'prepare_data' }],
    })
    parentWorkflowId = parent.id

    let deniedExecutionCheckObserved = false
    let childSchemaReadObserved = false
    await app.route('**/authz/can_i', async (route) => {
      const body: unknown = route.request().postDataJSON()
      if (isRecord(body) && body.action === 'run' && body.resource_type === 'execution') {
        deniedExecutionCheckObserved = true
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ allowed: false, denied: true, denial_reason: 'No matching policy' }),
        })
        return
      }
      // Only the child execution-permission preview is denied; other authz checks stay allowed.
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ allowed: true, denied: false, denial_reason: null }),
      })
    })
    await app.route(`**/api/v1/workflows/${child.id}/invocation_schema`, async (route) => {
      childSchemaReadObserved = true
      await route.continue()
    })

    const projectsLoaded = app.waitForResponse((response) => {
      const pathname = new URL(response.url()).pathname
      return response.request().method() === 'GET' && pathname.endsWith('/projects') && response.ok()
    })
    await app.goto(toAppUrl(`/workflow-builder/${parent.id}`))
    await projectsLoaded
    await expect(app.getByText('Prepare data')).toBeVisible()
    await clickAddConnectedStep(app)
    await selectCategoryAndType(app, 'Action', 'Sub-workflow')
    await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Call child')
    await app.getByPlaceholder('Search for a published workflow...').click()
    await app.getByRole('option', { name: new RegExp(childName) }).click()

    await expect.poll(() => deniedExecutionCheckObserved).toBe(true)
    await expect.poll(() => childSchemaReadObserved).toBe(true)
    await expect(
      app.getByRole('heading', {
        name: `You do not have permission to run workflows in the “${project.name}” project`,
      })
    ).toBeVisible()
    await expect(app.getByText(/You can still configure this step and save the parent workflow/)).toBeVisible()

    await app.getByRole('button', { name: 'Create', exact: true }).click()
    await closeNodeEditorPanel(app)
    await saveWorkflow(app, parentName)
  } finally {
    if (parentWorkflowId) await deleteWorkflowViaApi(app, parentWorkflowId)
    if (childWorkflowId) await deleteWorkflowViaApi(app, childWorkflowId)
  }
})

test('denied child read shows a config warning and hides nested outputs but keeps aggregate outputs', async ({
  app,
}) => {
  const childName = buildUniqueName('e2e-denied-schema-child')
  const parentName = buildUniqueName('e2e-denied-schema-parent')
  let childWorkflowId: string | undefined
  let parentWorkflowId: string | undefined

  try {
    const child = await createWorkflowViaApi({
      app,
      name: childName,
      triggers: [
        {
          id: 'child_entry',
          type: 'subworkflow_trigger',
          name: 'Child entry',
          parameters: {
            input_schema: { type: 'object', properties: {} },
            output_schema: {
              type: 'object',
              properties: {
                release: {
                  type: 'object',
                  properties: { version: { type: 'string' } },
                },
              },
            },
            output_mapping: { 'release.version': '${produce.stdout}' },
          },
        },
      ],
      nodes: [
        { id: 'produce', type: 'script', name: 'Produce version', parameters: { language: 'bash', code: 'echo 1' } },
      ],
      edges: [{ from: 'child_entry', to: 'produce' }],
    })
    childWorkflowId = child.id
    await publishWorkflowViaApi(app, child.id, child.versionNumber)

    const parent = await createWorkflowViaApi({
      app,
      name: parentName,
      triggers: [{ id: 'parent_entry', type: 'manual_trigger', name: 'Parent entry', parameters: {} }],
      nodes: [
        {
          id: 'call_child',
          type: 'sub_workflow',
          name: 'Call child',
          parameters: { workflow_id: child.id, trigger_node_id: 'child_entry', input_mapping: {} },
        },
        {
          id: 'consume_child',
          type: 'script',
          name: 'Consume child outputs',
          parameters: { language: 'python', code: 'print("consume")' },
        },
      ],
      edges: [
        { from: 'parent_entry', to: 'call_child' },
        { from: 'call_child', to: 'consume_child' },
      ],
    })
    parentWorkflowId = parent.id

    let childSchemaDenied = false
    await app.route(`**/api/v1/workflows/${child.id}/invocation_schema`, async (route) => {
      childSchemaDenied = true
      await route.fulfill({
        status: 403,
        contentType: 'application/problem+json',
        body: JSON.stringify({ detail: 'Forbidden' }),
      })
    })

    await app.goto(toAppUrl(`/workflow-builder/${parent.id}`))
    await clickNode(app, 'Call child')
    await expect(
      app.getByRole('heading', { name: 'You do not have permission to read this child workflow.' })
    ).toBeVisible()
    await expect.poll(() => childSchemaDenied).toBe(true)

    await closeNodeEditorPanel(app)
    await clickNode(app, 'Consume child outputs')
    await expect(app.getByRole('heading', { name: 'Input', exact: true })).toBeVisible()
    await expect(app.getByText('Declared child outputs are unavailable')).toBeVisible()
    await expect(app.getByText('T child_workflow_id', { exact: true })).toBeVisible()
    await expect(app.getByText('T child_status', { exact: true })).toBeVisible()
    await expect(app.getByText('T release', { exact: true })).not.toBeVisible()
    await expect(app.getByText('T version', { exact: true })).not.toBeVisible()
  } finally {
    if (parentWorkflowId) await deleteWorkflowViaApi(app, parentWorkflowId)
    if (childWorkflowId) await deleteWorkflowViaApi(app, childWorkflowId)
  }
})
