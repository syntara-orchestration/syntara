/**
 * Lightweight JSON Schema checks for simple object schemas (required fields and top-level types).
 *
 * @param data - The data object to validate
 * @param schema - JSON Schema object defining validation rules
 * @returns Array of error messages (empty if validation passes)
 *
 * @remarks
 * This is a simplified JSON Schema validator that checks:
 * - Required fields (must be present and non-null)
 * - Type matching for defined properties
 *
 * Limitations (intentionally lightweight to avoid a heavy schema-validation bundle):
 * - Does not validate nested objects or arrays recursively
 * - Does not enforce constraints: `minimum`, `maximum`, `pattern`, `enum`, `minItems`,
 *   `additionalProperties`, or `$ref` — these are silently accepted
 * - Does not resolve `$ref` references
 *
 * @example
 * ```typescript
 * const schema = {
 *   type: 'object',
 *   properties: { name: { type: 'string' } },
 *   required: ['name']
 * }
 * validateAgainstSchema({}, schema)
 * // Returns: ['Missing required field: "name"']
 * ```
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
