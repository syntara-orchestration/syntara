import type { OutputFieldDef } from '@syntara/contracts'

import { parseTriggerIndex } from '../../../../utils/triggerNodeIds'

type InputSchemaProperties = Record<string, { type?: string; description?: string }>

const JSON_SCHEMA_TYPE_MAP: Record<string, OutputFieldDef['type']> = {
  string: 'string',
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
  object: 'object',
  array: 'array',
}

function mapJsonSchemaType(type?: string): OutputFieldDef['type'] {
  return type ? (JSON_SCHEMA_TYPE_MAP[type] ?? 'unknown') : 'unknown'
}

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

export function getTriggerInputSchema(
  nodeId: string,
  triggersList: WorkflowTriggerRef[] | undefined
): Record<string, unknown> | null {
  const trigger = findWorkflowTrigger(nodeId, triggersList)
  if (!trigger) return null
  const inputSchema = trigger.parameters?.input_schema
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) return null
  return inputSchema as Record<string, unknown>
}

export function getTriggerInputSchemaFields(
  nodeId: string,
  triggersList: WorkflowTriggerRef[] | undefined
): OutputFieldDef[] | null {
  const inputSchema = getTriggerInputSchema(nodeId, triggersList)
  if (!inputSchema) return null
  const properties = inputSchema.properties as InputSchemaProperties | undefined
  if (!properties || Object.keys(properties).length === 0) return null
  return Object.entries(properties).map(([name, prop]) => ({
    name,
    type: mapJsonSchemaType(prop.type),
    description: prop.description ?? `Input parameter: ${name}`,
  }))
}
