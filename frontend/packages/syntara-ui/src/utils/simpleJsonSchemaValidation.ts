/**
 * Lightweight JSON Schema checks for simple object schemas (required fields and top-level types).
 * See RunWorkflowModal for documented limitations; keep behavior aligned if you change this module.
 */

export function matchesJsonSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case undefined:
    default:
      return true
  }
}

export function validateAgainstSchema(data: Record<string, unknown>, schema: Record<string, unknown>): string[] {
  const errors: string[] = []
  if (schema.type !== 'object') return errors

  const required = (schema.required as string[] | undefined) ?? []
  for (const field of required) {
    if (!(field in data) || data[field] === undefined || data[field] === null) {
      errors.push(`Missing required field: "${field}"`)
    }
  }

  const properties = schema.properties as Record<string, { type?: string }> | undefined
  if (properties) {
    for (const [key, prop] of Object.entries(properties)) {
      if (!(key in data) || data[key] === null || data[key] === undefined) continue
      if (prop.type && !matchesJsonSchemaType(data[key], prop.type)) {
        errors.push(`Field "${key}" should be ${prop.type}, got ${typeof data[key]}`)
      }
    }
  }

  return errors
}
