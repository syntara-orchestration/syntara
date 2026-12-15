import { ActivityTypeEnum } from '@syntara/contracts'

import { type Page, expect } from '../fixtures'
import { apiRequest, getAuthToken } from '../utils/api'

/** Verify the saved child/trigger/input mapping on the parent workflow definition. */
export async function expectSavedSubWorkflowInputMapping(
  app: Page,
  parentWorkflowId: string,
  expected: {
    childWorkflowId: string
    triggerNodeId: string
    inputMapping: Record<string, unknown>
  }
): Promise<void> {
  const token = await getAuthToken(app)
  if (!token) throw new Error('Could not obtain an auth token to verify the saved workflow')

  const response = await apiRequest(app, 'get', `/workflows/${parentWorkflowId}`, { token })
  expect(response.ok()).toBe(true)
  const savedWorkflow: unknown = await response.json()
  expect(savedWorkflow).toHaveProperty('version.workflow_definition.nodes')

  const workflowData = savedWorkflow as {
    version?: {
      workflow_definition?: {
        nodes?: Array<{ type?: string; parameters?: unknown }>
      }
    }
  }
  const nodes = workflowData.version?.workflow_definition?.nodes
  expect(Array.isArray(nodes)).toBe(true)

  const subWorkflowNode = nodes?.find((node) => node.type === ActivityTypeEnum.SUB_WORKFLOW)
  expect(subWorkflowNode).toBeDefined()
  expect(subWorkflowNode?.parameters).toMatchObject({
    workflow_id: expected.childWorkflowId,
    trigger_node_id: expected.triggerNodeId,
    input_mapping: expected.inputMapping,
  })
}
