import type { ExecutionsAPI } from '@syntara/contracts'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { executionsClient } from '../../client'
import { useQueryState } from '../../components/states/useQueryState'
import { useElapsedTime } from '../../hooks/useElapsedTime'
import { formatElapsedTime } from '../../utils/dateUtils'
import { detachPromise } from '../../utils/detachPromise'
import type { RetryInputOverridesState } from '../executions/retryInputOverrides'
import type { RunDetailsPanelExpandControl } from '../executions/RunDetailsPanelExpandButton'
import { parseCompositeKey } from '../workflows/execution/utils/activityState'
import {
  selectRetryReplayBaseline,
  useExecutionStore,
  useExecutionStoreActions,
  useExecutionWithLiveStatus,
  type ExecutionMetadata,
} from '../workflows/stores/useExecutionStore'

import { LoadingErrorState, type ViewMode } from './ExecutionDetailsPanelHeader'
import { SinglePanelLayout, ThreePanelLayout } from './ExecutionDetailsPanelLayouts'
import { useSelectedActivity } from './hooks/useSelectedActivity'
import { useActivityFilters } from './useActivityFilters'
import { isTriggerActivityType, useActivityNameMap, type WorkflowDefShape } from './useActivityNameMap'
import { buildFormFieldOrderMap } from './utils/formFieldOrder'

export type { WorkflowDefShape } from './useActivityNameMap'

type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']

const ACTIVE_STATUSES = new Set<ExecutionStatus>(['running', 'pending', 'paused'])

type ExecutionDetailsPanelProps = {
  executionId: string
  workflowDefinition?: WorkflowDefShape | null
  selectedNodeId?: string | null
  selectedNodeName?: string | null
  onNodeSelect?: (nodeId: string, nodeName: string, activityKey?: string) => void
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
  retryMode?: boolean
  retryInputOverrides?: RetryInputOverridesState
}

