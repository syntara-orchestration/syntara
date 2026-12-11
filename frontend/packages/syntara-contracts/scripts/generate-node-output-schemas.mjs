/**
 * Reads backend JSON Schema files and generates a TypeScript file
 * containing node output schemas.
 *
 * Usage:
 *   node generate-node-output-schemas.mjs
 *   node generate-node-output-schemas.mjs --schemas-dir ../../../backend/src/syntara/schemas/workflows/v2
 */

import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

/** Parse --schemas-dir from process.argv, falling back to the cloned repo path. */
function parseSchemasDir() {
  const idx = process.argv.indexOf('--schemas-dir')
  if (idx !== -1 && process.argv[idx + 1]) {
    return resolve(process.argv[idx + 1])
  }
  // Default: monorepo backend path (three levels up from syntara-contracts)
  return resolve('../../../backend/src/syntara/schemas/workflows/v2')
}

const schemasDir = parseSchemasDir()
const catalogPath = join(schemasDir, 'catalog', 'node_type_catalog.json')

// ---------------------------------------------------------------------------
// JSON Schema type -> simplified TypeScript type
// ---------------------------------------------------------------------------

const TYPE_MAP = {
  string: 'string',
  integer: 'number',
  number: 'number',
  boolean: 'boolean',
  object: 'object',
  array: 'array',
}

function mapType(jsonSchemaType) {
  if (jsonSchemaType === undefined || jsonSchemaType === null) {
    return 'unknown'
  }
  if (Array.isArray(jsonSchemaType)) {
    const nonNull = jsonSchemaType.find((t) => t !== 'null')
    return nonNull ? (TYPE_MAP[nonNull] ?? 'unknown') : 'unknown'
  }
  return TYPE_MAP[jsonSchemaType] ?? 'unknown'
}

// ---------------------------------------------------------------------------
// Extract output fields from a completed-result schema object
// ---------------------------------------------------------------------------

function extractFields(completedResult) {
  const properties = completedResult.properties ?? {}
  const required = completedResult.required ?? []

  // Build the ordered field list: required fields first (in order), then
  // remaining optional fields in their natural iteration order.
  const requiredSet = new Set(required)
  const optionalKeys = Object.keys(properties).filter((k) => !requiredSet.has(k))
  const orderedKeys = [...required, ...optionalKeys]

  return orderedKeys.map((name) => {
    const prop = properties[name] ?? {}
    const field = {
      name,
      type: mapType(prop.type),
      description: prop.description ?? '',
    }
    if (prop.additionalProperties !== undefined) {
      field.additionalProperties = prop.additionalProperties
    }
    if (prop.properties) {
      const childRequired = Array.isArray(prop.required) ? new Set(prop.required) : new Set()
      field.children = extractFields({ properties: prop.properties, required: [...childRequired] })
    }
    return field
  })
}

