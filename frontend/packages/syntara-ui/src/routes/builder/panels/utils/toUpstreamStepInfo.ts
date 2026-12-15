import { ActivityTypeEnum } from '@syntara/contracts'

import type { UpstreamStepInfo } from '../hooks/useUpstreamSteps'

type UpstreamStepSource = {
  id: string
  name?: string
  type: string
  parameters?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Describe an activity or trigger as an upstream step, keeping `name` as stored.
 * Sub-workflow steps also expose the selected child workflow and trigger so the Input panel can show child outputs.
 */
export function toUpstreamStepInfo(node: UpstreamStepSource): UpstreamStepInfo {
  const parameters = isRecord(node.parameters) ? node.parameters : undefined
  const subWorkflowParameters = node.type === ActivityTypeEnum.SUB_WORKFLOW ? parameters : undefined
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    parameters,
    ...(typeof subWorkflowParameters?.['workflow_id'] === 'string' && {
      childWorkflowId: subWorkflowParameters['workflow_id'],
    }),
    ...(typeof subWorkflowParameters?.['trigger_node_id'] === 'string' && {
      childTriggerNodeId: subWorkflowParameters['trigger_node_id'],
    }),
  }
}
