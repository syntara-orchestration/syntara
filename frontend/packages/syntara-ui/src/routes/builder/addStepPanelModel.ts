import type { NodeKind } from '../../hooks/useStepTypesQuery'

import { sortStepOptionsByOrder } from './buildAddStepSearchItems'
import { StepRegistry, type StepTypeDefinition } from './registry/StepRegistry'
import type { StepTypeOption } from './StepTypeOptionsList'
import {
  filterRestrictedEntries,
  gatePaletteEntries,
  STEP_TYPE_NO_PROJECT_TOOLTIP,
  STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP,
  type GatedPaletteEntry,
} from './stepTypePaletteGating'

type AddStepFailClosed = {
  isFailClosed: boolean
  message: string
}

type RegisteredStepFilter = {
  hasNoWorkflowSteps?: boolean
  sourceNodeId?: string | null
  replacementNodeId?: string | null
}

type VisiblePaletteParams = {
  hasNoWorkflowSteps?: boolean
  selectedStepType: string | null
  isSearching: boolean
  isLoading: boolean
  showRestricted: boolean
  stepTypes: readonly GatedPaletteEntry<StepTypeDefinition>[]
  nodeKindByKind: ReadonlyMap<string, NodeKind>
  isFailClosed: boolean
  failClosedMessage: string
}

export type VisibleAddStepPalette = {
  enforcedSelectedStepType: string | null
  selectedStep: StepTypeDefinition | null | undefined
  isShowingSubtypeList: boolean
  entries: GatedPaletteEntry<StepTypeOption>[]
  restrictedCount: number
  hiddenCount: number
  hasRestrictionSwitch: boolean
  panelTitle: string
}

/**
 * Step-type denies are evaluated per project. Without one the verdicts are
 * unknown, so the panel fails closed like an unavailable endpoint.
 */
export function resolveAddStepFailClosed(
  projectId: string | null | undefined,
  isUnavailable: boolean
): AddStepFailClosed {
  const isMissingProject = !projectId
  return {
    isFailClosed: isUnavailable || isMissingProject,
    message: isMissingProject ? STEP_TYPE_NO_PROJECT_TOOLTIP : STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP,
  }
}

/** Triggers only on an empty canvas; triggers are omitted when connecting or replacing a step. */
export function selectRegisteredStepTypes(
  allSteps: readonly StepTypeDefinition[],
  options: RegisteredStepFilter
): StepTypeDefinition[] {
  if (options.hasNoWorkflowSteps) {
    return allSteps.filter((step) => step.category === 'trigger')
  }
  if (options.sourceNodeId || options.replacementNodeId) {
    return allSteps.filter((step) => step.category !== 'trigger')
  }
  return [...allSteps]
}

export function buildSearchableStepTypes(
  stepTypes: readonly GatedPaletteEntry<StepTypeDefinition>[],
  nodeKindByKind: ReadonlyMap<string, NodeKind>,
  failClosed: AddStepFailClosed
): GatedPaletteEntry<StepTypeDefinition>[] {
  return stepTypes
    .filter((step) => !step.isDisabled)
    .map((step) => toSearchableStepType(step, nodeKindByKind, failClosed))
}

export function addStepSearchLabel(hasNoWorkflowSteps?: boolean): string {
  return hasNoWorkflowSteps ? 'Search trigger steps' : 'Search steps'
}

/** Results update immediately; announcements wait for a pause and clear when not searching. */
export function visibleSearchStatus(isSearching: boolean, debouncedMessage: string): string {
  return isSearching ? debouncedMessage : ''
}

export function resolveVisibleAddStepPalette(params: VisiblePaletteParams): VisibleAddStepPalette {
  const enforcedSelectedStepType = params.hasNoWorkflowSteps ? 'trigger' : params.selectedStepType
  const selectedStep = enforcedSelectedStepType ? StepRegistry.get(enforcedSelectedStepType) : null
  const isShowingSubtypeList = hasSelectableSubtypes(selectedStep) && !params.isSearching
  const gatedSubtypes = gatePaletteEntries(
    sortStepOptionsByOrder(selectedStep?.subtypes ?? []),
    params.nodeKindByKind,
    params.isFailClosed,
    params.failClosedMessage
  )
  // When failing closed every entry is restricted. Hiding them all would leave
  // an empty palette, so they stay listed, disabled, with an explanation.
  const { entries, restrictedCount } = filterRestrictedEntries<StepTypeOption>(
    isShowingSubtypeList ? gatedSubtypes : params.stepTypes,
    params.isFailClosed || params.showRestricted
  )
  const hiddenCount = params.showRestricted ? 0 : restrictedCount

  return {
    enforcedSelectedStepType,
    selectedStep,
    isShowingSubtypeList,
    entries,
    restrictedCount,
    hiddenCount,
    hasRestrictionSwitch: !params.isLoading && !params.isFailClosed && restrictedCount > 0,
    panelTitle: resolveAddStepPanelTitle({
      hasNoWorkflowSteps: params.hasNoWorkflowSteps,
      selectedStep,
      isShowingSubtypeList,
    }),
  }
}

function toSearchableStepType(
  step: GatedPaletteEntry<StepTypeDefinition>,
  nodeKindByKind: ReadonlyMap<string, NodeKind>,
  failClosed: AddStepFailClosed
): GatedPaletteEntry<StepTypeDefinition> {
  if (!step.subtypes?.length) return step
  const visibleSubtypes = gatePaletteEntries(
    sortStepOptionsByOrder(step.subtypes),
    nodeKindByKind,
    failClosed.isFailClosed,
    failClosed.message
  ).filter((subtype) => !subtype.isDisabled)
  return { ...step, subtypes: visibleSubtypes }
}

function hasSelectableSubtypes(step: StepTypeDefinition | null | undefined): boolean {
  return Boolean(step?.subtypes?.length)
}

function resolveAddStepPanelTitle(params: {
  hasNoWorkflowSteps?: boolean
  selectedStep: StepTypeDefinition | null | undefined
  isShowingSubtypeList: boolean
}): string {
  if (params.hasNoWorkflowSteps && params.selectedStep) {
    return params.selectedStep.selectionTitle ?? 'Select a trigger step type'
  }
  if (params.isShowingSubtypeList && params.selectedStep) {
    return params.selectedStep.selectionTitle ?? 'Select a step type'
  }
  return 'Add step'
}
