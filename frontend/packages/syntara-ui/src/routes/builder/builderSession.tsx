import { Content, ContentVariants } from '@patternfly/react-core'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useNodesInitialized, useReactFlow } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type Dispatch } from 'react'

import { useUnsavedChanges } from '../../app/useUnsavedChanges'
import { invalidateWorkflowQueries } from '../../hooks/invalidateWorkflowQueries'
import { useSearchParams } from '../../hooks/routing/useSearchParams'
import { useCursorPagination } from '../../hooks/useCursorPagination'
import { useProjectSelector } from '../../hooks/useProjectSelector'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { detachPromise } from '../../utils/detachPromise'
import { accessClient } from '../access/accessClient'
import { transformExecutionStatusFilter } from '../executions/executionFilters'
import {
  getStepTypesFromDefinition,
  getStepTypePermissionMessage,
  useStepTypePermissions,
} from '../workflows/useStepTypePermissions'

import styles from './BuilderContent.module.css'
import { builderReducer, getInitialBuilderState, type BuilderAction } from './builderReducer'
import { useBuilderContentQueries } from './hooks/useBuilderContentQueries'
import { useBuilderDerivedUiFlags } from './hooks/useBuilderDerivedUiFlags'
import { useBuilderWorkflowLifecycle } from './hooks/useBuilderWorkflowLifecycle'
import { useExecutionCopyToEditor } from './hooks/useExecutionCopyToEditor'
import { useUndoRedoKeyboard } from './hooks/useUndoRedoKeyboard'
import type { BuilderContentProps } from './types/builderContent'
import { useBuilderPermissions } from './useBuilderPermissions'

function useEditorPermissions({
  workflow,
  workflowId,
  isNew,
  isBuiltin,
  builderProjectId,
  queryClient,
}: Pick<BuilderContentProps, 'workflow' | 'workflowId' | 'isNew'> & {
  isBuiltin: boolean
  builderProjectId?: string
  queryClient: ReturnType<typeof useQueryClient>
}) {
  const workflowPermissionChecks = useBuilderPermissions(isNew, isBuiltin, builderProjectId)
  const retryWorkflowPermissionContext = useCallback(() => invalidateWorkflowQueries(queryClient), [queryClient])
  // The editable surface is the latest draft, so authoring checks read the draft's own step
  // types: a denied type that exists only in the published version cannot be written into
  // the draft and must not lock it. Unpublish and delete stay on the workflow's
  // `step_types` summary because the API enforces them against the published version too.
  const stepTypeChecksEnabled = !isNew && Boolean(workflowId) && !isBuiltin
  const draftStepTypes = useMemo(() => getStepTypesFromDefinition(workflow?.version?.workflow_definition), [workflow])
  const stepTypePermissions = useStepTypePermissions(draftStepTypes, builderProjectId, {
    enabled: stepTypeChecksEnabled,
    retryContext: retryWorkflowPermissionContext,
  })
  const summaryStepTypePermissions = useStepTypePermissions(workflow?.step_types, builderProjectId, {
    enabled: stepTypeChecksEnabled,
    retryContext: retryWorkflowPermissionContext,
  })
  const draftStepTypeTooltip = getStepTypePermissionMessage(stepTypePermissions)
  const summaryStepTypeTooltip = getStepTypePermissionMessage(summaryStepTypePermissions)
  const builderTooltips = useMemo(() => {
    const tooltips = {
      ...workflowPermissionChecks.tooltips,
      ...(stepTypePermissions.canAuthor
        ? {}
        : {
            edit: draftStepTypeTooltip,
            save: draftStepTypeTooltip,
            publish: draftStepTypeTooltip,
            create: draftStepTypeTooltip,
          }),
      ...(summaryStepTypePermissions.canAuthor
        ? {}
        : { unpublish: summaryStepTypeTooltip, delete: summaryStepTypeTooltip }),
    }
    return tooltips
  }, [
    workflowPermissionChecks.tooltips,
    stepTypePermissions.canAuthor,
    summaryStepTypePermissions.canAuthor,
    draftStepTypeTooltip,
    summaryStepTypeTooltip,
  ])
  const builderPermissions = useMemo(
    () => ({
      ...workflowPermissionChecks,
      canEdit: workflowPermissionChecks.canEdit && stepTypePermissions.canAuthor,
      canCreate: workflowPermissionChecks.canCreate && stepTypePermissions.canAuthor,
      canDelete: workflowPermissionChecks.canDelete && summaryStepTypePermissions.canAuthor,
      canUnpublish: workflowPermissionChecks.canEdit && summaryStepTypePermissions.canAuthor,
      isLoading:
        workflowPermissionChecks.isLoading || stepTypePermissions.isChecking || summaryStepTypePermissions.isChecking,
      stepTypePermissionError: stepTypePermissions.isError,
      stepTypePermissionLoading: stepTypePermissions.isChecking,
      blockedStepTypes: stepTypePermissions.blockedStepTypes.map((stepType) => stepType.label),
      isProjectScoped: stepTypePermissions.isProjectScoped,
      retryStepTypePermissions: () =>
        Promise.all([stepTypePermissions.retry(), summaryStepTypePermissions.retry()]).then(() => undefined),
      tooltips: builderTooltips,
    }),
    [workflowPermissionChecks, stepTypePermissions, summaryStepTypePermissions, builderTooltips]
  )

  return { builderPermissions, workflowPermissionChecks, retryWorkflowPermissionContext, stepTypePermissions }
}

