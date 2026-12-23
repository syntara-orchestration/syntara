import { Button } from '@patternfly/react-core'
import { RhUiAddIcon, RhUiImportIcon } from '@patternfly/react-icons'
import type { WorkflowAPI } from '@syntara/contracts'
import { useNavigate } from '@tanstack/react-router'
import { useCallback, useMemo, useState } from 'react'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynPage, SynPageBody } from '../../components/layout/SynPage'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynListPanel } from '../../components/panels/list/SynListPanel'
import { SynKebabMenu } from '../../components/SynKebabMenu'
import { SynLink } from '../../components/SynLink'
import { SynPageTitle } from '../../components/SynPageTitle'
import { builtinProjectTooltip } from '../../hooks/permissionUtils'
import { useCursorPagination, useCursorReset } from '../../hooks/useCursorPagination'
import { useDialogState } from '../../hooks/useDialogState'
import { useProjectSelector } from '../../hooks/useProjectSelector'
import { useProjectsForGrouping } from '../../hooks/useProjectsForGrouping'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { getErrorMessage } from '../../utils/apiErrors'
import { detachPromise } from '../../utils/detachPromise'
import { useDocLink } from '../../utils/docs/useDocLink'
import { downloadWorkflowExportById } from '../../utils/downloadWorkflowExport'

import { createWorkflowPath } from './createWorkflowPath'
import { buildProjectRowActions } from './projectRowActions'
import { useDuplicateWorkflow } from './useDuplicateWorkflow'
import { useProjectActions } from './useProjectActions'
import { useWorkflowActions } from './useWorkflowActions'
import { useWorkflowGrouping } from './useWorkflowGrouping'
import { useWorkflowPermissions } from './useWorkflowPermissions'
import { useWorkflowProjectControls } from './useWorkflowProjectControls'
import { useWorkflowsPageToolbar } from './useWorkflowsPageToolbar'
import { useWorkflowsQuery } from './useWorkflowsQuery'
import { WorkflowDialogs } from './WorkflowDialogs'
import { transformIsEnabledFilter, workflowFilterDefinitions } from './workflowFilterDefinitions'
import type { WorkflowRowActionCallbacks } from './workflowRowActions'
import { WorkflowsListView } from './WorkflowsListView'
import { workflowDefaultSort, workflowTableColumns } from './workflowTableColumns'

type Workflow = WorkflowAPI.components['schemas']['WorkflowRead']

type WorkflowsPageToolbarProps = {
  headerProjectActions: ReturnType<typeof buildProjectRowActions>
  canCreate: boolean
  createTooltip: string
  showWorkflowActions: boolean
  showImportWorkflow: boolean
  onImportClick: () => void
  createWorkflowTo: string
}

type WorkflowsRowActionDeps = {
  navigate: ReturnType<typeof useNavigate>
  runDialog: ReturnType<typeof useDialogState<Workflow>>
  publishDialog: ReturnType<typeof useDialogState<Workflow>>
  unpublishDialog: ReturnType<typeof useDialogState<Workflow>>
  deleteDialog: ReturnType<typeof useDialogState<Workflow>>
  duplicateWorkflow: (wf: Workflow) => Promise<void>
  showError: ReturnType<typeof useAlerts>['showError']
  isDuplicating: boolean
}

function buildWorkflowsRowActionCallbacks({
  navigate,
  runDialog,
  publishDialog,
  unpublishDialog,
  deleteDialog,
  duplicateWorkflow,
  showError,
  isDuplicating,
}: WorkflowsRowActionDeps): WorkflowRowActionCallbacks {
  return {
    navigate,
    onRun: (wf) => runDialog.open(wf),
    onDuplicate: (wf) => detachPromise(duplicateWorkflow(wf)),
    onExport: (wf) => {
      if (wf.id) {
        detachPromise(
          downloadWorkflowExportById(wf.id).catch((err: unknown) => {
            showError({ title: 'Export failed', description: getErrorMessage(err) })
          })
        )
      }
    },
    onPublish: (wf) => publishDialog.open(wf),
    onUnpublish: (wf) => unpublishDialog.open(wf),
    onDelete: (wf) => deleteDialog.open(wf),
    isDuplicating,
  }
}

function resolveWorkflowCreateAccess(
  permissions: { canCreate: boolean; tooltips: { create: string } },
  selectedProject: { is_builtin?: boolean } | null | undefined
) {
  if (selectedProject?.is_builtin) {
    return {
      canManageWorkflows: false,
      createActionTooltip: builtinProjectTooltip('create a workflow'),
    }
  }
  return {
    canManageWorkflows: permissions.canCreate,
    createActionTooltip: permissions.tooltips.create,
  }
}

