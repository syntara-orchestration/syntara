import { StackItem } from '@patternfly/react-core'
import { Thead, Tr, Th } from '@patternfly/react-table'
import type { Execution } from '@syntara/contracts'
import { useSearch } from '@tanstack/react-router'
import { useMemo, useState, type ReactNode } from 'react'

import { executionsClient } from '../../client'
import { FilterBar } from '../../components/filters/FilterBar'
import { SynPage, SynPageBody } from '../../components/layout/SynPage'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynPanel } from '../../components/layout/SynPanel'
import { SYN_PANEL_COMPACT_LIST_PANEL_BODY_CLASS } from '../../components/layout/SynPanelCompactListBody'
import { SynPanelContentStack } from '../../components/layout/SynPanelContentStack'
import { SynEmptyStateAccessDenied } from '../../components/states/SynEmptyStateAccessDenied'
import { SynEmptyStateFilter } from '../../components/states/SynEmptyStateFilter'
import { SynEmptyStateNoData } from '../../components/states/SynEmptyStateNoData'
import { SynEmptyStateServiceUnavailable } from '../../components/states/SynEmptyStateServiceUnavailable'
import { SynErrorState } from '../../components/states/SynErrorState'
import { SynLoadingState } from '../../components/states/SynLoadingState'
import { SynPageTitle } from '../../components/SynPageTitle'
import { SynScrollableTableContainer } from '../../components/table/SynScrollableTableContainer'
import { useApiErrorAlert } from '../../hooks/useApiErrorAlert'
import { useCursorPagination, useCursorReset } from '../../hooks/useCursorPagination'
import { useProjectSelector } from '../../hooks/useProjectSelector'
import { useProjectsForGrouping } from '../../hooks/useProjectsForGrouping'
import type { FilterFieldDefinition } from '../../types/filters'
import { getErrorStatus, isForbiddenError, isRetryableError, isServiceUnavailableError } from '../../utils/apiErrors'
import { detachPromise } from '../../utils/detachPromise'
import { useDocLink } from '../../utils/docs/useDocLink'

import {
  getExecutionWorkflowFilterDefinition,
  getExecutionStatusFilterDefinition,
  getExecutionCreatedAtFilterDefinition,
  getExecutionVersionFilterFromExecutions,
  transformExecutionStatusFilter,
} from './executionFilters'
import { getExecutionsListLoadErrorMessage } from './executionsListLoadErrors'
import { FlatExecutionsTableBody, GroupedExecutionsTableBody } from './ExecutionsTableBody'
import { executionDefaultSort, executionTableColumns } from './executionTableColumns'

function buildFilterFieldDefinitions(executions: Execution[], projectId: string | null): FilterFieldDefinition[] {
  return [
    getExecutionWorkflowFilterDefinition(projectId),
    getExecutionStatusFilterDefinition(),
    getExecutionVersionFilterFromExecutions(executions),
    getExecutionCreatedAtFilterDefinition(),
  ].filter((def): def is FilterFieldDefinition => def !== null)
}

function renderExecutionsListQueryState(
  listError: unknown,
  listErrorMessage: string,
  isPending: boolean,
  onRetry: () => void
): ReactNode {
  if (listError) {
    if (isServiceUnavailableError(listError)) {
      return (
        <SynEmptyStateServiceUnavailable
          title="Service unavailable"
          description={listErrorMessage}
          showAdminHint={false}
        />
      )
    }
    if (isForbiddenError(listError)) {
      return <SynEmptyStateAccessDenied description={listErrorMessage} />
    }
    return (
      <SynErrorState
        title="Unable to load workflow runs"
        message={{
          status: getErrorStatus(listError),
          detail: listErrorMessage,
          retryable: isRetryableError(listError),
        }}
        onRetry={onRetry}
      />
    )
  }
  if (isPending) {
    return <SynLoadingState />
  }
  return null
}

