import { Alert, Divider, Flex, FlexItem, Stack, StackItem } from '@patternfly/react-core'
import type { ExecutionsAPI } from '@syntara/contracts'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { executionsClient } from '../../client'
import { FilterBar } from '../../components/filters/FilterBar'
import { SynPanel } from '../../components/layout/SynPanel'
import { SynEmptyStateFilter } from '../../components/states/SynEmptyStateFilter'
import { useQueryState } from '../../components/states/useQueryState'
import { useElapsedTime } from '../../hooks/useElapsedTime'
import type { FilterConfig } from '../../types/filters'
import { formatElapsedTime } from '../../utils/dateUtils'
import { detachPromise } from '../../utils/detachPromise'
import type { RetryInputOverridesState } from '../executions/retryInputOverrides'
import type { RunDetailsPanelExpandControl } from '../executions/RunDetailsPanelExpandButton'
import { StepExecutionDetailsPanel } from '../executions/StepExecutionDetailsPanel'
import type { ActivityState } from '../workflows/execution/types'
import { parseCompositeKey } from '../workflows/execution/utils/activityState'
import {
  selectRetryReplayBaseline,
  useExecutionStore,
  useExecutionStoreActions,
  useExecutionWithLiveStatus,
  type ExecutionMetadata,
} from '../workflows/stores/useExecutionStore'

import { ACTIVITY_FILTER_DEFINITIONS } from './activityFilterDefinitions'
import { CompactActivityList } from './CompactActivityList'
import { ExecutionActivityTable } from './ExecutionActivityTable'
import type { ActivityOrderItem } from './ExecutionActivityTable'
import styles from './ExecutionDetailsPanel.module.css'
import { HeaderMetadata, LoadingErrorState, NoSelectionState, type ViewMode } from './ExecutionDetailsPanelHeader'
import { useSelectedActivity } from './hooks/useSelectedActivity'
import { useActivityFilters } from './useActivityFilters'
import { useActivityNameMap, type WorkflowDefShape } from './useActivityNameMap'

export type { WorkflowDefShape } from './useActivityNameMap'

type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']

const ACTIVE_STATUSES = new Set<ExecutionStatus>(['running', 'pending', 'paused'])

type ExecutionDetailsPanelProps = {
  executionId: string
  workflowDefinition?: WorkflowDefShape | null
  selectedNodeId?: string | null
  selectedNodeName?: string | null
  onNodeSelect?: (nodeId: string, nodeName: string) => void
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
  retryMode?: boolean
  retryInputOverrides?: RetryInputOverridesState
}

type RunDetailsPanelHeaderProps = {
  execution: {
    started_at?: string | null
    created_at?: string | null
    completed_at?: string | null
    status?: ExecutionStatus | null
  }
  elapsedLabel?: string
  isRunning: boolean
  viewMode: ViewMode
  onViewModeChange: (mode: ViewMode) => void
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
}

function RunDetailsPanelHeader({
  execution,
  elapsedLabel,
  isRunning,
  viewMode,
  onViewModeChange,
  headerLabel,
  onClosePanel,
  panelExpandControl,
}: Readonly<RunDetailsPanelHeaderProps>) {
  return (
    <StackItem className={styles.header} data-testid="execution-details-panel-header">
      <HeaderMetadata
        execution={execution}
        elapsedLabel={elapsedLabel}
        isRunning={isRunning}
        viewMode={viewMode}
        onViewModeChange={onViewModeChange}
        headerLabel={headerLabel}
        onClosePanel={onClosePanel}
        panelExpandControl={panelExpandControl}
      />
    </StackItem>
  )
}

type ThreePanelLayoutProps = {
  execution: {
    started_at?: string | null
    created_at?: string | null
    completed_at?: string | null
    status?: ExecutionStatus | null
  }
  elapsedLabel?: string
  isRunning: boolean
  activityStates: Map<string, ActivityState>
  activityOrder: ActivityOrderItem[]
  hasFilteredOutActivities: boolean
  showFilters: boolean
  filters: FilterConfig[]
  onFilterChange: (filters: FilterConfig[]) => void
  selectedNodeId: string | null
  detailNodeId: string | null
  displayStepName: string | null
  executionId: string
  selectedNodeState?: ActivityState
  selectedNodeType?: string
  viewMode: ViewMode
  onViewModeChange: (mode: ViewMode) => void
  onRowClick?: (nodeId: string, nodeName: string) => void
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
  replayBaselineAt?: string | null
  retryMode: boolean
  retryInputOverrides?: RetryInputOverridesState
}

