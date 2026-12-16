import { ActivityTypeEnum } from '@syntara/contracts'

import type { UpstreamStepInfo } from '../hooks/useUpstreamSteps'

type UpstreamStepSource = {
  id: string
  name?: string
  type: string
  parameters?: Record<string, unknown>
}

/** Describe an activity or trigger as an upstream step, keeping `name` as stored. */
export function toUpstreamStepInfo(node: UpstreamStepSource): UpstreamStepInfo {
  if (node.type === ActivityTypeEnum.SUB_WORKFLOW && node.parameters) {
    const parameters = node.parameters
    return {
      id: node.id,
      name: node.name,
      type: node.type,
      ...(typeof parameters['workflow_id'] === 'string' && { childWorkflowId: parameters['workflow_id'] }),
      ...(typeof parameters['trigger_node_id'] === 'string' && { childTriggerNodeId: parameters['trigger_node_id'] }),
    }
  }
  return { id: node.id, name: node.name, type: node.type, parameters: node.parameters }
}
