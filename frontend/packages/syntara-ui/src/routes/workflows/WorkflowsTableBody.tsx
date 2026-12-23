import { Flex, FlexItem, Truncate } from '@patternfly/react-core'
import { RhUiCaretDownIcon, RhUiCaretRightIcon } from '@patternfly/react-icons'
import { Tbody, Td, Tr } from '@patternfly/react-table'
import type { WorkflowAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'

import { workflowClient } from '../../client'
import groupedTableStyles from '../../components/groupedTable.module.css'
import type { KebabAction } from '../../components/SynKebabMenu'
import { SynKebabMenu } from '../../components/SynKebabMenu'
import { LinkCell } from '../../components/table/LinkCell'
import { UserTimestamp } from '../../components/table/UserTimestamp'
import { WorkflowPublishStatusBadge } from '../../components/WorkflowPublishStatusBadge'
import { invalidateWorkflowQueries } from '../../hooks/invalidateWorkflowQueries'
import type { ProjectRead } from '../access/types'
import { useProjectPermissions } from '../access-management/useProjectPermissions'

import { buildProjectRowActions, type ProjectRowActionCallbacks } from './projectRowActions'
import { getStepTypesFromDefinition, useStepTypePermissions } from './useStepTypePermissions'
import { useWorkflowPermissions } from './useWorkflowPermissions'
import { buildWorkflowRowActions, type WorkflowRowActionCallbacks } from './workflowRowActions'

type Workflow = WorkflowAPI.components['schemas']['WorkflowRead']

export type RowAction = KebabAction

type WorkflowRowProps = {
  workflow: Workflow
  isBuiltinProject?: boolean
  rowActionCallbacks?: WorkflowRowActionCallbacks
  showRowActions?: boolean
}

function WorkflowRow({
  workflow,
  isBuiltinProject = false,
  rowActionCallbacks,
  showRowActions = true,
}: Readonly<WorkflowRowProps>) {
  const [rowChecksEnabled, setRowChecksEnabled] = useState(false)
  const queryClient = useQueryClient()
  const retryWorkflowContext = useCallback(() => invalidateWorkflowQueries(queryClient), [queryClient])
  const permissions = useWorkflowPermissions({
    resourceProject: workflow.project_id,
    enabled: showRowActions && rowChecksEnabled,
  })
  const stepTypePermissions = useStepTypePermissions(workflow.step_types, workflow.project_id, {
    enabled: showRowActions && rowChecksEnabled,
    retryContext: retryWorkflowContext,
  })
  // Duplicate copies the latest draft, so when the summary reports a denied step type the
  // draft's own definition decides whether the copy would introduce it: the type may exist
  // only in the published version, which the copy omits.
  const duplicateCheckEnabled = showRowActions && rowChecksEnabled && stepTypePermissions.blockedStepTypes.length > 0
  const workflowDetailQuery = workflowClient.useQuery(
    'get',
    '/workflows/{workflow_id}',
    { params: { path: { workflow_id: workflow.id } } },
    { enabled: duplicateCheckEnabled, retry: false }
  )
  const duplicateStepTypes = useMemo(
    () => getStepTypesFromDefinition(workflowDetailQuery.data?.version?.workflow_definition),
    [workflowDetailQuery.data]
  )
  const duplicateStepTypePermissions = useStepTypePermissions(duplicateStepTypes, workflow.project_id, {
    enabled: duplicateCheckEnabled,
    retryContext: retryWorkflowContext,
    contextLoading: duplicateCheckEnabled && workflowDetailQuery.isPending,
  })
  const actions =
    showRowActions && rowActionCallbacks
      ? buildWorkflowRowActions({
          workflow,
          permissions,
          isBuiltinProject,
          callbacks: rowActionCallbacks,
          stepTypePermissions,
          duplicateStepTypePermissions,
        })
      : []

  return (
    <Tr key={workflow.id}>
      <Td dataLabel="Name">
        <LinkCell href={`/workflow-builder/${workflow.id}`}>
          <Truncate content={workflow.name ?? ''} />
        </LinkCell>
      </Td>
      <Td dataLabel="Created at">
        <UserTimestamp user={workflow.created_by} timestamp={workflow.created_at} inline />
      </Td>
      <Td dataLabel="Updated at">
        <UserTimestamp user={workflow.updated_by} timestamp={workflow.updated_at} inline />
      </Td>
      <Td dataLabel="Status">
        <WorkflowPublishStatusBadge
          publishedVersionId={workflow.published_version_id}
          hasUnpublishedChanges={
            workflow.published_version_number != null && workflow.published_version_number !== workflow.current_version
          }
        />
      </Td>
      {showRowActions && (
        <Td isActionCell>
          {actions.length > 0 && (
            <SynKebabMenu
              actions={actions}
              aria-label={`Actions for ${workflow.name}`}
              onOpenChange={setRowChecksEnabled}
            />
          )}
        </Td>
      )}
    </Tr>
  )
}

type ProjectGroup = {
  project: ProjectRead | null
  workflows: Workflow[]
}

type ProjectGroupSectionProps = {
  projectId: string
  project: ProjectRead | null
  workflows: Workflow[]
  isCollapsed: boolean
  onToggleProject: (projectId: string) => void
  isWorkflowProjectBuiltin?: (workflow: Workflow) => boolean
  rowActionCallbacks?: WorkflowRowActionCallbacks
  showRowActions?: boolean
  projectActionCallbacks?: ProjectRowActionCallbacks
}

function ProjectGroupSection({
  projectId,
  project,
  workflows,
  isCollapsed,
  onToggleProject,
  isWorkflowProjectBuiltin,
  rowActionCallbacks,
  showRowActions = true,
  projectActionCallbacks,
}: Readonly<ProjectGroupSectionProps>) {
  const permissions = useProjectPermissions({
    // UUID — matches builder / workflows list can_i cache keys (API resolves to name).
    resourceProject: project?.id,
  })
  const projectActions = projectActionCallbacks
    ? buildProjectRowActions(project, permissions, projectActionCallbacks)
    : []
  const hasProjectActions = projectActions.length > 0
  const totalColumns = 4 + (showRowActions ? 1 : 0)
  const headerColSpan = hasProjectActions ? totalColumns - 1 : totalColumns

  return (
    <Tbody>
      <Tr className={groupedTableStyles.groupHeader}>
        <Td colSpan={headerColSpan} onClick={() => onToggleProject(projectId)}>
          <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
            <FlexItem>{isCollapsed ? <RhUiCaretRightIcon /> : <RhUiCaretDownIcon />}</FlexItem>
            <FlexItem>
              <strong>{project?.name ?? (projectId === 'unknown' ? 'No project' : projectId)}</strong>
            </FlexItem>
          </Flex>
        </Td>
        {hasProjectActions && (
          <Td isActionCell onClick={(e) => e.stopPropagation()}>
            <SynKebabMenu actions={projectActions} aria-label={`Actions for ${project?.name ?? 'project'}`} />
          </Td>
        )}
      </Tr>
      {!isCollapsed &&
        workflows.map((workflow) => (
          <WorkflowRow
            key={workflow.id}
            workflow={workflow}
            isBuiltinProject={isWorkflowProjectBuiltin?.(workflow) ?? false}
            rowActionCallbacks={rowActionCallbacks}
            showRowActions={showRowActions}
          />
        ))}
    </Tbody>
  )
}

type GroupedWorkflowsTableBodyProps = {
  groupedWorkflows: Map<string, ProjectGroup>
  collapsedProjects: Set<string>
  onToggleProject: (projectId: string) => void
  isWorkflowProjectBuiltin?: (workflow: Workflow) => boolean
  rowActionCallbacks?: WorkflowRowActionCallbacks
  showRowActions?: boolean
  projectActionCallbacks?: ProjectRowActionCallbacks
}

export function GroupedWorkflowsTableBody({
  groupedWorkflows,
  collapsedProjects,
  onToggleProject,
  isWorkflowProjectBuiltin,
  rowActionCallbacks,
  showRowActions = true,
  projectActionCallbacks,
}: Readonly<GroupedWorkflowsTableBodyProps>) {
  return (
    <>
      {[...groupedWorkflows.entries()].map(([projectId, { project, workflows }]) => (
        <ProjectGroupSection
          key={projectId}
          projectId={projectId}
          project={project}
          workflows={workflows}
          isCollapsed={collapsedProjects.has(projectId)}
          onToggleProject={onToggleProject}
          isWorkflowProjectBuiltin={isWorkflowProjectBuiltin}
          rowActionCallbacks={rowActionCallbacks}
          showRowActions={showRowActions}
          projectActionCallbacks={projectActionCallbacks}
        />
      ))}
    </>
  )
}

type FlatWorkflowsTableBodyProps = {
  workflows: Workflow[]
  isWorkflowProjectBuiltin?: (workflow: Workflow) => boolean
  rowActionCallbacks?: WorkflowRowActionCallbacks
  showRowActions?: boolean
}

export function FlatWorkflowsTableBody({
  workflows,
  isWorkflowProjectBuiltin,
  rowActionCallbacks,
  showRowActions = true,
}: Readonly<FlatWorkflowsTableBodyProps>) {
  return (
    <Tbody>
      {workflows.map((workflow) => (
        <WorkflowRow
          key={workflow.id}
          workflow={workflow}
          isBuiltinProject={isWorkflowProjectBuiltin?.(workflow) ?? false}
          rowActionCallbacks={rowActionCallbacks}
          showRowActions={showRowActions}
        />
      ))}
    </Tbody>
  )
}
