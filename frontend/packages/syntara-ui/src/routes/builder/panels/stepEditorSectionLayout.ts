export type StepEditorSectionKey = 'input' | 'parameters' | 'output'

export type StepEditorSectionLayout = 'split' | StepEditorSectionKey

export const STEP_EDITOR_SECTION_ACTION_LABELS: Record<StepEditorSectionKey, { expand: string; restore: string }> = {
  input: {
    expand: 'Expand input section',
    restore: 'Restore input section layout',
  },
  parameters: {
    expand: 'Expand parameters and settings section',
    restore: 'Restore parameters and settings section layout',
  },
  output: {
    expand: 'Expand output section',
    restore: 'Restore output section layout',
  },
}
