export function buildStepEditorInlineTitleEditAriaLabel(stepName: string): string {
  const trimmed = stepName.trim()
  if (trimmed.length > 0) {
    return `Edit ${trimmed} name`
  }
  return 'Edit step name'
}
