import { z } from 'zod'

import { stepSettingsSchema } from './shared/stepSettingsSchema'
import { optionalNumber } from './shared/formSchemaUtils'

const positiveWholeNumber = optionalNumber.refine(
  (value) => value === undefined || (Number.isInteger(value) && value > 0),
  'Enter a positive whole number'
)

/**
 * Zod schema for the AI Agent step form.
 * Single source of truth for shape and client-side validation.
 */
export const aiAgentFormSchema = z
  .object({
    name: z.string(),
    llm_model_id: z.string().optional(),
    prompt: z.string().optional(),
    tool_selection_strategy: z.enum(['ALL', 'NONE', 'SELECTED']).optional(),
    tool_selections: z.array(z.string()).optional(),
    max_model_calls: positiveWholeNumber.refine((value) => value === undefined || value <= 32, {
      message: 'Maximum model calls is 32',
    }),
    max_tool_calls: positiveWholeNumber,
    max_graph_steps: positiveWholeNumber.refine((value) => value === undefined || value >= 2, {
      message: 'Enter at least 2 graph steps',
    }),
    integration_connections: z.array(z.object({ integration_id: z.string(), credential_id: z.string() })).optional(),
    credential_id: z.string().optional(),
    responseSchema: z.string().optional(),
    settings: stepSettingsSchema.optional(),
  })
  .superRefine((data, ctx) => {
    const v = data.responseSchema?.trim()
    if (!v) return

    let parsed: unknown
    try {
      parsed = JSON.parse(v)
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['responseSchema'],
        message: 'Invalid JSON',
      })
      return
    }

    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['responseSchema'],
        message: 'Response schema must be a JSON object',
      })
    }
  })

export type AIAgentFormData = z.infer<typeof aiAgentFormSchema>