function ThreePanelLayout({
  execution,
  elapsedLabel,
  isRunning,
  activityStates,
  activityOrder,
  hasFilteredOutActivities,
  showFilters,
  filters,
  onFilterChange,
  selectedNodeId,
  detailNodeId,
  displayStepName,
  executionId,
  selectedNodeState,
  selectedNodeType,
  viewMode,
  onViewModeChange,
  onRowClick,
  headerLabel,
  onClosePanel,
  panelExpandControl,
  replayBaselineAt,
  retryMode,
  retryInputOverrides,
}: Readonly<ThreePanelLayoutProps>) {
  const retryTarget = retryInputOverrides
    ? findRetryInputOverrideTarget(detailNodeId, retryInputOverrides.targets)
    : undefined
  const retryInputOverride =
    retryTarget && retryInputOverrides
      ? {
          target: retryTarget,
          canEdit: retryInputOverrides.canEdit,
          isDisabled: retryInputOverrides.isDisabled,
          savedOverride: retryInputOverrides.savedOverrides[retryTarget.id],
          draft: retryInputOverrides.drafts[retryTarget.id],
          error: retryInputOverrides.errors[retryTarget.id],
          isEditing: retryInputOverrides.editingTargetIds.has(retryTarget.id),
          onEdit: retryInputOverrides.onEdit,
          onCancel: retryInputOverrides.onCancel,
          onSave: retryInputOverrides.onSave,
          onDraftChange: retryInputOverrides.onDraftChange,
        }
      : undefined

  return (
    <SynPanel
      hasNoPadding
      isFullHeight
      style={{
        height: '100%',
        maxHeight: '100%',
        width: '100%',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      <Stack className={styles.panelStack}>
        <RunDetailsPanelHeader
          execution={execution}
          elapsedLabel={elapsedLabel}
          isRunning={isRunning}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          headerLabel={headerLabel}
          onClosePanel={onClosePanel}
          panelExpandControl={panelExpandControl}
        />

        <StackItem isFilled className={styles.contentFlex}>
          <Flex
            className={styles.detailsBodyRow}
            flexWrap={{ default: 'nowrap' }}
            alignItems={{ default: 'alignItemsStretch' }}
            gap={{ default: 'gapNone' }}
          >
            <FlexItem
              className={retryMode ? `${styles.activityList} ${styles.activityListRetryMode}` : styles.activityList}
            >
              <Stack className={styles.activityListColumn}>
                {showFilters && (
                  <StackItem className={`${styles.activityListFilter} ${styles.filterBarWrapperInActivityList}`}>
                    <section aria-label="Activity filter">
                      <FilterBar
                        fieldDefinitions={ACTIVITY_FILTER_DEFINITIONS}
                        filters={filters}
                        onFilterChange={onFilterChange}
                        isCompact
                        className={styles.filterBar}
                      />
                    </section>
                  </StackItem>
                )}
                <StackItem isFilled className={styles.activityListScrollWrapper}>
                  {activityOrder.length === 0 && hasFilteredOutActivities ? (
                    <SynEmptyStateFilter clearAllFilters={() => onFilterChange([])} />
                  ) : (
                    <CompactActivityList
                      activityStates={activityStates}
                      activityOrder={activityOrder}
                      onRowClick={onRowClick}
                      selectedNodeId={selectedNodeId}
                      replayBaselineAt={replayBaselineAt}
                    />
                  )}
                </StackItem>
              </Stack>
            </FlexItem>

            <Divider orientation={{ default: 'vertical' }} />

            <FlexItem flex={{ default: 'flex_1' }} className={styles.stepDetailsPane}>
              {detailNodeId && displayStepName ? (
                <StepExecutionDetailsPanel
                  stepId={detailNodeId}
                  stepName={displayStepName}
                  executionId={executionId}
                  stepState={selectedNodeState}
                  stepType={selectedNodeType}
                  replayBaselineAt={replayBaselineAt}
                  retryInputOverride={retryInputOverride}
                />
              ) : (
                <NoSelectionState />
              )}
            </FlexItem>
          </Flex>
        </StackItem>
      </Stack>
    </SynPanel>
  )
}

function resolveErrorDetails(errorDetails: string | null | undefined, nameMap: Map<string, string>): string | null {
  if (!errorDetails || nameMap.size === 0) return errorDetails ?? null
  let resolved = errorDetails
  for (const [id, name] of nameMap) {
    resolved = resolved.replaceAll(`${id}: `, `${name}: `)
  }
  return resolved
}

type SinglePanelLayoutProps = {
  execution: {
    started_at?: string | null
    created_at?: string | null
    completed_at?: string | null
    status?: ExecutionStatus | null
    error_details?: string | null
  }
  elapsedLabel?: string
  isRunning: boolean
  activityStates: Map<string, ActivityState>
  activityOrder: ActivityOrderItem[]
  nameMap: Map<string, string>
  hasFilteredOutActivities: boolean
  showFilters: boolean
  filters: FilterConfig[]
  onFilterChange: (filters: FilterConfig[]) => void
  now: number
  viewMode: ViewMode
  onViewModeChange: (mode: ViewMode) => void
  onRowClick?: (nodeId: string, nodeName: string) => void
  selectedNodeId?: string | null
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
  replayBaselineAt?: string | null
}

function findRetryInputOverrideTarget(
  detailNodeId: string | null,
  targets: RetryInputOverridesState['targets']
): RetryInputOverridesState['targets'][number] | undefined {
  if (!detailNodeId) return undefined
  const exactTarget = targets.find((target) => target.id === detailNodeId)
  if (exactTarget) return exactTarget
  const baseId = parseCompositeKey(detailNodeId).baseId
  return targets.find((target) => parseCompositeKey(target.id).baseId === baseId)
}

function SinglePanelLayout({
  execution,
  elapsedLabel,
  isRunning,
  activityStates,
  activityOrder,
  nameMap,
  hasFilteredOutActivities,
  showFilters,
  filters,
  onFilterChange,
  now,
  viewMode,
  onViewModeChange,
  onRowClick,
  selectedNodeId,
  headerLabel,
  onClosePanel,
  panelExpandControl,
  replayBaselineAt,
}: Readonly<SinglePanelLayoutProps>) {
  const resolvedError = useMemo(
    () => resolveErrorDetails(execution.error_details, nameMap),
    [execution.error_details, nameMap]
  )
  return (
    <SynPanel
      hasNoPadding
      isFullHeight
      style={{
        height: '100%',
        maxHeight: '100%',
        width: '100%',
        flexShrink: 0,
        overflow: 'hidden',
      }}
    >
      <Stack className={styles.panelStack}>
        <RunDetailsPanelHeader
          execution={execution}
          elapsedLabel={elapsedLabel}
          isRunning={isRunning}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          headerLabel={headerLabel}
          onClosePanel={onClosePanel}
          panelExpandControl={panelExpandControl}
        />

        {showFilters && (
          <StackItem className={styles.filterBarWrapper}>
            <section aria-label="Activity filter">
              <FilterBar
                fieldDefinitions={ACTIVITY_FILTER_DEFINITIONS}
                filters={filters}
                onFilterChange={onFilterChange}
                isCompact
                className={styles.filterBar}
              />
            </section>
          </StackItem>
        )}

        <StackItem isFilled className={styles.overviewBody}>
          {execution.status === 'failed' && resolvedError && (
            <div className={styles.overviewError}>
              <Alert variant="danger" isInline isPlain title="Execution failed">
                {resolvedError}
              </Alert>
            </div>
          )}

          {activityOrder.length === 0 && hasFilteredOutActivities ? (
            <SynEmptyStateFilter clearAllFilters={() => onFilterChange([])} />
          ) : (
            <div className={styles.overviewTable}>
              <ExecutionActivityTable
                activityStates={activityStates}
                activityOrder={activityOrder}
                now={now}
                executionError={resolvedError}
                onRowClick={onRowClick}
                selectedNodeId={selectedNodeId}
                replayBaselineAt={replayBaselineAt}
              />
            </div>
          )}
        </StackItem>
      </Stack>
    </SynPanel>
  )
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

  const { filters, filteredActivityOrder, handleFilterChange, hasActiveFilters } = useActivityFilters(
    activityOrder,
    activityStates
  )

  const hasFilteredOutActivities = hasActiveFilters && activityOrder.length > 0
  const showFilters = activityOrder.length > 0 || hasActiveFilters

  const { effectiveKey, displayStepName, selectedNodeState, selectedNodeType, handleRowClick } = useSelectedActivity({
    selectedNodeId,
    selectedNodeNameProp,
    activityStates,
    activityOrder,
    nameMap,
    onNodeSelect,
  })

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
