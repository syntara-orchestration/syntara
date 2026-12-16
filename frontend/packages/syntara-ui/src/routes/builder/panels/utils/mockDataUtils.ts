import { getNodeOutputSchema, type OutputFieldDef } from '@syntara/contracts'

import { schemaToTemplateJson } from '../../../../utils/jsonSchemaTemplate'

import type { PreviewFieldDef } from './effectiveOutputSchema'

const OUTPUT_FIELD_TO_JSON_TYPE: Record<OutputFieldDef['type'], string | undefined> = {
  string: 'string',
  number: 'number',
  boolean: 'boolean',
  object: 'object',
  array: 'array',
  unknown: undefined,
}

function outputFieldDefsToJsonSchema(fields: OutputFieldDef[]): Record<string, unknown> {
  const properties: Record<string, { type?: string }> = {}
  for (const field of fields) {
    const jsonType = OUTPUT_FIELD_TO_JSON_TYPE[field.type]
    properties[field.name] = jsonType ? { type: jsonType } : {}
  }
  return { type: 'object', properties }
}

function previewFieldsHaveChildren(fields: OutputFieldDef[]): fields is PreviewFieldDef[] {
  return fields.some((field) => (field as PreviewFieldDef).children?.length)
}

/** Nested effective output (e.g. form `response_data` children) becomes nested mock JSON. */
function buildSkeletonFields(fields: PreviewFieldDef[]): Record<string, unknown> {
  const skeleton: Record<string, unknown> = {}
  for (const field of fields) {
    skeleton[field.name] = field.children?.length ? buildSkeletonFields(field.children) : ''
  }
  return skeleton
}

function isObjectJsonSchema(schema: Record<string, unknown>): boolean {
  return schema.type === 'object' && schema.properties != null
}

/**
 * Build a JSON skeleton string for mock data editors from the best available schema.
 *
 * For trigger nodes, `inputSchema` (configured input schema) takes precedence over static
 * `NODE_OUTPUT_SCHEMAS` entries so the template matches pin/save validation.
 */
export function buildMockJsonSkeleton(
  nodeType: string | null,
  schemaFields: OutputFieldDef[] | null,
  inputSchema?: Record<string, unknown> | null
): string {
  if (inputSchema && isObjectJsonSchema(inputSchema)) {
    return schemaToTemplateJson(inputSchema)
  }

  if (schemaFields && schemaFields.length > 0) {
    if (previewFieldsHaveChildren(schemaFields)) {
      return JSON.stringify(buildSkeletonFields(schemaFields), null, 2)
    }
    return schemaToTemplateJson(outputFieldDefsToJsonSchema(schemaFields))
  }

  if (nodeType) {
    const nodeOutputFields = getNodeOutputSchema(nodeType)
    if (nodeOutputFields && nodeOutputFields.length > 0) {
      return schemaToTemplateJson(outputFieldDefsToJsonSchema(nodeOutputFields))
    }
  }

  return '{}'
}

type ParseJsonObjectResult = { success: true; data: Record<string, unknown> } | { success: false; error: string }

/**
 * Parse a JSON string and validate that it is a plain object (not an array or null).
 * Returns a discriminated union so callers can handle success/failure without try/catch.
 */
export function parseJsonObject(jsonText: string): ParseJsonObjectResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { success: false, error: 'Mock data must be a JSON object' }
  }

  return { success: true, data: parsed as Record<string, unknown> }
}
