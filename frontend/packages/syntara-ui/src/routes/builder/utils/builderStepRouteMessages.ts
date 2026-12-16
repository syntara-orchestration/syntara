export function builderStepNotFoundAlert(stepId: string): { title: string; description: string } {
  return {
    title: 'Step not found',
    description: `No step "${stepId}" exists in this workflow. It may have been removed or the link is outdated.`,
  }
}
