import type { z } from 'zod'

/**
 * Shared validation logic for AAP schemas (job template and workflow template).
 */

/**
 * Validates extra_vars field is valid JSON object format.
 * Used in superRefine for both job template and workflow template schemas.
 */
export function validateExtraVars(
  extraVars: string | undefined,
  ctx: z.RefinementCtx,
  fieldPath: string[] = ['extra_vars']
): void {
  const v = extraVars?.trim()
  if (!v) return

  try {
    const parsed: unknown = JSON.parse(v)
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
      ctx.addIssue({
        code: 'custom',
        path: fieldPath,
        message: 'Extra variables must be a JSON object',
      })
    }
  } catch {
    ctx.addIssue({
      code: 'custom',
      path: fieldPath,
      message: 'Invalid JSON format',
    })
  }
}

/**
 * Validates that a template ID is valid (positive integer).
 * Returns true if valid or undefined, false if invalid.
 */
export function isValidTemplateId(templateId: number | undefined): boolean {
  if (templateId === undefined) return true
  return Number.isInteger(templateId) && templateId > 0
}

/**
 * Checks if any of the provided field values contain AAP expression syntax.
 * Expression syntax: ${...} or {{...}}
 */
export function hasAnyExpressionValue(...values: (string | undefined)[]): boolean {
  return values.some((v) => {
    if (!v) return false
    const trimmed = v.trim()
    return trimmed.includes('${') || trimmed.includes('{{')
  })
}

/** Keys of the literal extra_vars JSON object, or an empty set when it is absent or invalid. */
function literalExtraVarKeys(extraVars: string | undefined): Set<string> {
  const v = extraVars?.trim()
  if (!v) return new Set()
  try {
    const parsed: unknown = JSON.parse(v)
    if (parsed !== null && !Array.isArray(parsed) && typeof parsed === 'object') {
      return new Set(Object.keys(parsed))
    }
  } catch {
    // invalid extra_vars is reported by validateExtraVars; nothing to compare here
  }
  return new Set()
}

function bindingIssue(index: number, message: string) {
  return { code: 'custom' as const, path: ['extra_var_credentials', index, 'variable'], message }
}

/**
 * Validates credential-bound extra_vars rows.
 * Used in superRefine for both job template and workflow template schemas.
 *
 * Rules mirror the backend contract:
 * - a bound variable must not also exist in the literal extra_vars object
 * - variable names must be unique, and a row must have both a name and a credential (or neither)
 */
export function validateExtraVarCredentials(
  rows: { variable: string; credentialId: string }[] | undefined,
  extraVars: string | undefined,
  ctx: z.RefinementCtx
): void {
  if (!rows || rows.length === 0) return

  const literalKeys = literalExtraVarKeys(extraVars)
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const variable = row.variable?.trim()
    // A fully empty row is a placeholder and is dropped on save. A half-filled
    // row would be dropped too, and the job would then run with the template
    // default instead of the secret, so it must be completed or removed.
    if (!variable && !row.credentialId) continue
    if (!variable) {
      ctx.addIssue(bindingIssue(index, 'Enter the variable name for this credential, or remove the row'))
      continue
    }
    if (!row.credentialId) {
      ctx.addIssue(bindingIssue(index, `Pick a Secret Value credential for "${variable}", or remove the row`))
      continue
    }
    if (seen.has(variable)) {
      ctx.addIssue(bindingIssue(index, `Variable "${variable}" is bound more than once`))
      continue
    }
    seen.add(variable)
    if (literalKeys.has(variable)) {
      ctx.addIssue(
        bindingIssue(
          index,
          `Variable "${variable}" must not also have a literal in extra_vars. Remove the literal and keep the value on the credential.`
        )
      )
    }
  }
}
