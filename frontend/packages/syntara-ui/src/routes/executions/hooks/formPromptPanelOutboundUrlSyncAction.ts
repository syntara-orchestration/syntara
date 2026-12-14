export type FormPromptOutboundUrlSyncInput = Readonly<{
  executionId: string | undefined
  wasPanelOpen: boolean
  panelOpen: boolean
  selectedFormPromptId: string | undefined
  formPromptIdFromUrl: string | null
}>

export type FormPromptOutboundUrlSyncAction = 'clear-url' | 'set-url' | 'none'

/** Derives whether the execution URL should gain or lose the `form_prompt` search param. */
export function getFormPromptOutboundUrlSyncAction(
  input: FormPromptOutboundUrlSyncInput
): FormPromptOutboundUrlSyncAction {
  if (!input.executionId) {
    return 'none'
  }
  if (input.wasPanelOpen && !input.panelOpen && input.formPromptIdFromUrl) {
    return 'clear-url'
  }
  if (!input.wasPanelOpen && input.panelOpen && input.selectedFormPromptId && !input.formPromptIdFromUrl) {
    return 'set-url'
  }
  return 'none'
}