export default function Executions() {
  const executionsDocLink = useDocLink('executions')
  const { selectedProject, isAllProjects, projects, ProjectSelector } = useProjectSelector()
  const projectsForGrouping = useProjectsForGrouping(projects, isAllProjects)
  const searchParams: { workflow_id?: string } = useSearch({ strict: false })
  const workflowIdFilter = searchParams.workflow_id

  // Initialize default filter from URL parameter (backwards compatibility)
  const defaultFilters = useMemo(
    () => (workflowIdFilter ? [{ key: 'workflow_id', value: workflowIdFilter }] : []),
    [workflowIdFilter]
  )

  const selectedProjectId = selectedProject?.id ?? null

  const builtinProjectIds = useMemo(
    () => new Set(projectsForGrouping.filter((p) => p.is_builtin).map((p) => p.id)),
    [projectsForGrouping]
  )

  // All projects leaves out built-in runs on the server, so they don't fill the
  // page and push older runs from other projects off it.
  const excludedProjectIds = isAllProjects
    ? [...builtinProjectIds]
        .filter((id): id is string => !!id)
        .sort((a, b) => a.localeCompare(b))
        .join(',')
    : ''
  const projectExtraParams = useMemo(() => {
    if (selectedProjectId) return { project_id: selectedProjectId }
    if (excludedProjectIds) return { 'project_id[not_in]': excludedProjectIds }
    return undefined
  }, [selectedProjectId, excludedProjectIds])

  const {
    cursor,
    resetPagination,
    filters,
    hasActiveFilters,
    queryParams,
    handleFilterChange,
    handleClearAllFilters,
    getFooterProps,
    getSortParams,
  } = useCursorPagination({
    defaultFilters,
    extraParams: projectExtraParams,
    defaultSort: executionDefaultSort,
    columns: executionTableColumns,
    transformFilters: transformExecutionStatusFilter,
  })

  const executionsQuery = executionsClient.useQuery('get', '/executions', {
    params: {
      query: queryParams,
    },
  })

  const executions = useMemo(() => (executionsQuery.data?.resources ?? []) as Execution[], [executionsQuery.data])

  useCursorReset({
    itemCount: executions.length,
    hasActiveFilters,
    cursor,
    isFetching: executionsQuery.isFetching,
    resetPagination,
  })

  const filterFieldDefinitions = useMemo(
    () => buildFilterFieldDefinitions(executions, selectedProjectId),
    [executions, selectedProjectId]
  )

  const visibleExecutions = useMemo(() => {
    if (!isAllProjects) return executions
    return executions.filter((e) => {
      const pid = e.project_id ?? 'unknown'
      return !builtinProjectIds.has(pid)
    })
  }, [executions, isAllProjects, builtinProjectIds])

  // Group executions by project when viewing all projects
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set())

  const groupedExecutions = useMemo(() => {
    if (!isAllProjects) return null
    const groups = new Map<string, { project: (typeof projectsForGrouping)[number] | null; executions: Execution[] }>()
    for (const execution of visibleExecutions) {
      const projectId = execution.project_id ?? 'unknown'
      if (builtinProjectIds.has(projectId)) continue
      if (!groups.has(projectId)) {
        groups.set(projectId, {
          project: projectsForGrouping.find((p) => p.id === projectId) ?? null,
          executions: [],
        })
      }
      const group = groups.get(projectId)
      if (group) group.executions.push(execution)
    }
    return groups
  }, [visibleExecutions, projectsForGrouping, isAllProjects, builtinProjectIds])

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) {
        next.delete(projectId)
      } else {
        next.add(projectId)
      }
      return next
    })
  }

  const listError = executionsQuery.error
  const listErrorMessage = getExecutionsListLoadErrorMessage(listError)
  useApiErrorAlert(listError, {
    title: 'Unable to load workflow runs',
    message: listErrorMessage,
    suppress503: true,
  })

  const queryState = renderExecutionsListQueryState(listError, listErrorMessage, executionsQuery.isPending, () =>
    detachPromise(executionsQuery.refetch())
  )

  if (queryState) {
    return (
      <SynPage>
        <SynPageTitle segments={['Workflow Runs']} />
        <SynPageHeader title="Workflow Runs" docLink={executionsDocLink} projectSelector={ProjectSelector} />
        <SynPageBody>
          <SynPanel isFullHeight panelMainBodyProps={{ className: SYN_PANEL_COMPACT_LIST_PANEL_BODY_CLASS }}>
            {queryState}
          </SynPanel>
        </SynPageBody>
      </SynPage>
    )
  }

  return (
    <SynPage>
      <SynPageTitle segments={['Workflow Runs']} />
      <SynPageHeader title="Workflow Runs" docLink={executionsDocLink} projectSelector={ProjectSelector} />
      <SynPageBody>
        <SynPanel isFullHeight panelMainBodyProps={{ className: SYN_PANEL_COMPACT_LIST_PANEL_BODY_CLASS }}>
          {visibleExecutions.length === 0 && !hasActiveFilters ? (
            <SynPageBody isCentered>
              <SynEmptyStateNoData title="No executions yet" description="No workflow runs have been recorded yet." />
            </SynPageBody>
          ) : (
            <SynPanelContentStack variant="inset">
              <StackItem>
                <FilterBar
                  fieldDefinitions={filterFieldDefinitions}
                  filters={filters}
                  onFilterChange={handleFilterChange}
                  showClearAll={true}
                />
              </StackItem>

              {visibleExecutions.length === 0 ? (
                <SynPageBody isCentered>
                  <SynEmptyStateFilter clearAllFilters={handleClearAllFilters} />
                </SynPageBody>
              ) : (
                <SynScrollableTableContainer caption="Executions table" footer={getFooterProps(executionsQuery.data)}>
                  <Thead>
                    <Tr>
                      <Th width={20} modifier="nowrap">
                        Run ID
                      </Th>
                      <Th width={20} modifier="nowrap" sort={getSortParams('workflow_id')}>
                        Workflow name
                      </Th>
                      <Th width={15} sort={getSortParams('status')}>
                        Status
                      </Th>
                      <Th width={15} modifier="nowrap">
                        Version
                      </Th>
                      <Th width={15} sort={getSortParams('created_at')}>
                        Created at
                      </Th>
                      <Th width={15} sort={getSortParams('completed_at')}>
                        Completed at
                      </Th>
                      <Th width={10} screenReaderText="Actions" />
                    </Tr>
                  </Thead>
                  {isAllProjects && groupedExecutions ? (
                    <GroupedExecutionsTableBody
                      groupedExecutions={groupedExecutions}
                      collapsedProjects={collapsedProjects}
                      onToggleProject={toggleProjectCollapsed}
                    />
                  ) : (
                    <FlatExecutionsTableBody executions={visibleExecutions} />
                  )}
                </SynScrollableTableContainer>
              )}
            </SynPanelContentStack>
          )}
        </SynPanel>
      </SynPageBody>
    </SynPage>
  )
}
