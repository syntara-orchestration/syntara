import { z } from 'zod'

export const IMPORT_WORKFLOW_NAME_MAX_LENGTH = 255

/** Cap work on hostile uploads before stripping markup-like segments. */
const NORMALIZE_INPUT_CAP = 4096

function stripControlAndBidiCharacters(value: string): string {
  let sanitized = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    const isControlOrBidi =
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f) ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    if (!isControlOrBidi) {
      sanitized += value[i]
    }
  }
  return sanitized
}

function stripMarkupLikeTags(value: string): string {
  const bounded = value.length > NORMALIZE_INPUT_CAP ? value.slice(0, NORMALIZE_INPUT_CAP) : value
  return bounded.replace(/<[^>]*>/g, '')
}

/** Sanitizes workflow names from user uploads before they enter the form or API payload. */
export function normalizeImportedWorkflowName(raw: string): string {
  return stripControlAndBidiCharacters(stripMarkupLikeTags(raw)).trim().slice(0, IMPORT_WORKFLOW_NAME_MAX_LENGTH)
}

const importWorkflowNameSchema = z
  .string()
  .transform(normalizeImportedWorkflowName)
  .pipe(
    z
      .string()
      .min(1, 'Workflow name is required')
      .max(IMPORT_WORKFLOW_NAME_MAX_LENGTH, 'Name must be 255 characters or fewer')
  )

export const importWorkflowSchema = z.object({
  name: importWorkflowNameSchema,
  file: z
    .instanceof(File, { message: 'Workflow file is required' })
    .optional()
    .refine((value) => value instanceof File, 'Workflow file is required'),
})

export type ImportWorkflowFormData = z.infer<typeof importWorkflowSchema>