function useExecutionVersionFilter(
  resources:
    NonNullable<ReturnType<typeof useBuilderContentQueries>['executionsQuery']['data']>['resources'] | undefined,
  handleExecutionFilterChange: ReturnType<typeof useCursorPagination>['handleFilterChange'],
  dispatch: Dispatch<BuilderAction>
) {
  const executionsByVersion = useMemo(() => {
    const map = new Map<number, string>()
    for (const e of resources ?? []) {
      const versionNum = e.workflow_version
      const versionId = e.workflow_version_id
      if (versionNum != null && versionId && !map.has(versionNum)) {
        map.set(versionNum, versionId)
      }
    }
    return map
  }, [resources])

  const handleOpenRunHistory = useCallback(
    (versionNumber: number) => {
      const versionId = executionsByVersion.get(versionNumber)
      if (versionId) {
        handleExecutionFilterChange([{ key: 'workflow_version_id', value: versionId, operator: 'eq' }])
      }
      dispatch({ type: 'SET_HISTORY_CARD_OPEN', payload: true })
    },
    [dispatch, executionsByVersion, handleExecutionFilterChange]
  )

  return { executionsByVersion, handleOpenRunHistory }
}

function useSavedProjectName(
  projectId: string | undefined,
  selectedProject: ReturnType<typeof useProjectSelector>['selectedProject']
) {
  const selectedName = selectedProject?.id === projectId ? selectedProject?.name?.trim() : undefined
  const { data, isPending } = accessClient.useQuery(
    'get',
    '/projects/{project_id}',
    { params: { path: { project_id: projectId ?? '' } } },
    { enabled: !!projectId && !selectedName, retry: false }
  )
  const fallback = projectId && isPending ? undefined : 'Project name unavailable'
  return selectedName || data?.name?.trim() || fallback
}

function useBuilderProject({
  workflow,
  isNew,
  initialProjectId,
}: Pick<BuilderContentProps, 'workflow' | 'isNew' | 'initialProjectId'>) {
  const [saveAttemptedWithoutProject, setSaveAttemptedWithoutProject] = useState(false)
  // A new workflow arrives with the project chosen in BuilderNew's picker (R18), and an
  // existing one keeps its project, so the toolbar only shows the project. The selector
  // remains as a fallback for a new workflow opened without a project.
  const fixedProjectId = isNew ? initialProjectId : (workflow?.project_id ?? undefined)
  const { selectedProject, selectedProjectName, stableProjectId, ProjectSelector } = useProjectSelector({
    requireProject: isNew,
    initialProjectId: fixedProjectId,
    hasValidationError: saveAttemptedWithoutProject,
    onProjectSelect: () => setSaveAttemptedWithoutProject(false),
    isDisabled: !isNew || !!fixedProjectId,
    clearSelectionOnMount: isNew && !fixedProjectId,
  })
  const existingProjectName = useSavedProjectName(isNew ? undefined : fixedProjectId, selectedProject)
  const projectName = isNew ? selectedProjectName : existingProjectName
  const projectDisplay =
    !isNew || fixedProjectId ? (
      <Content component={ContentVariants.p} className={styles.projectDisplay}>
        Project: {projectName ?? '…'}
      </Content>
    ) : (
      ProjectSelector
    )
  return { projectDisplay, selectedProject, stableProjectId, setSaveAttemptedWithoutProject }
}