/** Resolve a local JSON Schema reference used by executor resultSchema definitions. */
function resolveLocalRef(ref, fromSchemaPath, schemasRoot) {
  const [filePath, pointer = ''] = ref.split('#')
  const targetPath = filePath ? realpathSync(resolve(dirname(fromSchemaPath), filePath)) : fromSchemaPath
  const normalizedRoot = schemasRoot.endsWith('/') ? schemasRoot : `${schemasRoot}/`
  if (!targetPath.startsWith(normalizedRoot)) {
    throw new Error(`Schema reference escapes schemas directory: ${ref}`)
  }

  const target = JSON.parse(readFileSync(targetPath, 'utf-8'))
  if (!pointer) return target

  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((value, segment) => value?.[segment], target)
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

console.log(`Reading catalog: ${catalogPath}`)

const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8'))
const catalogDir = dirname(catalogPath)

/** @type {Record<string, Array<{name: string, type: string, description: string}>>} */
const schemas = {}

const realSchemasDir = realpathSync(schemasDir)
const normalizedSchemasDir = realSchemasDir.endsWith('/') ? realSchemasDir : realSchemasDir + '/'

for (const nodeType of catalog.node_types) {
  const schemaPath = realpathSync(resolve(catalogDir, nodeType.schema_ref))
  if (!schemaPath.startsWith(normalizedSchemasDir)) {
    console.warn(`  WARN: schema_ref for "${nodeType.type}" escapes schemas directory, skipping.`)
    continue
  }
  let schema
  try {
    schema = JSON.parse(readFileSync(schemaPath, 'utf-8'))
  } catch {
    console.warn(`  WARN: Could not read schema for "${nodeType.type}" at ${schemaPath}, skipping.`)
    continue
  }

  const resultSchema =
    typeof schema.resultSchema?.$ref === 'string'
      ? resolveLocalRef(schema.resultSchema.$ref, schemaPath, realSchemasDir)
      : schema.resultSchema
  if (!resultSchema) {
    console.warn(`  WARN: No resultSchema in "${nodeType.type}", skipping.`)
    continue
  }

  // The standard structure uses oneOf[0] as the "Completed Result" variant.
  // Some schemas (e.g. scheduled_trigger) have a flat resultSchema with
  // properties directly on the object — fall back to that when oneOf is absent.
  const completedResult = resultSchema.oneOf?.[0] ?? (resultSchema.properties ? resultSchema : null)
  if (!completedResult || !completedResult.properties) {
    console.warn(`  WARN: No completed result variant for "${nodeType.type}", skipping.`)
    continue
  }

  const fields = extractFields(completedResult)
  // The backend shares one result schema for both script types; stdout_json is emitted only by Python.
  const outputFields = nodeType.type === 'script_bash' ? fields.filter((field) => field.name !== 'stdout_json') : fields
  schemas[nodeType.type] = outputFields
  console.log(`  ${nodeType.type}: ${outputFields.length} fields`)
}

// ---------------------------------------------------------------------------
// Code generation
// ---------------------------------------------------------------------------

function quote(s) {
  // Escape backslashes, single quotes, and control characters
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '\\0')}'`
}

function fieldToLiteral(f, indent = '    ') {
  let lit = `{ name: ${quote(f.name)}, type: ${quote(f.type)}, description: ${quote(f.description)}`
  if (f.additionalProperties !== undefined) {
    lit += `, additionalProperties: ${JSON.stringify(f.additionalProperties)}`
  }
  if (f.children && f.children.length > 0) {
    const childIndent = indent + '  '
    const childLiterals = f.children.map((c) => `${childIndent}${fieldToLiteral(c, childIndent)}`).join(',\n')
    lit += `, children: [\n${childLiterals},\n${indent}]`
  }
  lit += ' }'
  return lit
}

const entries = Object.entries(schemas)

let output = `/**
 * Auto-generated from backend JSON Schema files.
 * DO NOT EDIT — run \`npm run gen\` to regenerate.
 *
 * Source: backend/src/syntara/schemas/workflows/v2/
 */

export interface OutputFieldDef {
  name: string
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'unknown'
  description: string
  additionalProperties?: unknown
  children?: OutputFieldDef[]
}

export const NODE_OUTPUT_SCHEMAS: Record<string, OutputFieldDef[]> = {\n`

for (const [nodeType, fields] of entries) {
  output += `  ${nodeType}: [\n`
  for (const f of fields) {
    output += `    ${fieldToLiteral(f)},\n`
  }
  output += `  ],\n`
}

output += `}

export function getNodeOutputSchema(nodeType: string): OutputFieldDef[] | null {
  return NODE_OUTPUT_SCHEMAS[nodeType] ?? null
}
`

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

// Write to a fixed location relative to this script.
const contractsSrc = resolve(import.meta.dirname, '..', 'src')
const outFile = join(contractsSrc, 'node-output-schemas.ts')

writeFileSync(outFile, output, 'utf-8')
console.log(`\nGenerated: ${outFile}`)
console.log(`Total node types: ${entries.length}`)
