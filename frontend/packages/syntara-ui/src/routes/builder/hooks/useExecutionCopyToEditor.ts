import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from 'react'

import { useStepTypesQuery } from '../../../hooks/useStepTypesQuery'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { areStepTypeDenialsProjectScoped } from '../../../utils/nodeKindDenials'
import type { BuilderAction } from '../builderReducer'
import { blockedStepTypesIn, withoutStepTypes, type CanvasDefinition } from '../stepTypeCanvasGuards'
import { STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP } from '../stepTypePaletteGating'
import { collectCopiedRunActivityIds } from '../utils/executionState/collectCopiedRunActivityIds'
import { parseImportedDefinition } from '../utils/parseImportedDefinition'

export type ExecutionCopyData = {
  executionId: string
  workflowDefinition: Record<string, unknown>
  preserveWorkflow?: boolean
}

type Alert = { title: string; description?: string }

type UseExecutionCopyToEditorOptions = {
  executionCopy: ExecutionCopyData | undefined
  isWorkflowInitialized: boolean
  mostRecentExecutionId: string | null
  mostRecentRunPanelOpen: boolean
  /** Project whose step-type denies apply to the copied steps. */
  projectId: string | null | undefined
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  showSuccess: (alert: Alert) => void
  showError: (alert: Alert) => void
}

/**
 * The copy is waiting for the user to accept leaving out the step types they
 * may not write. `losesAllTriggers` is true when the run has triggers and every
 * one of them is of a blocked type, so the partial copy would have none.
 */
export type BlockedRunCopy = { labels: string[]; losesAllTriggers: boolean; isProjectScoped?: boolean }

/** The steps a partial copy left out, for the success toast. */
type RunCopyOmission = BlockedRunCopy

export type ExecutionCopyToEditor = {
  blockedRunCopy: BlockedRunCopy | null
  confirmBlockedRunCopy: () => void
  cancelBlockedRunCopy: () => void
}

/**
 * How the copy of the run's definition resolves, once it can. `copy-all` and
 * `unavailable` are applied by the effect; `resolved` means a prompt handler
 * already applied or dropped the copy.
 */
type RunCopyDecision = 'copy-all' | 'unavailable' | 'resolved'

export const URL_CLEANUP_DELAY_MS = 2_000

function clearExecutionParams() {
  const url = new URL(window.location.href)
  url.searchParams.delete('fromExecution')
  url.searchParams.delete('linkExecution')
  window.history.replaceState({}, '', url.pathname + url.search)
}

/** Whether the definition has triggers and removing `blockedKinds` would remove all of them. */
function losesAllTriggers(workflowDef: CanvasDefinition['workflowDef'], blockedKinds: ReadonlySet<string>): boolean {
  const triggers = workflowDef.triggers ?? []
  return triggers.length > 0 && triggers.every(({ type }) => (type ? blockedKinds.has(type) : false))
}

function copySuccessDescription(omission: RunCopyOmission | null): string {
  showSuccess({ title: 'Run copied to editor', description: copySuccessDescription(omission) })
  return { executionId, copiedRunActivityIds: collectCopiedRunActivityIds(workflowDef) }
}

/**
 * Load a run into the editor ("copy run to editor"), or link it to the current
 * graph when `preserveWorkflow` is set.
 *
 * Copying the run's definition adds its step types to the canvas, so it waits
 * for the project's step-type verdicts. When some step types are denied, it
 * returns `blockedRunCopy` and copies only once the user confirms leaving those
 * steps out. It fails closed when the verdicts are unavailable.
 */
