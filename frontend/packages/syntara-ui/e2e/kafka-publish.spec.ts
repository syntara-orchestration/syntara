import AxeBuilder from '@axe-core/playwright'
import { IntegrationTypeEnum, TriggerTypeEnum } from '@syntara/contracts'
import { z } from 'zod'

import { expect, test, toAppUrl } from './fixtures'
import { mockKafkaAdvisorySaves } from './helpers/kafka-publish-validation'
import {
  buildUniqueName,
  clickAddConnectedStep,
  clickNode,
  clickSaveAndWait,
  fillCodeEditor,
  layoutCanvas,
} from './helpers/workflows'
import { isSkipWebServerForPlaywrightTests } from './playwrightWebServerEnv'
import { apiRequest, createProjectViaApi, deleteProjectViaApi, deleteWorkflowViaApi, getAuthToken } from './utils/api'

test.use({ viewport: { width: 1440, height: 1100 } })

test('creates, edits and saves Kafka Publish in JSON and CloudEvents modes', async ({ app }, testInfo) => {
  test.setTimeout(120_000)
  const pageErrors: string[] = []
  app.on('pageerror', (error) => pageErrors.push(error.message))
  const name = buildUniqueName('kafka-publish')
  const token = await getAuthToken(app)
  if (!token) throw new Error('No test authentication token')
  let projectId: string | undefined
  let integrationId: string | undefined
  let workflowId: string | undefined
  let credentialId: string | undefined
  try {
    const project = await createProjectViaApi(app, name)
    projectId = project.id
    const types = await apiRequest(app, 'get', '/credential_types', { token })
    expect(types.ok()).toBeTruthy()
    const kafkaType = z
      .object({ resources: z.array(z.object({ id: z.string(), name: z.string() })) })
      .parse(await types.json())
      .resources.find((type) => type.name === 'Kafka')
    if (!kafkaType) throw new Error('Kafka credential type is not seeded')
    const credential = await apiRequest(app, 'post', '/credentials', {
      token,
      data: {
        name: `${name}-runtime`,
        credential_type_id: kafkaType.id,
        project_id: project.id,
        enabled: true,
        inputs: {},
      },
    })
    expect(credential.ok()).toBeTruthy()
    credentialId = z.object({ id: z.string() }).parse(await credential.json()).id
    const integration = await apiRequest(app, 'post', '/kafka_integrations', {
      token,
      data: {
        name,
        integration_type: IntegrationTypeEnum.KAFKA,
        enabled: true,
        scope: 'global',
        configuration: {
          integration_type: IntegrationTypeEnum.KAFKA,
          bootstrap_servers: ['localhost:9093'],
          security_protocol: 'SSL',
        },
      },
    })
    expect(integration.ok()).toBeTruthy()
    integrationId = z.object({ id: z.string() }).parse(await integration.json()).id
    const workflow = await apiRequest(app, 'post', '/workflows', {
      token,
      data: {
        name,
        project_id: project.id,
        workflow_definition: {
          schema_version: '2.0.0',
          name,
          triggers: [
            {
              id: 'manual',
              type: TriggerTypeEnum.MANUAL_TRIGGER,
              parameters: { input_schema: { type: 'object', properties: { payload: {} } } },
            },
          ],
          nodes: [],
          edges: [],
        },
      },
    })
    expect(workflow.ok()).toBeTruthy()
    workflowId = z.object({ id: z.string() }).parse(await workflow.json()).id
    await app.goto(toAppUrl(`/workflow-builder/${workflowId}`))
    const panel = await clickAddConnectedStep(app)
    await expect(panel.getByRole('button', { name: 'Kafka Publish', exact: true })).toBeHidden()
    await expect(
      panel.getByText('Run scripts, make API calls, invoke another published workflow, or publish messages to Kafka.', {
        exact: true,
      })
    ).toBeVisible()
    await panel.getByRole('button', { name: 'Action', exact: true }).click()
    await expect(panel.getByRole('heading', { level: 3 })).toHaveText([
      'Kafka Publish',
      'REST API',
      'Python Script',
      'Bash Script',
    ])
    await expect(panel.getByText('Publish a structured message to a Kafka topic.', { exact: true })).toBeVisible()
    await panel.getByRole('button', { name: 'Kafka Publish', exact: true }).click()
    await app.getByRole('textbox', { name: 'Name', exact: true }).fill('Publish outcome')
    const deliveryToggle = app.getByRole('button', { name: 'Message delivery behavior', exact: true })
    const deliveryAlert = app.getByRole('region', { name: 'Message delivery behavior', exact: true })
    await expect(deliveryAlert.getByRole('button', { name: 'Message delivery behavior', exact: true })).toBeVisible()
    await deliveryAlert.screenshot({ path: testInfo.outputPath('kafka-publish-delivery-alert-expanded.png') })
    await deliveryToggle.click()
    await expect(deliveryToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(deliveryAlert.getByRole('note')).toHaveCount(0)
    const [alert, toggle, title] = await Promise.all([
      deliveryAlert.boundingBox(),
      deliveryToggle.boundingBox(),
      deliveryAlert.getByRole('heading', { name: /Message delivery behavior/ }).boundingBox(),
    ])
    if (!alert || !toggle || !title) throw new Error('Collapsed delivery alert is not visible')
    expect(toggle.x + toggle.width).toBeLessThan(title.x)
    const collapsedTitleOffset = Math.abs(title.y + title.height / 2 - (alert.y + alert.height / 2))
    expect(collapsedTitleOffset).toBeLessThanOrEqual(3)
    await deliveryAlert.screenshot({ path: testInfo.outputPath('kafka-publish-delivery-alert-collapsed.png') })
    await deliveryToggle.press('Enter')
    await expect(deliveryToggle).toHaveAttribute('aria-expanded', 'true')
    await expect(app.getByText('Drag to reorder headers.', { exact: true })).toBeHidden()
    await expect(app.getByRole('button', { name: 'Set up connection', exact: true })).toBeHidden()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toBeHidden()
    await app.getByRole('button', { name: 'Integration', exact: true }).click()
    await expect(app.getByRole('option', { name: new RegExp(`^${name}`) })).toContainText('localhost:9093')
    await app.getByRole('option', { name: new RegExp(`^${name}`) }).click()
    await expect(app.getByText('Kafka credential not configured', { exact: true })).toBeVisible()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toBeHidden()
    await app.getByRole('button', { name: 'Set up connection', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toContainText(
      'Select a credential'
    )
    await app.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toBeHidden()
    await expect(app.getByRole('button', { name: 'Set up connection', exact: true })).toBeFocused()
    await app.getByRole('textbox', { name: 'Target topic', exact: true }).fill('automation.outcomes')
    await expect(app.getByRole('switch', { name: 'Publish as CloudEvent', exact: true })).not.toBeChecked()
    await expect(app.getByRole('textbox', { name: 'Event type (ce_type)', exact: true })).toBeHidden()
    await expect(app.getByRole('textbox', { name: 'Event source (ce_source)', exact: true })).toBeHidden()
    await fillCodeEditor(app, { value: 'null', label: 'JSON payload', inputMethod: 'insertText' })
    await expect(app.getByTestId('inline-code-editor').locator('[data-mode-id]')).toHaveAttribute(
      'data-mode-id',
      'json'
    )
    await app.getByRole('button', { name: 'Set up connection', exact: true }).click()
    await app.getByRole('button', { name: 'Runtime credential', exact: true }).click()
    await expect(app.getByRole('option', { name: 'No credential', exact: true })).toBeHidden()
    await app.getByRole('option', { name: `${name}-runtime`, exact: true }).click()
    await expect(app.getByText(`${name}-runtime`, { exact: true })).toBeVisible()
    await app.getByRole('button', { name: 'Message key encoding', exact: true }).click()
    await app.getByRole('option', { name: 'Base64 binary', exact: true }).click()
    await app.getByRole('textbox', { name: 'Message key value', exact: true }).fill('AAEC')
    await app.getByRole('button', { name: 'Add header', exact: true }).click()
    await app.getByRole('textbox', { name: 'Header 1 name', exact: true }).fill('x')
    await expect(app.getByText('Drag to reorder headers.', { exact: true })).toBeHidden()
    await app.getByRole('button', { name: 'Header 1 encoding', exact: true }).click()
    await app.getByRole('option', { name: 'Null (no bytes)', exact: true }).click()
    await app.getByRole('button', { name: 'Add header', exact: true }).click()
    await app.getByRole('textbox', { name: 'Header 2 name', exact: true }).fill('x')
    await app.getByRole('button', { name: 'Add header', exact: true }).click()
    await app.getByRole('textbox', { name: 'Header 3 name', exact: true }).fill('binary')
    await app.getByRole('button', { name: 'Header 3 encoding', exact: true }).click()
    await app.getByRole('option', { name: 'Base64 binary', exact: true }).click()
    await app.getByRole('textbox', { name: 'Header 3 value', exact: true }).fill('AAEC')
    await app.getByRole('button', { name: 'Integration', exact: true }).scrollIntoViewIfNeeded()
    await app.screenshot({ path: testInfo.outputPath('kafka-publish-builder.png'), fullPage: true })
    await app.getByRole('tab', { name: 'Parameters', exact: true }).focus()
    await app.keyboard.press('Tab')
    await app.keyboard.press('Enter')
    await expect(app.getByRole('tab', { name: 'Settings', exact: true })).toHaveAttribute('aria-selected', 'true')
    await app.getByRole('spinbutton', { name: 'Timeout (seconds)', exact: true }).fill('30')
    await app.getByRole('spinbutton', { name: 'Expected duration (seconds)', exact: true }).fill('2')
    await app.getByRole('switch', { name: 'Override retry policy', exact: true }).press('Space')
    await app.getByRole('spinbutton', { name: 'Max retries', exact: true }).fill('0')
    await app.getByRole('tab', { name: 'Parameters', exact: true }).click()
    await app.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Create', exact: true })).toBeHidden()
    const publishNode = app
      .locator('[role="group"][aria-roledescription="node"]')
      .filter({ hasText: 'Publish outcome' })
    await layoutCanvas(app)
    await expect(publishNode.getByText('Target topic', { exact: true })).toBeVisible()
    await expect(publishNode.getByText('automation.outcomes', { exact: true })).toBeVisible()
    await publishNode.screenshot({ path: testInfo.outputPath('kafka-publish-canvas-topic.png') })
    await publishNode.getByRole('button', { name: 'Collapse details for Publish outcome', exact: true }).click()
    await expect(publishNode.getByText('Target topic', { exact: true })).toBeHidden()
    await expect(publishNode.getByText('automation.outcomes', { exact: true })).toBeHidden()
    await publishNode.getByRole('button', { name: 'Expand details for Publish outcome', exact: true }).click()
    await expect(publishNode.getByText('automation.outcomes', { exact: true })).toBeVisible()
    await publishNode.hover()
    await publishNode.getByRole('button', { name: 'Step actions menu', exact: true }).click()
    await app.getByRole('menuitem', { name: 'Disable', exact: true }).click()
    await clickSaveAndWait(app)
    await app.reload()
    await clickNode(app, 'Publish outcome')
    await expect(app.getByRole('button', { name: 'Change', exact: true })).toBeEnabled()
    await expect(app.getByText(`${name}-runtime`, { exact: true })).toBeVisible()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toBeHidden()
    await expect(app.getByTestId('inline-code-editor').locator('.view-lines')).toContainText('null')
    await expect(app.getByRole('textbox', { name: 'Message key value', exact: true })).toHaveValue('AAEC')
    await expect(app.getByRole('button', { name: 'Header 1 encoding', exact: true })).toContainText('Null')
    await expect(app.getByRole('textbox', { name: 'Header 2 name', exact: true })).toHaveValue('x')
    await expect(app.getByRole('textbox', { name: 'Header 2 value', exact: true })).toHaveValue('')
    await expect(app.getByRole('textbox', { name: 'Header 3 value', exact: true })).toHaveValue('AAEC')
    await expect(app.getByRole('button', { name: 'Integration', exact: true })).toBeEnabled()
    await expect(app.getByRole('button', { name: 'Integration', exact: true })).toContainText(name)
    const accessibility = await new AxeBuilder({ page: app })
      .include('[data-step-editor-form]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze()
    expect(accessibility.violations).toEqual([])
    await app.getByRole('textbox', { name: 'Header 2 name', exact: true }).scrollIntoViewIfNeeded()
    await app.screenshot({ path: testInfo.outputPath('kafka-publish-headers.png'), fullPage: true })
    // Reorder with the pointer, then move a binary header with the keyboard.
    const firstGrip = app.getByRole('button', { name: 'Reorder header 1', exact: true })
    const secondGrip = app.getByRole('button', { name: 'Reorder header 2', exact: true })
    await firstGrip.scrollIntoViewIfNeeded()
    await secondGrip.scrollIntoViewIfNeeded()
    const from = await secondGrip.boundingBox()
    const to = await firstGrip.boundingBox()
    if (!from || !to) throw new Error('Header reorder grips are not visible')
    await app.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await app.mouse.down()
    await app.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 })
    await app.mouse.up()
    await expect(app.getByRole('button', { name: 'Header 1 encoding', exact: true })).toContainText('UTF-8')
    await expect(app.getByRole('button', { name: 'Header 2 encoding', exact: true })).toContainText('Null')
    const binaryGrip = app.getByRole('button', { name: 'Reorder header 3', exact: true })
    await binaryGrip.scrollIntoViewIfNeeded()
    await binaryGrip.focus()
    // dnd-kit attaches its keyboard listener after pickup; let that setup finish before the next key.
    await binaryGrip.press('Space', { delay: 100 })
    await expect(binaryGrip).toHaveAttribute('aria-pressed', 'true')
    await expect(app.getByText('Header 3 is over position 3 of 3.', { exact: true })).toHaveCount(1)
    await binaryGrip.press('ArrowUp')
    await expect(app.getByText('Header 3 is over position 2 of 3.', { exact: true })).toHaveCount(1)
    await binaryGrip.press('Space')
    await expect(app.getByText('Header 3 dropped at position 2 of 3.', { exact: true })).toHaveCount(1)
    await expect(app.getByRole('textbox', { name: 'Header 2 name', exact: true })).toHaveValue('binary')
    await expect(app.getByRole('textbox', { name: 'Header 2 value', exact: true })).toHaveValue('AAEC')
    await expect(secondGrip).not.toHaveAttribute('aria-pressed', 'true')
    await expect(secondGrip).toBeFocused()
    const targetTopic = app.getByRole('textbox', { name: 'Target topic', exact: true })
    await targetTopic.fill('${trigger.topic}')
    await targetTopic.blur()
    await expect(targetTopic).toHaveAccessibleDescription(/Enter one literal Kafka topic name/)
    await targetTopic.fill('automation.outcomes.updated')
    await app.getByRole('button', { name: 'Update', exact: true }).click()
    await expect(publishNode.getByText('automation.outcomes.updated', { exact: true })).toBeVisible()
    await clickSaveAndWait(app)
    const saved = await apiRequest(app, 'get', `/workflows/${workflowId}`, { token })
    expect(saved.ok()).toBeTruthy()
    const body: unknown = await saved.json()
    expect(JSON.stringify(body)).toContain('automation.outcomes.updated')
    expect(JSON.stringify(body)).toContain('"max_retries":0')
    expect(JSON.stringify(body)).toContain(`"credential_id":"${credentialId}"`)
    const savedPublish = z
      .object({
        version: z.object({
          workflow_definition: z.object({
            nodes: z.array(
              z.object({
                type: z.string(),
                settings: z.object({ disabled: z.boolean(), expected_duration: z.number() }),
                parameters: z.object({
                  integration_id: z.string(),
                  credential_id: z.string(),
                  topic: z.string(),
                  key: z.object({ encoding: z.string(), value: z.string() }),
                  headers: z.array(
                    z.object({
                      name: z.string(),
                      value: z.object({ encoding: z.string(), value: z.string() }).nullable(),
                    })
                  ),
                }),
              })
            ),
          }),
        }),
      })
      .parse(body)
      .version.workflow_definition.nodes.find((node) => node.type === 'kafka_publish')
    expect(savedPublish?.settings.disabled).toBe(true)
    expect(savedPublish?.settings.expected_duration).toBe(2)
    expect(savedPublish?.parameters).toMatchObject({
      integration_id: integrationId,
      credential_id: credentialId,
      topic: 'automation.outcomes.updated',
      key: { encoding: 'base64', value: 'AAEC' },
    })
    expect(savedPublish?.parameters.headers).toEqual([
      { name: 'x', value: { encoding: 'utf-8', value: '' } },
      { name: 'binary', value: { encoding: 'base64', value: 'AAEC' } },
      { name: 'x', value: null },
    ])
    await app.reload()
    await clickNode(app, 'Publish outcome')
    await expect(app.getByRole('textbox', { name: 'Target topic', exact: true })).toHaveValue(
      'automation.outcomes.updated'
    )
    await expect(app.getByRole('button', { name: 'Message key encoding', exact: true })).toContainText('Base64 binary')
    await expect(app.getByRole('button', { name: 'Header 2 encoding', exact: true })).toContainText('Base64 binary')
    await expect(app.getByRole('textbox', { name: 'Header 2 value', exact: true })).toHaveValue('AAEC')
    await expect(app.getByRole('button', { name: 'Header 3 encoding', exact: true })).toContainText('Null')
    await fillCodeEditor(app, { value: '${trigger.payload}', label: 'JSON payload', inputMethod: 'insertText' })
    await expect(app.getByTestId('inline-code-editor').locator('[data-mode-id]')).toHaveAttribute(
      'data-mode-id',
      'plaintext'
    )
    await app.getByRole('button', { name: 'Header source', exact: true }).click()
    await app.getByRole('option', { name: 'Full-value template', exact: true }).click()
    await app.getByRole('textbox', { name: 'Headers template', exact: true }).fill('${trigger.payload.headers}')
    await app.getByRole('button', { name: 'Update', exact: true }).click()
    await clickSaveAndWait(app)
    await app.reload()
    await clickNode(app, 'Publish outcome')
    await expect(app.getByRole('button', { name: 'Change', exact: true })).toBeEnabled()
    await expect(app.getByText(`${name}-runtime`, { exact: true })).toBeVisible()
    await expect(app.getByRole('button', { name: 'Runtime credential', exact: true })).toBeHidden()
    await expect(app.getByTestId('inline-code-editor').locator('.view-lines')).toContainText('${trigger.payload}')
    await expect(app.getByRole('textbox', { name: 'Headers template', exact: true })).toHaveValue(
      '${trigger.payload.headers}'
    )
    const cloudEventsToggle = app.getByRole('switch', { name: 'Publish as CloudEvent', exact: true })
    await cloudEventsToggle.scrollIntoViewIfNeeded()
    await cloudEventsToggle.press('Space')
    await expect(cloudEventsToggle).toBeChecked()
    const eventType = app.getByRole('textbox', { name: 'Event type (ce_type)', exact: true })
    const eventSource = app.getByRole('textbox', { name: 'Event source (ce_source)', exact: true })
    const triggerPayload = app
      .getByRole('treeitem')
      .filter({ has: app.getByRole('button', { name: 'Copy expression ${trigger.payload}', exact: true }) })
      .locator('[draggable="true"]')
    await triggerPayload.dragTo(eventType)
    await expect(eventType).toHaveValue('${trigger.payload}')
    await triggerPayload.dragTo(eventSource)
    await expect(eventSource).toHaveValue('${trigger.payload}')
    await eventSource.fill('invalid source')
    await expect(eventSource).toHaveAttribute('aria-invalid', 'true')
    await expect(eventSource).toHaveAccessibleDescription(/^Enter an event source URI-reference or template/)
    await app.screenshot({ path: testInfo.outputPath('kafka-publish-cloudevents-validation.png'), fullPage: true })
    await eventType.fill('com.example.order.completed')
    await eventSource.fill('/workflows/order-completion')
    await expect(app.getByRole('group', { name: 'Event data (JSON)', exact: true })).toBeVisible()
    await expect(app.getByRole('button', { name: 'Message key encoding', exact: true })).toBeEnabled()
    await expect(app.getByRole('button', { name: 'Header source', exact: true })).toBeEnabled()
    await cloudEventsToggle.scrollIntoViewIfNeeded()
    await app.screenshot({ path: testInfo.outputPath('kafka-publish-cloudevents.png'), fullPage: true })
    const cloudEventsAccessibility = await new AxeBuilder({ page: app })
      .include('[data-step-editor-form]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze()
    expect(cloudEventsAccessibility.violations).toEqual([])
    await app.getByRole('button', { name: 'Update', exact: true }).click()
    await clickSaveAndWait(app)
    await app.reload()
    await clickNode(app, 'Publish outcome')
    await expect(cloudEventsToggle).toBeChecked()
    await expect(eventType).toHaveValue('com.example.order.completed')
    await expect(eventSource).toHaveValue('/workflows/order-completion')
    await expect(app.getByTestId('inline-code-editor').locator('.view-lines')).toContainText('${trigger.payload}')
    await app.getByRole('button', { name: 'Update', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Update', exact: true })).toBeHidden()
    await layoutCanvas(app)
    await publishNode.hover()
    await publishNode.getByRole('button', { name: 'Step actions menu', exact: true }).click()
    // Editing and reopening the disabled step must not silently re-enable it.
    await expect(app.getByRole('menuitem', { name: 'Enable', exact: true })).toBeVisible()
    await app.getByRole('menuitem', { name: 'Enable', exact: true }).click()
    const workflowPath = `/api/v1/workflows/${workflowId}`
    let resumeRefresh: (() => void) | undefined
    const refreshGate = new Promise<void>((resolve) => {
      resumeRefresh = resolve
    })
    await app.route(
      (url) => url.pathname === workflowPath,
      async (route) => {
        if (route.request().method() === 'GET') await refreshGate
        await route.continue()
      }
    )

    let version: number
    try {
      await clickSaveAndWait(app)
      await app.getByRole('button', { name: 'Publish workflow', exact: true }).click()
      const dialog = app.getByRole('dialog', { name: 'Publish workflow', exact: true })
      await expect(dialog).toBeVisible()

      // Publish immediately while the builder still has the pre-save workflow details.
      const [published] = await Promise.all([
        app.waitForResponse((response) => {
          const { pathname } = new URL(response.url())
          return (
            response.request().method() === 'POST' &&
            pathname.startsWith(`${workflowPath}/versions/`) &&
            pathname.endsWith('/publish')
          )
        }),
        dialog.getByRole('button', { name: 'Publish workflow', exact: true }).click(),
      ])
      expect(published.ok(), `Publish returned HTTP ${published.status()}`).toBeTruthy()
      const result = z
        .object({ current_version: z.number(), version: z.object({ version: z.number() }) })
        .parse(await published.json())
      version = result.version.version
      expect(version).toBe(result.current_version)
      await expect(dialog).toBeHidden()
    } finally {
      resumeRefresh?.()
    }
    await app.getByRole('button', { name: 'Workflow actions', exact: true }).click()
    await app.getByRole('menuitem', { name: 'Version history', exact: true }).click()
    await app
      .getByRole('listitem')
      .filter({ has: app.getByRole('button', { name: `Actions for version ${version}`, exact: true }) })
      .click()
    await clickNode(app, 'Publish outcome')
    await expect(cloudEventsToggle).toBeDisabled()
    await expect(eventType).toBeDisabled()
    await expect(eventSource).toBeDisabled()
    await expect(app.getByRole('button', { name: 'Integration', exact: true })).toBeDisabled()
    await expect(app.getByRole('button', { name: 'Set up connection', exact: true })).toBeHidden()
    const readOnlyPayload = app.getByTestId('inline-code-editor').locator('.monaco-editor')
    await readOnlyPayload.click()
    await app.keyboard.press('ControlOrMeta+A')
    await app.keyboard.insertText('{"must_not_change":true}')
    await expect(readOnlyPayload.locator('.view-lines')).toContainText('${trigger.payload}')
    await expect(app.getByRole('button', { name: 'Header source', exact: true })).toBeDisabled()
    await expect(app.getByRole('textbox', { name: 'Headers template', exact: true })).toBeDisabled()
    await expect(app.getByRole('button', { name: 'Update', exact: true })).toBeHidden()
    expect(pageErrors).toEqual([])
  } finally {
    if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    if (integrationId) await apiRequest(app, 'delete', `/integrations/${integrationId}`, { token }).catch(() => {})
    if (credentialId) await apiRequest(app, 'delete', `/credentials/${credentialId}`, { token }).catch(() => {})
    if (projectId) await deleteProjectViaApi(app, projectId).catch(() => {})
  }
})

test('saves and reopens unfinished Kafka Publish drafts with validation gates', async ({ app }) => {
  test.setTimeout(120_000)
  const name = buildUniqueName('kafka-publish-draft')
  const draftNodeName = 'Unfinished publish'
  const token = await getAuthToken(app)
  if (!token) throw new Error('No test authentication token')
  let projectId: string | undefined
  let workflowId: string | undefined
  try {
    const project = await createProjectViaApi(app, name)
    projectId = project.id
    const created = await apiRequest(app, 'post', '/workflows', {
      token,
      data: {
        name,
        project_id: project.id,
        workflow_definition: {
          schema_version: '2.0.0',
          name,
          triggers: [{ id: 'manual', type: TriggerTypeEnum.MANUAL_TRIGGER, parameters: {} }],
          nodes: [],
          edges: [],
        },
      },
    })
    expect(created.ok()).toBeTruthy()
    workflowId = z.object({ id: z.string() }).parse(await created.json()).id
    const liveBackend = isSkipWebServerForPlaywrightTests()
    if (!liveBackend) await mockKafkaAdvisorySaves(app, draftNodeName, { workflowId })
    await app.goto(toAppUrl(`/workflow-builder/${workflowId}`))
    const panel = await clickAddConnectedStep(app)
    await panel.getByRole('button', { name: 'Action', exact: true }).click()
    await panel.getByRole('button', { name: 'Kafka Publish', exact: true }).click()
    await app.getByRole('textbox', { name: 'Name', exact: true }).fill(draftNodeName)
    await fillCodeEditor(app, { value: '{"result":', label: 'JSON payload', inputMethod: 'insertText' })
    await app.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Create', exact: true })).toBeHidden()
    await clickSaveAndWait(app)
    await expect(app.getByRole('button', { name: 'Run', exact: true })).toHaveAttribute('aria-disabled', 'true')
    await expect(app.getByRole('button', { name: 'Publish workflow', exact: true })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    await app.reload()
    await expect(app.getByTestId('validation-error-badge')).toBeVisible()
    await clickNode(app, draftNodeName)
    await expect(app.getByTestId('inline-code-editor').locator('.view-lines')).toContainText('{"result":')
    await expect(app.getByRole('button', { name: 'Integration', exact: true })).toContainText(
      'Select a Kafka integration'
    )
    await fillCodeEditor(app, { value: '{"edited":', label: 'JSON payload', inputMethod: 'insertText' })
    await app.getByRole('button', { name: 'Update', exact: true }).click()
    await expect(app.getByRole('button', { name: 'Update', exact: true })).toBeHidden()
    await clickSaveAndWait(app)
    await app.reload()
    await clickNode(app, draftNodeName)
    await expect(app.getByTestId('inline-code-editor').locator('.view-lines')).toContainText('{"edited":')
    const response = await apiRequest(app, 'get', `/workflows/${workflowId}`, { token })
    const saved = z
      .object({
        has_validation_issues: z.boolean().optional(),
        version: z.object({
          workflow_definition: z.object({
            nodes: z.array(
              z.object({
                parameters: z.record(z.string(), z.unknown()),
                metadata: z.object({ __kafkaPublishPayloadDraft: z.string() }),
              })
            ),
          }),
        }),
      })
      .parse(await response.json())
    if (liveBackend) expect(saved.has_validation_issues).toBe(true)
    expect(saved.version.workflow_definition.nodes[0]?.parameters).not.toHaveProperty('payload')
    expect(saved.version.workflow_definition.nodes[0]?.metadata.__kafkaPublishPayloadDraft).toBe('{"edited":')
  } finally {
    if (workflowId) await deleteWorkflowViaApi(app, workflowId)
    if (projectId) await deleteProjectViaApi(app, projectId)
  }
})
