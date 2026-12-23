export type BuilderQolCanvasCompanionPanelFlags = Readonly<{
  isStepEditorOpen: boolean
  isAddStepPanelOpen: boolean
  canEdit: boolean
  historyCardOpen: boolean
  isNew: boolean
  detailsOpen: boolean
  versionHistoryOpen: boolean
}>

/** Side panels beside the QoL canvas that narrow the column. */
export function isBuilderQolCanvasCompanionPanelsOpen(flags: BuilderQolCanvasCompanionPanelFlags): boolean {
  if (flags.isStepEditorOpen) return false
  if (flags.isAddStepPanelOpen && flags.canEdit) return true
  if (flags.historyCardOpen && !flags.isNew) return true
  if (flags.detailsOpen) return true
  if (flags.versionHistoryOpen) return true
  return false
}