export function useExecutionCopyToEditor({
  executionCopy,
  isWorkflowInitialized,
  mostRecentExecutionId,
  mostRecentRunPanelOpen,
  projectId,
  dispatch,
  markDirty,
  showSuccess,
  showError,
}: UseExecutionCopyToEditorOptions): ExecutionCopyToEditor {
  const hasAppliedRef = useRef(false)
  const appliedCopyRef = useRef<{ executionId: string; copiedRunActivityIds: string[] } | null>(null)
  const pinAppliedCopy = useCallback(
    (copy: NonNullable<typeof appliedCopyRef.current>) => {
      appliedCopyRef.current = copy
      dispatch({ type: 'SET_MOST_RECENT_EXECUTION', payload: copy })
    },
    [dispatch]
  )
  const [decision, setDecision] = useState<RunCopyDecision | null>(null)
  const currentWorkflow = useWorkflowStore((s) => s.currentWorkflow)

  const definition = executionCopy && !executionCopy.preserveWorkflow ? executionCopy.workflowDefinition : undefined
  const { nodeKindByKind, isLoading, isUnavailable } = useStepTypesQuery(projectId, { enabled: Boolean(definition) })
  const parsed = useMemo(() => (definition ? parseImportedDefinition(definition) : null), [definition])
  const verdictsReady = Boolean(projectId) && !isLoading && !isUnavailable
  const blocked = useMemo(
    () => (parsed && verdictsReady ? blockedStepTypesIn(parsed.workflowDef, nodeKindByKind) : []),
    [parsed, verdictsReady, nodeKindByKind]
  )

  // Settled during render rather than in the effect, so a verdict refetch after
  // the copy (for example a policy change) cannot open the prompt afterwards.
  const canDecide = parsed !== null && isWorkflowInitialized && Boolean(currentWorkflow) && decision === null
  if (canDecide && isUnavailable) {
    setDecision('unavailable')
  } else if (canDecide && verdictsReady && blocked.length === 0) {
    setDecision('copy-all')
  }

  useEffect(() => {
    if (!isWorkflowInitialized || !currentWorkflow) return

    const appliedCopy = appliedCopyRef.current
    if (appliedCopy && executionCopy) {
      if (mostRecentExecutionId !== appliedCopy.executionId || !mostRecentRunPanelOpen) {
        dispatch({ type: 'SET_MOST_RECENT_EXECUTION', payload: appliedCopy })
      }
      return
    }

    if (!executionCopy || hasAppliedRef.current) return
    if (executionCopy.preserveWorkflow) {
      hasAppliedRef.current = true
      pinAppliedCopy({
        executionId: executionCopy.executionId,
        copiedRunActivityIds: collectCopiedRunActivityIds(currentWorkflow),
      })
      return
    }

    if (!parsed) return
    if (decision === 'unavailable') {
      hasAppliedRef.current = true
      showError({ title: 'Cannot copy run to editor', description: STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP })
      clearExecutionParams()
    } else if (decision === 'copy-all') {
      hasAppliedRef.current = true
      pinAppliedCopy(copyRunToEditor(executionCopy.executionId, parsed, null, { dispatch, markDirty, showSuccess }))
    }
  }, [
    executionCopy,
    currentWorkflow,
    isWorkflowInitialized,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    parsed,
    decision,
    dispatch,
    markDirty,
    showSuccess,
    showError,
    pinAppliedCopy,
  ])

  useEffect(() => {
    const appliedCopy = appliedCopyRef.current
    if (!isWorkflowInitialized || !appliedCopy || mostRecentExecutionId !== appliedCopy.executionId || !mostRecentRunPanelOpen) {
      return
    }
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams(window.location.search)
      if (params.has('fromExecution') || params.has('linkExecution')) clearExecutionParams()
    }, URL_CLEANUP_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [executionCopy, isWorkflowInitialized, mostRecentExecutionId, mostRecentRunPanelOpen, decision])

  const isPromptOpen = canDecide && verdictsReady && blocked.length > 0
  const omission = useMemo<RunCopyOmission | null>(() => {
    if (!parsed || blocked.length === 0) return null
    const blockedKinds = new Set(blocked.map((stepType) => stepType.kind))
    return {
      labels: blocked.map((stepType) => stepType.label),
      losesAllTriggers: losesAllTriggers(parsed.workflowDef, blockedKinds),
      isProjectScoped: areStepTypeDenialsProjectScoped(blocked),
    }
  }, [parsed, blocked])

  const confirmBlockedRunCopy = useCallback(() => {
    if (!executionCopy || !parsed || !omission || hasAppliedRef.current) return
    hasAppliedRef.current = true
    setDecision('resolved')
    const filtered = withoutStepTypes(
      parsed,
      blocked.map((stepType) => stepType.kind)
    )
    pinAppliedCopy(copyRunToEditor(executionCopy.executionId, filtered, omission, { dispatch, markDirty, showSuccess }))
  }, [executionCopy, parsed, blocked, omission, dispatch, markDirty, showSuccess, pinAppliedCopy])

  const cancelBlockedRunCopy = useCallback(() => {
    if (hasAppliedRef.current) return
    hasAppliedRef.current = true
    setDecision('resolved')
    clearExecutionParams()
  }, [])

  const blockedRunCopy = isPromptOpen ? omission : null

  return { blockedRunCopy, confirmBlockedRunCopy, cancelBlockedRunCopy }
}
