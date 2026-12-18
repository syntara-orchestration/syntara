import { Button } from '@patternfly/react-core'
import { RhUiImportIcon } from '@patternfly/react-icons'
import { Th, Thead, Tr, type ThProps } from '@patternfly/react-table'
import type { WorkflowAPI } from '@syntara/contracts'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynListPanelTable, SynListPanelToolbar, SynListPanelView } from '../../components/panels/list/SynListPanel'
import { SynEmptyStateNoData } from '../../components/states/SynEmptyStateNoData'
import type { TableFooterProps } from '../../components/table/SynScrollableTableContainer'
import type { FilterConfig, FilterFieldDefinition } from '../../types/filters'
import type { ProjectRead } from '../access/types'

import type { ProjectRowActionCallbacks } from './projectRowActions'
import { WorkflowUsedByCountsContext } from './useWorkflowUsedBy'
import type { WorkflowRowActionCallbacks } from './workflowRowActions'
import { FlatWorkflowsTableBody, GroupedWorkflowsTableBody } from './WorkflowsTableBody'
import { workflowStateColumnInfo } from './workflowStateColumnInfo'

type Workflow = WorkflowAPI.components['schemas']['WorkflowRead']

type GroupedWorkflows = Map<string, { project: ProjectRead | null; workflows: Workflow[] }>

const EMPTY_USED_BY_COUNTS: ReadonlyMap<string, number> = new Map()

export type WorkflowsListViewProps = Readonly<{
  isPending: boolean
  error: unknown
  onRetry: () => void
  sortedWorkflows: Workflow[]
  hasActiveFilters: boolean
  filterFieldDefinitions: FilterFieldDefinition[]
  filters: FilterConfig[]
  onFilterChange: (filters: FilterConfig[]) => void
  onClearAllFilters: () => void
  createWorkflowTo?: string
  onImportWorkflow?: () => void
  importWorkflowDisabled?: boolean
  importWorkflowTooltip?: string
  footer?: TableFooterProps
  getSortParams: (columnField: string) => ThProps['sort']
  isAllProjects: boolean
  groupedWorkflows: GroupedWorkflows | null
  collapsedProjects: Set<string>
  onToggleProject: (projectId: string) => void
  isWorkflowProjectBuiltin?: (workflow: Workflow) => boolean
  rowActionCallbacks?: WorkflowRowActionCallbacks
  showRowActions?: boolean
  projectActionCallbacks?: ProjectRowActionCallbacks
  tabKey?: string
  tabLabel?: string
  usedByCountsById?: Map<string, number>
}>

export function WorkflowsListView({
  isPending,
  error,
  onRetry,
  sortedWorkflows,
  hasActiveFilters,
  filterFieldDefinitions,
  filters,
  onFilterChange,
  onClearAllFilters,
  createWorkflowTo,
  onImportWorkflow,
  importWorkflowDisabled = false,
  importWorkflowTooltip = '',
  footer,
  getSortParams,
  isAllProjects,
  groupedWorkflows,
  collapsedProjects,
  onToggleProject,
  isWorkflowProjectBuiltin,
  rowActionCallbacks,
  showRowActions = true,
  projectActionCallbacks,
  tabKey,
  tabLabel,
  usedByCountsById,
}: WorkflowsListViewProps) {
  const isEmpty = sortedWorkflows.length === 0

  return (
    <WorkflowUsedByCountsContext.Provider value={usedByCountsById ?? (EMPTY_USED_BY_COUNTS as Map<string, number>)}>
      <SynListPanelView
        tabKey={tabKey}
        tabLabel={tabLabel}
        isPending={isPending}
        error={error}
        errorTitle="Error loading workflows"
        onRetry={onRetry}
        isEmpty={isEmpty}
        hasActiveFilters={hasActiveFilters}
        onClearAllFilters={onClearAllFilters}
        noDataState={
          <SynEmptyStateNoData
            title="No workflows yet"
            description="Create your first workflow to get started."
            buttonText="Create workflow"
            linkTo={createWorkflowTo}
            secondaryActions={
              onImportWorkflow ? (
                <DisabledWithTooltip isDisabled={importWorkflowDisabled} content={importWorkflowTooltip}>
                  <Button
                    variant="secondary"
                    icon={<RhUiImportIcon />}
                    isAriaDisabled={importWorkflowDisabled}
                    onClick={importWorkflowDisabled ? undefined : onImportWorkflow}
                  >
                    Import workflow
                  </Button>
                </DisabledWithTooltip>
              ) : undefined
            }
          />
        }
        toolbar={
          !isEmpty || hasActiveFilters ? (
            <SynListPanelToolbar
              filters={filters}
              filterDefinitions={filterFieldDefinitions}
              onFilterChange={onFilterChange}
              clearAllFilters={onClearAllFilters}
            />
          ) : undefined
        }
        body={
          <SynListPanelTable caption="Workflows table" footer={footer}>
            <Thead>
              <Tr>
                <Th width={showRowActions ? 25 : 35} sort={getSortParams('name')}>
                  Name
                </Th>
                <Th width={20} sort={getSortParams('created_at')}>
                  Created at
                </Th>
                <Th width={20} sort={getSortParams('updated_at')}>
                  Updated at
                </Th>
                <Th width={10}>Used by</Th>
                <Th width={15} sort={getSortParams('is_enabled')} info={workflowStateColumnInfo}>
                  State
                </Th>
                {showRowActions && <Th width={10} screenReaderText="Actions" />}
              </Tr>
            </Thead>
            {isAllProjects && groupedWorkflows ? (
              <GroupedWorkflowsTableBody
                groupedWorkflows={groupedWorkflows}
                collapsedProjects={collapsedProjects}
                onToggleProject={onToggleProject}
                isWorkflowProjectBuiltin={isWorkflowProjectBuiltin}
                rowActionCallbacks={rowActionCallbacks}
                showRowActions={showRowActions}
                projectActionCallbacks={projectActionCallbacks}
              />
            ) : (
              <FlatWorkflowsTableBody
                workflows={sortedWorkflows}
                isWorkflowProjectBuiltin={isWorkflowProjectBuiltin}
                rowActionCallbacks={rowActionCallbacks}
                showRowActions={showRowActions}
              />
            )}
          </SynListPanelTable>
        }
      />
    </WorkflowUsedByCountsContext.Provider>
  )
}
