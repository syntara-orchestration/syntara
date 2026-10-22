import type { BuilderState } from './builderReducer'

/** Default builder UI state for a new or freshly loaded workflow. */
export function getInitialBuilderState(): BuilderState {
  return {
    confirmDialogOpen: false,
    forceRunConfirmation: false,
    deleteDialogOpen: false,
    unsavedStepEditorDialogOpen: false,
    detailsOpen: false,
    historyCardOpen: false,
    versionHistoryOpen: false,
    viewingVersion: null,
    isKebabOpen: false,
    addStepPanelOpen: false,
    stepEditorMode: null,
    stepEditorStepTypeId: null,
    stepEditorStepSubtypeId: null,
    selectedNode: null,
    sourceNodeId: null,
    targetNodeId: null,
    edgeIdToReplace: null,
    sourceHandle: undefined,
    targetHandle: undefined,
    replacementNodeId: null,
    newNodeDesiredPosition: null,
    mostRecentExecutionId: null,
    copiedRunActivityIds: null,
    mostRecentRunPanelOpen: false,
    selectedTriggerIndex: 0,
    workflowName: '',
    workflowDescription: '',
    validationErrors: [],
    validationBannerDismissed: false,
    validationSource: null,
  }
}