function WorkflowsPageToolbar({
  headerProjectActions,
  canCreate,
  createTooltip,
  showWorkflowActions,
  showImportWorkflow,
  onImportClick,
  createWorkflowTo,
}: WorkflowsPageToolbarProps) {
  return (
    <>
      {showImportWorkflow && (
        <DisabledWithTooltip isDisabled={!canCreate} content={createTooltip}>
          <Button
            variant="secondary"
            icon={<RhUiImportIcon />}
            isAriaDisabled={!canCreate}
            onClick={canCreate ? onImportClick : undefined}
          >
            Import workflow
          </Button>
        </DisabledWithTooltip>
      )}
      {showWorkflowActions && (
        <DisabledWithTooltip isDisabled={!canCreate} content={createTooltip}>
          {canCreate ? (
            <SynLink to={createWorkflowTo} variant="primary" icon={<RhUiAddIcon />}>
              Create workflow
            </SynLink>
          ) : (
            <Button variant="primary" icon={<RhUiAddIcon />} isAriaDisabled>
              Create workflow
            </Button>
          )}
        </DisabledWithTooltip>
      )}
      {headerProjectActions.length > 0 && <SynKebabMenu actions={headerProjectActions} aria-label="Project actions" />}
    </>
  )
}

export default function Workflows() {
  const workflowsDocLink = useDocLink('workflows')
  const { showAlert, showSuccess, showError } = useAlerts()
  const navigate = useNavigate()
  const setLocation = useCallback((to: string) => detachPromise(navigate({ to })), [navigate])
  const {
    selectedProject,
    selectedProjectId,
    stableProjectId,
    isAllProjects,
    projects,
    ProjectSelector,
    refetchProjects,
  } = useProjectSelector()
  const createWorkflowTo = createWorkflowPath(
    selectedProject?.is_builtin ? undefined : (selectedProject?.id ?? stableProjectId)
  )
  const projectsForGrouping = useProjectsForGrouping(projects, isAllProjects)
  const projectsById = useMemo(() => new Map(projectsForGrouping.map((p) => [p.id, p])), [projectsForGrouping])
  // UUID — same as builder `resourceProject` so useCanI cache keys stay aligned.
  // createOnly: toolbar Create/Import only; row kebabs check per workflow.project_id.
  const permissions = useWorkflowPermissions({
    resourceProject: selectedProjectId ?? undefined,
    createOnly: true,
  })
  const { projectPermissions, projectEditDialog, projectDeleteDialog, projectActionCallbacks } =
    useWorkflowProjectControls(projects, selectedProjectId)
  // All-projects view hides built-in workflows in the UI. Filter them out in the
  // API query so cursor pagination limit/total match what's rendered (otherwise
  // sorting can fill a page with built-ins that get stripped client-side).
  const projectExtraParams = useMemo(() => {
    if (isAllProjects) return { is_builtin: false }
    if (selectedProjectId) return { project_id: selectedProjectId }
    return undefined
  }, [isAllProjects, selectedProjectId])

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
    transformFilters: transformIsEnabledFilter,
    extraParams: projectExtraParams,
    defaultSort: workflowDefaultSort,
    columns: workflowTableColumns,
  })

  const runDialog = useDialogState<Workflow>()
  const deleteDialog = useDialogState<Workflow>()
  const publishDialog = useDialogState<Workflow>()
  const unpublishDialog = useDialogState<Workflow>()
  const [importDialogOpen, setImportDialogOpen] = useState(false)

  const { workflowsQuery, workflows } = useWorkflowsQuery({
    queryParams,
    isAllProjects,
    stableProjectId,
    projectSelectorReady: isAllProjects || !!stableProjectId,
  })

  const {
    handleRunWorkflow,
    handleDeleteWorkflow,
    handlePublishWorkflow,
    handleUnpublishWorkflow,
    isDeleting,
    isPublishing,
  } = useWorkflowActions({
    showSuccess,
    showError,
    onNavigate: setLocation,
    onRefetch: () => detachPromise(workflowsQuery.refetch()),
    onDeleteSettled: () => deleteDialog.close(),
    onPublishSettled: () => publishDialog.close(),
    onUnpublishSettled: () => unpublishDialog.close(),
  })

  const { sortedWorkflows, groupedWorkflows, collapsedProjects, toggleProjectCollapsed } = useWorkflowGrouping(
    workflows,
    projectsForGrouping,
    isAllProjects
  )

  useCursorReset({
    itemCount: sortedWorkflows.length,
    hasActiveFilters,
    cursor,
    isFetching: workflowsQuery.isFetching,
    resetPagination,
  })

  const { handleDeleteProject: handleDeleteProjectBase, isDeletingProject } = useProjectActions({
    showSuccess,
    showError,
    onRefetch: () => {
      detachPromise(workflowsQuery.refetch())
      detachPromise(refetchProjects())
    },
    onDeleteSettled: () => projectDeleteDialog.close(),
  })

  const { duplicateWorkflow, isDuplicating } = useDuplicateWorkflow({
    showAlert,
    showError,
    setLocation,
    onSuccess: () => detachPromise(workflowsQuery.refetch()),
  })

  const { canManageWorkflows, createActionTooltip } = resolveWorkflowCreateAccess(permissions, selectedProject)

  const { headerProjectActions, showWorkflowActions, showImportWorkflow, showToolbar } = useWorkflowsPageToolbar({
    isAllProjects,
    selectedProjectId,
    projects,
    sortedWorkflowsLength: sortedWorkflows.length,
    hasActiveFilters,
    projectEditDialog,
    projectDeleteDialog,
    projectPermissions,
  })

  const hasQueryError = !!workflowsQuery.error
  const isInitialWorkflowsLoad = workflowsQuery.isLoading
  return (
    <>
      <SynPage>
        <SynPageTitle segments={['Workflows']} />
        <SynPageHeader
          title="Workflows"
          docLink={workflowsDocLink}
          projectSelector={hasQueryError ? undefined : ProjectSelector}
          toolbar={
            !hasQueryError && showToolbar ? (
              <WorkflowsPageToolbar
                headerProjectActions={headerProjectActions}
                canCreate={canManageWorkflows}
                createTooltip={createActionTooltip}
                showWorkflowActions={showWorkflowActions}
                showImportWorkflow={showImportWorkflow}
                onImportClick={() => setImportDialogOpen(true)}
                createWorkflowTo={createWorkflowTo}
              />
            ) : undefined
          }
        />

        <SynPageBody>
          <SynListPanel>
            <WorkflowsListView
              isPending={isInitialWorkflowsLoad}
              error={workflowsQuery.error}
              onRetry={() => detachPromise(workflowsQuery.refetch())}
              sortedWorkflows={sortedWorkflows}
              hasActiveFilters={hasActiveFilters}
              filters={filters}
              filterFieldDefinitions={workflowFilterDefinitions}
              onFilterChange={handleFilterChange}
              onClearAllFilters={handleClearAllFilters}
              createWorkflowTo={canManageWorkflows ? createWorkflowTo : undefined}
              onImportWorkflow={() => setImportDialogOpen(true)}
              importWorkflowDisabled={!canManageWorkflows}
              importWorkflowTooltip={createActionTooltip}
              footer={getFooterProps(workflowsQuery.data)}
              getSortParams={getSortParams}
              isAllProjects={isAllProjects}
              groupedWorkflows={groupedWorkflows}
              collapsedProjects={collapsedProjects}
              onToggleProject={toggleProjectCollapsed}
              isWorkflowProjectBuiltin={(workflow) =>
                !!selectedProject?.is_builtin || !!projectsById.get(workflow.project_id)?.is_builtin
              }
              rowActionCallbacks={buildWorkflowsRowActionCallbacks({
                navigate,
                runDialog,
                publishDialog,
                unpublishDialog,
                deleteDialog,
                duplicateWorkflow,
                showError,
                isDuplicating,
              })}
              projectActionCallbacks={projectActionCallbacks}
            />
          </SynListPanel>
        </SynPageBody>
      </SynPage>

      <WorkflowDialogs
        runDialog={runDialog}
        deleteDialog={deleteDialog}
        publishDialog={publishDialog}
        unpublishDialog={unpublishDialog}
        importDialogOpen={importDialogOpen}
        setImportDialogOpen={setImportDialogOpen}
        projectEditDialog={projectEditDialog}
        projectDeleteDialog={projectDeleteDialog}
        onRunWorkflow={handleRunWorkflow}
        onDeleteWorkflow={handleDeleteWorkflow}
        onPublishWorkflow={handlePublishWorkflow}
        onUnpublishWorkflow={handleUnpublishWorkflow}
        onDeleteProject={handleDeleteProjectBase}
        onRefetchWorkflows={() => detachPromise(workflowsQuery.refetch())}
        onRefetchProjects={() => detachPromise(refetchProjects())}
        isDeleting={isDeleting}
        isPublishing={isPublishing}
        isDeletingProject={isDeletingProject}
      />
    </>
  )
}
