import type { BuilderState, ValidationError } from './builderReducer'
import { initWorkflowRunPanelState } from './builderReducerInitRunPanel'

export type InitWorkflowPayload = {
  name: string
  description: string
  initialViewVersion?: number | null
  preserveMostRecentRun?: boolean
  pendingSaveValidationErrors?: ValidationError[]
}

function pendingSaveValidationState(pending?: ValidationError[]) {
  const errors = pending ?? []
  return {
    validationErrors: errors,
    validationBannerDismissed: false,
    validationSource: errors.length > 0 ? ('save' as const) : null,
  }
}

/** Reset builder UI when loading or creating a workflow (see INIT_WORKFLOW). */
export function applyInitWorkflowState(state: BuilderState, payload: InitWorkflowPayload): BuilderState {
  const runPanel = initWorkflowRunPanelState(state, payload.preserveMostRecentRun)
  return {
    ...state,
    workflowName: payload.name,
    workflowDescription: payload.description,
    selectedNode: null,
    stepEditorMode: null,
    stepEditorStepTypeId: null,
    stepEditorStepSubtypeId: null,
    addStepPanelOpen: false,
    detailsOpen: false,
    historyCardOpen: false,
    versionHistoryOpen: payload.initialViewVersion != null,
    viewingVersion: payload.initialViewVersion ?? null,
    selectedTriggerIndex: 0,
    ...runPanel,
    ...pendingSaveValidationState(payload.pendingSaveValidationErrors),
    sourceNodeId: null,
    targetNodeId: null,
    edgeIdToReplace: null,
    sourceHandle: undefined,
    targetHandle: undefined,
    replacementNodeId: null,
    newNodeDesiredPosition: null,
  }
}
