import { Alert, Divider, Flex, FlexItem, Stack, StackItem } from '@patternfly/react-core'
import type { ExecutionsAPI } from '@syntara/contracts'
import { useMemo } from 'react'

import { FilterBar } from '../../components/filters/FilterBar'
import { SynPanel } from '../../components/layout/SynPanel'
import { SynEmptyStateFilter } from '../../components/states/SynEmptyStateFilter'
import type { FilterConfig } from '../../types/filters'
import type { RetryInputOverridesState } from '../executions/retryInputOverrides'
import type { RunDetailsPanelExpandControl } from '../executions/RunDetailsPanelExpandButton'
import { StepExecutionDetailsPanel } from '../executions/StepExecutionDetailsPanel'
import type { ActivityState } from '../workflows/execution/types'
import { parseCompositeKey } from '../workflows/execution/utils/activityState'

import { ACTIVITY_FILTER_DEFINITIONS } from './activityFilterDefinitions'
import { CompactActivityList } from './CompactActivityList'
import { ExecutionActivityTable } from './ExecutionActivityTable'
import type { ActivityOrderItem } from './ExecutionActivityTable'
import styles from './ExecutionDetailsPanel.module.css'
import { NoSelectionState, RunDetailsPanelHeader, type ViewMode } from './ExecutionDetailsPanelHeader'

type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']

type ExecutionSummary = {
  started_at?: string | null
  created_at?: string | null
  completed_at?: string | null
  status?: ExecutionStatus | null
  error_details?: string | null
}

const panelShellStyle = {
  height: '100%',
  maxHeight: '100%',
  width: '100%',
  flexShrink: 0,
  overflow: 'hidden',
} as const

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

function resolveErrorDetails(errorDetails: string | null | undefined, nameMap: Map<string, string>): string | null {
  if (!errorDetails || nameMap.size === 0) return errorDetails ?? null
  let resolved = errorDetails
  for (const [id, name] of nameMap) {
    resolved = resolved.replaceAll(`${id}: `, `${name}: `)
  }
  return resolved
}

type ThreePanelLayoutProps = {
  execution: ExecutionSummary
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
  formFieldOrder?: readonly string[]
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

export function ThreePanelLayout({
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
  formFieldOrder,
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
    <SynPanel hasNoPadding isFullHeight style={panelShellStyle}>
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
                  formFieldOrder={formFieldOrder}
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

type SinglePanelLayoutProps = {
  execution: ExecutionSummary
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

export function SinglePanelLayout({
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
    <SynPanel hasNoPadding isFullHeight style={panelShellStyle}>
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
