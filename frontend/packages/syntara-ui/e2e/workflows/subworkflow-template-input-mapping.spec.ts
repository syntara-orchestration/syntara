/**
 * E2E coverage for Sub-workflow template input mappings.
 *
 * Critical paths covered:
 * - Enter a parent node expression as a required child input.
 * - Save the Sub-workflow node and verify the expression persists.
 */
import { ActivityTypeEnum, TriggerTypeEnum } from '@syntara/contracts'

import { test, expect, toAppUrl } from '../fixtures'
import { clickAddConnectedStep } from '../helpers/add-connected-step'
import { expectSavedSubWorkflowInputMapping } from '../helpers/subworkflow'
import { selectCategoryAndStepType } from '../helpers/v2-steps'
import { buildUniqueName, closeStepEditorPanel, saveWorkflow } from '../helpers/workflows'
import { createWorkflowViaApi, deleteWorkflowViaApi, publishWorkflowViaApi } from '../utils/api'

test('designer maps a child input to a parent expression and saves it', async ({ app }) => {
  const childName = buildUniqueName('e2e-subworkflow-expression-child')
  const parentName = buildUniqueName('e2e-subworkflow-expression-parent')
  const inputExpression = '${parent_script.stdout}'
  let childWorkflowId: string | undefined
  let parentWorkflowId: string | undefined

  try {
    const child = await createWorkflowViaApi({
      app,
      name: childName,
      triggers: [
        {
          id: 'child_subworkflow_trigger',
          type: TriggerTypeEnum.SUBWORKFLOW_TRIGGER,
          name: 'Child invocation',
          parameters: {
            input_schema: {
              type: 'object',
              required: ['host'],
              properties: { host: { type: 'string' } },
            },
          },
        },
      ],
      nodes: [
        {
          id: 'child_script',
          type: ActivityTypeEnum.SCRIPT_PYTHON,
          name: 'Use input',
          parameters: { code: 'print("child")' },
        },
      ],
      edges: [{ from: 'child_subworkflow_trigger', to: 'child_script' }],
    })
    childWorkflowId = child.id
    await publishWorkflowViaApi(app, child.id, child.versionNumber)

    const parent = await createWorkflowViaApi({
      app,
      name: parentName,
      triggers: [{ id: 'parent_manual_trigger', type: TriggerTypeEnum.MANUAL_TRIGGER, name: 'Start', parameters: {} }],
      nodes: [
        {
          id: 'parent_script',
          type: ActivityTypeEnum.SCRIPT_PYTHON,
          name: 'Prepare host',
          parameters: { code: 'print("parent-host.example")' },
        },
      ],
      edges: [{ from: 'parent_manual_trigger', to: 'parent_script' }],
    })
    parentWorkflowId = parent.id

    await app.goto(toAppUrl(`/workflow-builder/${parent.id}`))
    await expect(app.getByText('Prepare host')).toBeVisible()
    await clickAddConnectedStep(app)
    await selectCategoryAndStepType(app, 'Action', 'Sub-workflow')

    await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Invoke child with expression')
    await app.getByPlaceholder('Search for a published workflow...').click()
    // Filter the picker by name so selection is independent of pagination / project size.
    await app.getByPlaceholder('Search for a published workflow...').fill(childName)
    await app.getByRole('option', { name: new RegExp(childName) }).click()
    const hostInput = app.getByRole('textbox', { name: 'host', exact: true })
    await hostInput.fill(inputExpression)
    await expect(hostInput).toHaveValue(inputExpression)
    await app.getByRole('button', { name: 'Create', exact: true }).click()
    await closeStepEditorPanel(app)

    await saveWorkflow(app, parentName)

    await expectSavedSubWorkflowInputMapping(app, parent.id, {
      childWorkflowId: child.id,
      triggerNodeId: 'child_subworkflow_trigger',
      inputMapping: { host: inputExpression },
    })
  } finally {
    if (parentWorkflowId) await deleteWorkflowViaApi(app, parentWorkflowId)
    if (childWorkflowId) await deleteWorkflowViaApi(app, childWorkflowId)
  }
})