export function ExecutionDetailsPanel({
  executionId,
  workflowDefinition,
  selectedNodeId,
  selectedNodeName: selectedNodeNameProp,
  onNodeSelect,
  headerLabel,
  onClosePanel,
  panelExpandControl,
  retryMode = false,
  retryInputOverrides,
}: Readonly<ExecutionDetailsPanelProps>) {
  const { setActivityExecutions } = useExecutionStoreActions()
  const activityStates = useExecutionStore((s) => s.activityStates)
  const replayBaselineAt = useExecutionStore(selectRetryReplayBaseline)
  const [retryModeViewMode, setRetryModeViewMode] = useState<ViewMode>('details')
  const [viewMode, setViewMode] = useState<ViewMode>('overview')

  const executionQuery = executionsClient.useQuery('get', '/executions/{execution_id}', {
    params: {
      path: { execution_id: executionId },
      query: { include: 'activities' },
    },
  })

  const execution = useExecutionWithLiveStatus(executionQuery.data)
  const isRunning = execution?.status != null && ACTIVE_STATUSES.has(execution.status)
  const startedAtValue = execution?.created_at ?? null

  const { elapsedMs, now } = useElapsedTime(startedAtValue, execution?.completed_at, isRunning)
  const elapsedLabel = elapsedMs !== undefined ? formatElapsedTime(elapsedMs) : undefined

  const activities = execution?.activities
  const executionMetadata = (execution as { execution_metadata?: ExecutionMetadata } | undefined)?.execution_metadata

  const { injectPreResolvedStates, setExecutionMetadata } = useExecutionStore.getState()

  useEffect(() => {
    if (activities) {
      setActivityExecutions(activities)
    }

    // Pre-resolved nodes may not have ActivityExecution records yet (backend race).
    // Inject SKIPPED states for any that are missing from the activity list.
    const preResolved = executionMetadata?.pre_resolved_nodes
    if (preResolved) {
      const existingIds = new Set((activities ?? []).map((a) => a.activity_id))
      const missing = Object.keys(preResolved).filter((id) => !existingIds.has(id))
      injectPreResolvedStates(missing)
    }

    setExecutionMetadata(executionMetadata ?? null)
  }, [activities, executionMetadata, setActivityExecutions, injectPreResolvedStates, setExecutionMetadata])

  const { nameMap, activityOrder } = useActivityNameMap(workflowDefinition, activityStates)
  const formFieldOrderMap = useMemo(() => buildFormFieldOrderMap(workflowDefinition), [workflowDefinition])

  // The run's activity list shows executable steps only; triggers (e.g. the
  // manual "start" row) are excluded. Filter them out once here so the Overview
  // table and the Details list stay consistent. This hides trigger rows from
  // the list only — their ActivityExecution records are untouched and their
  // data remains available (e.g. Invocation details).
  const executableActivityOrder = useMemo(
    () => activityOrder.filter((item) => !isTriggerActivityType(item.type)),
    [activityOrder]
  )

  const { filters, filteredActivityOrder, handleFilterChange, hasActiveFilters } = useActivityFilters(
    executableActivityOrder,
    activityStates
  )

  const hasFilteredOutActivities = hasActiveFilters && executableActivityOrder.length > 0
  const showFilters = executableActivityOrder.length > 0 || hasActiveFilters

  const { effectiveKey, displayStepName, selectedNodeState, selectedNodeType, handleRowClick } = useSelectedActivity({
    selectedNodeId,
    selectedNodeNameProp,
    activityStates,
    activityOrder: executableActivityOrder,
    nameMap,
    onNodeSelect,
  })
  const selectedNodeBaseId = effectiveKey ? parseCompositeKey(effectiveKey).baseId : undefined
  const formFieldOrder = selectedNodeBaseId ? formFieldOrderMap.get(selectedNodeBaseId) : undefined

  const effectiveViewMode: ViewMode = retryMode ? retryModeViewMode : viewMode

  const handleViewModeChange = useCallback(
    (mode: ViewMode) => {
      if (retryMode) {
        setRetryModeViewMode(mode)
      } else {
        setViewMode(mode)
      }
      if (mode === 'details' && effectiveKey === null && filteredActivityOrder.length > 0) {
        const first = filteredActivityOrder[0]
        handleRowClick(first.id, first.name ?? first.id)
      }
    },
    [effectiveKey, filteredActivityOrder, handleRowClick, retryMode]
  )

  const queryState = useQueryState(executionQuery, {
    title: 'Error loading execution',
    onRetry: () => detachPromise(executionQuery.refetch()),
  })

  if (queryState || !execution) {
    return <LoadingErrorState queryState={queryState} />
  }

  if (effectiveViewMode === 'details') {
    return (
      <ThreePanelLayout
        execution={execution}
        elapsedLabel={elapsedLabel}
        isRunning={isRunning}
        activityStates={activityStates}
        activityOrder={filteredActivityOrder}
        hasFilteredOutActivities={hasFilteredOutActivities}
        showFilters={showFilters}
        filters={filters}
        onFilterChange={handleFilterChange}
        selectedNodeId={effectiveKey}
        detailNodeId={effectiveKey}
        displayStepName={displayStepName}
        executionId={executionId}
        selectedNodeState={selectedNodeState}
        selectedNodeType={selectedNodeType}
        formFieldOrder={formFieldOrder}
        viewMode={effectiveViewMode}
        onViewModeChange={handleViewModeChange}
        onRowClick={handleRowClick}
        headerLabel={headerLabel}
        onClosePanel={onClosePanel}
        replayBaselineAt={replayBaselineAt}
        panelExpandControl={panelExpandControl}
        retryMode={retryMode}
        retryInputOverrides={retryInputOverrides}
      />
    )
  }

  return (
    <SinglePanelLayout
      execution={execution}
      elapsedLabel={elapsedLabel}
      isRunning={isRunning}
      activityStates={activityStates}
      activityOrder={filteredActivityOrder}
      nameMap={nameMap}
      hasFilteredOutActivities={hasFilteredOutActivities}
      showFilters={showFilters}
      filters={filters}
      onFilterChange={handleFilterChange}
      now={now}
      viewMode={effectiveViewMode}
      onViewModeChange={handleViewModeChange}
      onRowClick={handleRowClick}
      selectedNodeId={effectiveKey}
      headerLabel={headerLabel}
      onClosePanel={onClosePanel}
      replayBaselineAt={replayBaselineAt}
      panelExpandControl={panelExpandControl}
    />
  )
}
