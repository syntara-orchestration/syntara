import { TriggerTypeEnum, type OutputFieldDef } from '@syntara/contracts'

import { parseTriggerIndex } from '../../../../utils/triggerNodeIds'

import { mapJsonSchemaType } from './jsonSchemaPreviewUtils'

type InputSchemaProperties = Record<string, { type?: string; description?: string }>
type WorkflowTriggerRef = { id: string; type?: string; parameters?: Record<string, unknown> }

export function findWorkflowTrigger(
  nodeId: string,
  triggersList: WorkflowTriggerRef[] | undefined
): WorkflowTriggerRef | undefined {
  let trigger = triggersList?.find((t) => t.id === nodeId)
  if (!trigger) {
    const displayIndex = parseTriggerIndex(nodeId)
    if (displayIndex !== undefined && triggersList?.[displayIndex]) {
      trigger = triggersList[displayIndex]
    }
  }
  return trigger
}

function readInputSchema(trigger: WorkflowTriggerRef | undefined): Record<string, unknown> | null {
  const inputSchema = trigger?.parameters?.input_schema
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) return null
  return inputSchema as Record<string, unknown>
}

export function getTriggerInputSchema(
  nodeId: string,
  triggersList: WorkflowTriggerRef[] | undefined
): Record<string, unknown> | null {
  const trigger = findWorkflowTrigger(nodeId, triggersList)
  const inputSchema = readInputSchema(trigger)
  // Mock data contains the entire Kafka envelope, but the configured schema applies only to its payload.
  if (inputSchema && trigger?.type === TriggerTypeEnum.EVENT_SUBSCRIBE) {
    return { type: 'object', properties: { payload: inputSchema }, required: ['payload'] }
  }
  return inputSchema
}

export function getTriggerInputSchemaFields(
  nodeId: string,
  triggersList: WorkflowTriggerRef[] | undefined
): OutputFieldDef[] | null {
  const trigger = findWorkflowTrigger(nodeId, triggersList)
  if (!trigger) return null
  if (trigger.type === TriggerTypeEnum.EVENT_SUBSCRIBE) {
    return [
      { name: 'envelope_version', type: 'number', description: 'Event envelope version' },
      {
        name: 'payload',
        type: 'unknown',
        description: 'Kafka message payload; the optional input schema validates this value',
      },
      {
        name: 'cloudevents',
        type: 'object',
        description: 'Normalized CloudEvents attributes; null for ordinary messages',
      },
      { name: 'original', type: 'object', description: 'Original message bytes and headers in JSON-safe form' },
      { name: 'metadata', type: 'object', description: 'Kafka source metadata' },
    ]
  }
  const properties = readInputSchema(trigger)?.properties as InputSchemaProperties | undefined
  if (!properties || Object.keys(properties).length === 0) return null
  return Object.entries(properties).map(([name, prop]) => ({
    name,
    type: mapJsonSchemaType(prop.type),
    description: prop.description ?? `Input parameter: ${name}`,
  }))
}