export function useBuilderSession({
  workflow,
  isNew,
  workflowId,
  initialProjectId,
  executionCopy,
  pendingCopyNavigation,
  copyNavigationExecutionId,
  initialViewVersion,
}: BuilderContentProps) {
  const navigate = useNavigate()
  const setLocation = useCallback(
    (to: string) => {
      detachPromise(navigate({ to }))
    },
    [navigate]
  )
  const [searchParams, setSearchParams] = useSearchParams()
  const { showSuccess, showError } = useAlerts()
  const { projectDisplay, selectedProject, stableProjectId, setSaveAttemptedWithoutProject } = useBuilderProject({
    workflow,
    isNew,
    initialProjectId,
  })
  const queryClient = useQueryClient()
  const reactFlowInstance = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const store = useWorkflowStore()
  const { currentWorkflow } = store
  const unsavedChanges = useUnsavedChanges()
  const { requestNavigation } = unsavedChanges
  const handleExecutionNavigate = useCallback(
    (id: string) => requestNavigation(`/executions/${id}?history=open`),
    [requestNavigation]
  )

  const executionExtraParams = useMemo(() => ({ workflow_id: workflowId ?? '' }), [workflowId])
  const {
    filters: executionFilters,
    queryParams: executionsQueryParams,
    handleFilterChange: handleExecutionFilterChange,
    handleClearAllFilters: clearExecutionFilters,
    getFooterProps: getExecutionPaginationFooterProps,
  } = useCursorPagination({
    limit: 20,
    transformFilters: transformExecutionStatusFilter,
    extraParams: executionExtraParams,
    defaultSort: { field: 'created_at', direction: 'desc' as const },
  })
  const [state, dispatch] = useReducer(builderReducer, getInitialBuilderState())
  const expandAllEvents = useMemo(
    () => ({ expandAllEvent: new EventTarget(), collapseAllEvent: new EventTarget() }),
    []
  )
  const { hasNoWorkflowSteps, isAddStepPanelOpen, isStepEditorOpen } = useBuilderDerivedUiFlags(
    currentWorkflow,
    state.addStepPanelOpen,
    state.stepEditorMode
  )

  useEffect(() => () => useWorkflowStore.temporal.getState().clear(), [])
  const { executionsQuery, mostRecentExecutionQuery, workflowsListQuery } = useBuilderContentQueries({
    workflowId,
    isNew,
    executionsQueryParams,
    mostRecentExecutionId: state.mostRecentExecutionId,
    mostRecentRunPanelOpen: state.mostRecentRunPanelOpen,
  })

  const { isWorkflowInitialized } = useBuilderWorkflowLifecycle({
    workflowId,
    isNew,
    workflow,
    workflowName: state.workflowName,
    initialViewVersion,
    workflowsListResources: workflowsListQuery.data?.resources,
    workflowsListDataUndefined: workflowsListQuery.data === undefined,
    workflowsListIsPending: workflowsListQuery.isPending,
    workflowsListError: workflowsListQuery.error,
    dispatch,
    setWorkflow: store.setWorkflow,
    setStoredEdges: store.setEdges,
    loadWorkflowWithEdges: store.loadWorkflowWithEdges,
    pendingExecutionCopy: !!executionCopy || !!pendingCopyNavigation,
  })
  const { mostRecentExecutionId, mostRecentRunPanelOpen } = state
  useEffect(() => {
    if (!pendingCopyNavigation || !copyNavigationExecutionId || !isWorkflowInitialized) return
    if (mostRecentExecutionId === copyNavigationExecutionId && mostRecentRunPanelOpen) return
    dispatch({
      type: 'SET_MOST_RECENT_EXECUTION',
      payload: { executionId: copyNavigationExecutionId },
    })
  }, [
    pendingCopyNavigation,
    copyNavigationExecutionId,
    isWorkflowInitialized,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    dispatch,
  ])

  const builderProjectId = workflow?.project_id ?? selectedProject?.id ?? stableProjectId
  const executionCopyToEditor = useExecutionCopyToEditor({
    executionCopy,
    projectId: builderProjectId,
    isWorkflowInitialized,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    dispatch,
    markDirty: store.markDirty,
    showSuccess,
    showError,
  })

  const initialViewVersionRef = useRef(initialViewVersion)
  useEffect(() => {
    if (initialViewVersionRef.current === initialViewVersion) return
    initialViewVersionRef.current = initialViewVersion
    if (initialViewVersion != null) {
      dispatch({ type: 'SET_VIEWING_VERSION', payload: initialViewVersion })
      dispatch({ type: 'SET_VERSION_HISTORY_OPEN', payload: true })
      dispatch({ type: 'SET_HISTORY_CARD_OPEN', payload: false })
      queueMicrotask(() => {
        clearExecutionFilters()
      })
    }
  }, [initialViewVersion, dispatch, clearExecutionFilters])
  const isBuiltin = currentWorkflow?.is_builtin === true
  const permissions = useEditorPermissions({ workflow, workflowId, isNew, isBuiltin, builderProjectId, queryClient })
  const { builderPermissions } = permissions
  useUndoRedoKeyboard({
    disabled: isStepEditorOpen || state.viewingVersion !== null || !builderPermissions.canEdit,
  })

  const versionFilter = useExecutionVersionFilter(
    executionsQuery.data?.resources,
    handleExecutionFilterChange,
    dispatch
  )
  const executionPaginationFooterProps = useMemo(
    () => getExecutionPaginationFooterProps(executionsQuery.data),
    [getExecutionPaginationFooterProps, executionsQuery.data]
  )

  return {
    state,
    dispatch,
    store,
    unsavedChanges,
    setLocation,
    searchParams,
    setSearchParams,
    queryClient,
    reactFlowInstance,
    nodesInitialized,
    stableProjectId,
    builderProjectId,
    projectDisplay,
    isBuiltin,
    setSaveAttemptedWithoutProject,
    hasNoWorkflowSteps,
    isAddStepPanelOpen,
    isStepEditorOpen,
    expandAllEvents,
    executionsQuery,
    mostRecentExecutionQuery,
    workflowsListQuery,
    executionFilters,
    handleExecutionFilterChange,
    clearExecutionFilters,
    handleExecutionNavigate,
    executionPaginationFooterProps,
    executionCopyToEditor,
    ...permissions,
    ...versionFilter,
  }
}
