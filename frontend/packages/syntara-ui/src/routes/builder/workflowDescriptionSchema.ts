import { z } from 'zod'

export const WORKFLOW_DESCRIPTION_MAX_LENGTH = 1024

export const workflowDescriptionSchema = z.object({
  description: z
    .string()
    .max(WORKFLOW_DESCRIPTION_MAX_LENGTH)
    .transform((value) => value.trim()),
})

export type WorkflowDescriptionFormData = z.infer<typeof workflowDescriptionSchema>
