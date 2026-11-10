import { AlertActionLink, Content, ContentVariants, Flex, FlexItem, StackItem } from '@patternfly/react-core'
import type { FormDefinition, WorkflowAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useReactFlow, useNodesInitialized } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'

import { useUnsavedChanges } from '../../app/useUnsavedChanges'
import { executionsClient, workflowClient } from '../../client'
import { SynPage } from '../../components/layout/SynPage'
import { SynPanel } from '../../components/layout/SynPanel'
import { SynPanelStack, SynPanelStackItem } from '../../components/layout/SynPanelStack'
import { SynReactFlowViewportGuard } from '../../components/layout/SynReactFlowViewportGuard'
import { SynStepExpandedAllContext } from '../../components/steps/SynStepExpandedAllContext'
import { useSearchParams } from '../../hooks/routing/useSearchParams'
import { useCursorPagination } from '../../hooks/useCursorPagination'
import { useProjectSelector } from '../../hooks/useProjectSelector'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { getErrorMessage } from '../../utils/apiErrors'
import { detachPromise } from '../../utils/detachPromise'
import { ApprovalSidePanel } from '../executions/ApprovalSidePanel'
import { transformExecutionStatusFilter } from '../executions/executionFilters'
import { getStepTypePermissionMessage, useStepTypePermissions } from '../workflows/useStepTypePermissions'

import styles from './BuilderContent.module.css'
import { BuilderFlow } from './BuilderFlow'
import { BuilderReadOnlyBanner } from './BuilderReadOnlyBanner'
import { builderReducer, getInitialBuilderState } from './builderReducer'
import { BuilderWorkflowPageHeader } from './BuilderWorkflowPageHeader'
import { BuilderDialogs } from './components/BuilderDialogs'
import { BuilderSidePanels } from './components/BuilderSidePanels'
import { ExecutionDetailsPanelWrapper } from './components/ExecutionDetailsPanelWrapper'
import { StepEditorOverlay } from './components/StepEditorOverlay'
import { UnsavedStepEditorDialog } from './components/UnsavedStepEditorDialog'
import { VersionHistorySidePanel } from './components/VersionHistorySidePanel'
import { useBuilderApproval } from './hooks/useBuilderApproval'
import { useBuilderConflict } from './hooks/useBuilderConflict'
import { useBuilderContentQueries } from './hooks/useBuilderContentQueries'
import { useBuilderDerivedUiFlags } from './hooks/useBuilderDerivedUiFlags'
import { useBuilderDialogProps } from './hooks/useBuilderDialogProps'
import { useBuilderFlowInteractionHandlers } from './hooks/useBuilderFlowInteractionHandlers'
import { useBuilderLiveRunPanel } from './hooks/useBuilderLiveRunPanel'
import { useBuilderSaveWorkflow } from './hooks/useBuilderSaveWorkflow'
import { useBuilderStepRoute } from './hooks/useBuilderStepRoute'
import { useBuilderToolbarHandlers } from './hooks/useBuilderToolbarHandlers'
import { useBuilderValidation } from './hooks/useBuilderValidation'
import { useBuilderVersionPanel } from './hooks/useBuilderVersionPanel'
import { useBuilderWindowEffects } from './hooks/useBuilderWindowEffects'
import { useBuilderWorkflowLifecycle } from './hooks/useBuilderWorkflowLifecycle'
import { useExecutionCopyToEditor } from './hooks/useExecutionCopyToEditor'
import { useGuardedSaveWorkflow } from './hooks/useGuardedSaveWorkflow'
import { usePublishWorkflow, useUnpublishWorkflow } from './hooks/usePublishWorkflow'
import { useRunStepDialog } from './hooks/useRunStepDialog'
import { StepEditorAutoSubmitContext, useStepEditorAutoSubmitRef } from './hooks/useStepEditorAutoSubmit'
import { useStepPanelNavigation } from './hooks/useStepPanelNavigation'
import { useUndoRedoKeyboard } from './hooks/useUndoRedoKeyboard'
import { useWorkflowMetadata } from './hooks/useWorkflowMetadata'
import { SaveBeforeViewDialog } from './SaveBeforeViewDialog'
import { StepActionsContext } from './StepActionsContext'
import type { BuilderContentProps } from './types/builderContent'
import { useBuilderPermissions } from './useBuilderPermissions'
import { builderStepNotFoundAlert } from './utils/builderStepRouteMessages'
import { clearNodeValidationErrorsIfFormDefinitionValid } from './utils/clearNodeValidationErrors'
import { createAddStepHandler } from './utils/panelActions'
import { buildWorkflowDefinition, transformStepParameters } from './utils/workflowDefinitionBuilder'
import { ValidationBanner } from './ValidationBanner'
import { VersionInfoCard } from './VersionInfoCard'
import { StepFormReadOnlyContext } from './VersionViewContext'
import { VersionViewProvider } from './VersionViewProvider'

type WorkflowVersion = WorkflowAPI.components['schemas']['WorkflowVersionRead']
/* eslint-disable max-lines */
// eslint-disable-next-line max-lines-per-function, complexity
export function BuilderContent(props: BuilderContentProps) {
  const {
    workflow,
    isNew,
    workflowId,
    initialProjectId,
    executionCopy,
    pendingCopyNavigation,
    copyNavigationExecutionId,
    initialViewVersion,
    routeStepId,
  } = props
  const navigate = useNavigate()
  const setLocation = useCallback(
    (to: string) => {
      detachPromise(navigate({ to }))
    },
    [navigate]
  )
  const [searchParams, setSearchParams] = useSearchParams()
  const { showAlert, showSuccess, showWarning, showError } = useAlerts()
  const [saveAttemptedWithoutProject, setSaveAttemptedWithoutProject] = useState(false)
  const [pendingDuplicateNavigation, setPendingDuplicateNavigation] = useState<string | null>(null)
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
  const projectDisplay =
    !isNew || fixedProjectId ? (
      <Content component={ContentVariants.p} className={styles.projectDisplay}>
        Project: {selectedProjectName ?? '…'}
      </Content>
    ) : (
      ProjectSelector
    )

  const queryClient = useQueryClient()
  const reactFlowInstance = useReactFlow()
  const nodesInitialized = useNodesInitialized()
  const {
    setWorkflow,
    loadWorkflowWithEdges,
    currentWorkflow,
    setEdges: setStoredEdges,
    isDirty,
    markClean,
    markDirty,
    duplicateActivity,
  } = useWorkflowStore()
  const { registerSaveHandler, unregisterSaveHandler, requestNavigation } = useUnsavedChanges()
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
  const autoSubmitRef = useStepEditorAutoSubmitRef()
  const {
    confirmDialogOpen,
    deleteDialogOpen,
    unsavedStepEditorDialogOpen,
    detailsOpen,
    historyCardOpen,
    isKebabOpen,
    addStepPanelOpen,
    stepEditorMode,
    stepEditorStepTypeId,
    stepEditorStepSubtypeId,
    selectedNode,
    sourceNodeId,
    targetNodeId,
    edgeIdToReplace,
    sourceHandle,
    targetHandle,
    replacementNodeId,
    workflowName,
    workflowDescription,
    mostRecentExecutionId,
    copiedRunActivityIds,
    mostRecentRunPanelOpen,
    selectedTriggerIndex,
    viewingVersion,
    versionHistoryOpen,
  } = state

  const [expandAllEvent, collapseAllEvent] = useMemo(() => [new EventTarget(), new EventTarget()], [])
  const { hasNoWorkflowSteps, isAddStepPanelOpen, isStepEditorOpen } = useBuilderDerivedUiFlags(
    currentWorkflow,
    addStepPanelOpen,
    stepEditorMode
  )

  useEffect(() => () => useWorkflowStore.temporal.getState().clear(), [])
  const { executionsQuery, mostRecentExecutionQuery, workflowsListQuery } = useBuilderContentQueries({
    workflowId,
    isNew,
    executionsQueryParams,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
  })

  const { isWorkflowInitialized } = useBuilderWorkflowLifecycle({
    workflowId,
    isNew,
    workflow,
    workflowName,
    initialViewVersion,
    workflowsListResources: workflowsListQuery.data?.resources,
    workflowsListDataUndefined: workflowsListQuery.data === undefined,
    workflowsListIsPending: workflowsListQuery.isPending,
    workflowsListError: workflowsListQuery.error,
    dispatch,
    setWorkflow,
    setStoredEdges,
    loadWorkflowWithEdges,
    pendingExecutionCopy: !!executionCopy || !!pendingCopyNavigation,
  })
  useEffect(() => {
    if (!pendingCopyNavigation || !copyNavigationExecutionId) return
    if (!isWorkflowInitialized) return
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

  useExecutionCopyToEditor({
    executionCopy,
    isWorkflowInitialized,
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    dispatch,
    markDirty,
    showSuccess,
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
  const { handleVerifySilent } = useBuilderValidation({
    dispatch,
  })
  const { mutate: createWorkflow, isPending: isCreating } = workflowClient.useMutation('post', '/workflows')
  const { mutate: updateWorkflow, isPending: isUpdating } = workflowClient.useMutation(
    'patch',
    '/workflows/{workflow_id}'
  )
  const { mutate: executeWorkflow } = executionsClient.useMutation('post', '/executions')
  const { mutate: deleteWorkflow, isPending: isDeleting } = workflowClient.useMutation(
    'delete',
    '/workflows/{workflow_id}'
  )
  const workflowMetadata = useWorkflowMetadata(workflow)
  const currentVersion = workflow?.current_version ?? workflow?.version?.version
  const builderProjectId = workflow?.project_id ?? selectedProject?.id ?? stableProjectId
  const workflowPermissionChecks = useBuilderPermissions(isNew, currentWorkflow?.is_builtin === true, builderProjectId)
  const retryWorkflowPermissionContext = useCallback(
    async () =>
      queryClient.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'get' &&
          typeof query.queryKey[1] === 'string' &&
          query.queryKey[1].startsWith('/workflows'),
      }),
    [queryClient]
  )
  const stepTypePermissions = useStepTypePermissions(workflow?.step_types, builderProjectId, {
    enabled: !isNew && Boolean(workflowId) && currentWorkflow?.is_builtin !== true,
    retryContext: retryWorkflowPermissionContext,
  })
  const stepTypeTooltip = getStepTypePermissionMessage(stepTypePermissions)
  const builderTooltips = useMemo(() => {
    if (stepTypePermissions.canAuthor) return workflowPermissionChecks.tooltips
    return {
      edit: stepTypeTooltip,
      save: stepTypeTooltip,
      publish: stepTypeTooltip,
      unpublish: stepTypeTooltip,
      run: workflowPermissionChecks.tooltips.run,
      delete: stepTypeTooltip,
      create: stepTypeTooltip,
    }
  }, [workflowPermissionChecks.tooltips, stepTypePermissions.canAuthor, stepTypeTooltip])
  const builderPermissions = useMemo(
    () => ({
      ...workflowPermissionChecks,
      canEdit: workflowPermissionChecks.canEdit && stepTypePermissions.canAuthor,
      canCreate: workflowPermissionChecks.canCreate && stepTypePermissions.canAuthor,
      canDelete: workflowPermissionChecks.canDelete && stepTypePermissions.canAuthor,
      isLoading: workflowPermissionChecks.isLoading || stepTypePermissions.isChecking,
      stepTypePermissionError: stepTypePermissions.isError,
      stepTypePermissionLoading: stepTypePermissions.isChecking,
      blockedStepTypes: stepTypePermissions.blockedStepTypes.map((stepType) => stepType.label),
      retryStepTypePermissions: stepTypePermissions.retry,
      tooltips: builderTooltips,
    }),
    [workflowPermissionChecks, stepTypePermissions, builderTooltips]
  )
  useUndoRedoKeyboard({
    disabled: isStepEditorOpen || viewingVersion !== null || !builderPermissions.canEdit,
  })

  const { loadedVersion, handleConflict, onVersionUpdated, setActions, conflictDialogProps } = useBuilderConflict({
    workflowId,
    workflowName,
    workflowDescription,
    workflowProjectId: workflow?.project_id,
    selectedProjectId: stableProjectId,
    currentWorkflow,
    currentVersion,
    isNew,
    setLocation,
    showError,
    markClean,
  })

  const { unpublish: unpublishWorkflow } = useUnpublishWorkflow(workflowId)
  const onUnpublish = useCallback(() => {
    if (builderPermissions.canEdit) unpublishWorkflow()
  }, [builderPermissions.canEdit, unpublishWorkflow])
  const saveWorkflow = useBuilderSaveWorkflow({
    currentWorkflow,
    workflowName,
    workflowDescription,
    workflowId,
    isNew,
    selectedProject: stableProjectId ? { id: stableProjectId } : null,
    workflowsListResources: workflowsListQuery.data?.resources,
    queryClient,
    setLocation,
    showSuccess,
    showWarning,
    showError,
    onMissingProjectForCreate: () => setSaveAttemptedWithoutProject(true),
    markClean,
    expectedVersion: loadedVersion,
    onConflict: handleConflict('save'),
    onVersionUpdated,
    onSaveWithValidationIssues: handleVerifySilent,
    onValidationFindings: (errors) => {
      if (errors.length === 0) {
        dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })
        useWorkflowStore.getState().setValidationErrorCount(0)
        return
      }
      dispatch({ type: 'SET_VALIDATION_ERRORS', payload: errors, source: 'save' })
      useWorkflowStore.getState().setValidationErrorCount(errors.length)
    },
    createWorkflow: createWorkflow,
    updateWorkflow,
  })
  const handleSaveWorkflow = useCallback(
    (options?: Parameters<typeof saveWorkflow>[0]) =>
      builderPermissions.canEdit ? saveWorkflow(options) : Promise.resolve(false),
    [builderPermissions.canEdit, saveWorkflow]
  )
  const guardedSaveWorkflow = useGuardedSaveWorkflow({
    handleSaveWorkflow,
    isStepEditorOpen,
    stepEditorMode,
    autoSubmitRef,
    dispatch,
  })

  const { publish: publishWorkflow, isPublishing } = usePublishWorkflow({
    workflowId,
    currentVersion,
    workflowName,
    workflowDescription,
    expectedVersion: loadedVersion,
    onConflict: handleConflict('publish'),
    onVersionUpdated,
  })
  const onPublish = useCallback(
    (...args: Parameters<typeof publishWorkflow>) => {
      if (builderPermissions.canEdit) publishWorkflow(...args)
    },
    [builderPermissions.canEdit, publishWorkflow]
  )

  const mostRecentExecution = mostRecentExecutionQuery.data
  const {
    showMostRecentRunPanelInEditor,
    isTerminalStatus,
    isLiveRunActive,
    canvasExecutionStatus,
    mostRecentSelectedNodeId,
    mostRecentSelectedNodeName,
    mostRecentPanelHeight,
    handleMostRecentResize,
    handleMostRecentNodeSelect,
    handleCloseMostRecentRunPanel,
    isPanelExpanded: isMostRecentRunPanelExpanded,
    panelExpandControl: mostRecentPanelExpandControl,
  } = useBuilderLiveRunPanel({
    mostRecentExecutionId,
    mostRecentRunPanelOpen,
    executionStatus: mostRecentExecution?.status,
    isViewingExecution: false,
    onClosePanel: () => dispatch({ type: 'CLOSE_MOST_RECENT_RUN_PANEL' }),
  })

  const { runStepDialog, lastRunStepNodeIdRef, pinnedMockDataForDialog, handleRunStep, suppressPanelCloseRef } =
    useRunStepDialog(guardedSaveWorkflow, isTerminalStatus, isStepEditorOpen)
  const handleCloseStepEditor = useCallback(() => {
    if (suppressPanelCloseRef.current) return
    dispatch({ type: 'CLOSE_NODE_EDITOR' })
  }, [dispatch, suppressPanelCloseRef])
  const validationErrorsRef = useRef(state.validationErrors)
  useEffect(() => {
    validationErrorsRef.current = state.validationErrors
  }, [state.validationErrors])

  const handleFormDefinitionCommitted = useCallback(
    (nodeId: string, formDefinition: FormDefinition) => {
      clearNodeValidationErrorsIfFormDefinitionValid({
        dispatch,
        getValidationErrors: () => validationErrorsRef.current,
        nodeId,
        formDefinition,
      })
    },
    [dispatch]
  )

  const [pendingImport, setPendingImport] = useState<import('./useWorkflowImportExport').PendingImportData | null>(null)
  const {
    handleRunWorkflow,
    handleDeleteWorkflow,
    handleToggleDetails,
    handleToggleHistory,
    handleToggleVersionHistory: baseHandleToggleVersionHistory,
  } = useBuilderToolbarHandlers({
    workflow: workflow,
    workflowName,
    detailsOpen,
    historyCardOpen,
    reactFlowInstance,
    executionsQuery,
    dispatch,
    executeWorkflow,
    deleteWorkflow,
    showSuccess,
    showError,
    setLocation,
    handleSaveWorkflow: guardedSaveWorkflow,
    currentWorkflow,
    loadedVersion,
    loadedVersionName: workflow?.version?.name ?? null,
    loadedVersionCreatedAt: workflow?.version?.created_at ?? null,
    onRunConflict: handleConflict('run'),
    isReadOnly: !builderPermissions.canEdit,
    savedWorkflowDefinition: workflow?.version?.workflow_definition,
    canDelete: builderPermissions.canDelete,
  })
  useEffect(() => {
    registerSaveHandler(handleSaveWorkflow)
    setActions({ handleSaveWorkflow, onPublish, handleRunWorkflow })
    return () => unregisterSaveHandler()
  }, [handleSaveWorkflow, onPublish, handleRunWorkflow, registerSaveHandler, unregisterSaveHandler, setActions])

  const executionsByVersion = useMemo(() => {
    const map = new Map<number, string>()
    for (const e of executionsQuery.data?.resources ?? []) {
      const versionNum = e.workflow_version
      const versionId = e.workflow_version_id
      if (versionNum != null && versionId && !map.has(versionNum)) {
        map.set(versionNum, versionId)
      }
    }
    return map
  }, [executionsQuery.data?.resources])

  const executionPaginationFooterProps = useMemo(
    () => getExecutionPaginationFooterProps(executionsQuery.data),
    [getExecutionPaginationFooterProps, executionsQuery.data]
  )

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

  const { mutate: duplicateWorkflow, isPending: isDuplicating } = workflowClient.useMutation('post', '/workflows')

  const executeDuplicateWorkflow = useCallback(
    (definition: Record<string, unknown>) => {
      if (!builderPermissions.canCreate || isDuplicating || !workflow?.name || !workflow.project_id) return
      const timestamp = Date.now().toString(36)
      const suffix = ` - duplicate-${timestamp}`
      const maxBaseLength = 255 - suffix.length
      const baseName = workflow.name.length > maxBaseLength ? workflow.name.slice(0, maxBaseLength) : workflow.name
      const duplicateName = `${baseName}${suffix}`

      const nodes = Array.isArray(definition.nodes) ? (definition.nodes as Array<Record<string, unknown>>) : undefined
      const transformedDefinition = {
        ...definition,
        nodes: nodes?.map((node) => {
          const parameters = node.parameters as Record<string, unknown> | undefined
          if (parameters && typeof node.type === 'string') {
            return { ...node, parameters: transformStepParameters(node.type, parameters) }
          }
          return node
        }),
      }

      duplicateWorkflow(
        {
          body: {
            name: duplicateName,
            description: workflowDescription,
            workflow_definition: transformedDefinition,
            labels: workflow.labels ?? {},
            project_id: workflow.project_id,
          },
        },
        {
          onSuccess: (created) => {
            showAlert({
              variant: 'success',
              autoDismiss: true,
              title: 'Workflow duplicated',
              description: `Created "${duplicateName}"`,
              actionLinks: created?.id ? (
                <AlertActionLink
                  onClick={() => {
                    // Check isDirty at click time to detect unsaved changes.
                    // Note: If user makes edits between click and dialog render (~100ms),
                    // those edits won't trigger the dialog. This is acceptable - the timing
                    // window is too small to be a practical concern.
                    if (useWorkflowStore.getState().isDirty) {
                      setPendingDuplicateNavigation(`/workflow-builder/${created.id}`)
                    } else {
                      setLocation(`/workflow-builder/${created.id}`)
                    }
                  }}
                >
                  Open workflow
                </AlertActionLink>
              ) : undefined,
            })
            detachPromise(
              queryClient.invalidateQueries({
                predicate: (q) =>
                  q.queryKey[0] === 'get' &&
                  typeof q.queryKey[1] === 'string' &&
                  q.queryKey[1].startsWith('/workflows'),
              })
            )
          },
          onError: (error: unknown) => {
            showError({ title: 'Failed to duplicate workflow', description: getErrorMessage(error) })
          },
        }
      )
    },
    [
      builderPermissions.canCreate,
      isDuplicating,
      workflow,
      duplicateWorkflow,
      queryClient,
      showAlert,
      showError,
      setLocation,
      workflowDescription,
    ]
  )

  const handleDuplicateVersion = useCallback(
    (version: WorkflowVersion) => {
      const definition = version.workflow_definition
      if (!definition) {
        showError({ title: 'Failed to duplicate workflow', description: 'Version has no definition to duplicate' })
        return
      }
      executeDuplicateWorkflow(definition)
    },
    [executeDuplicateWorkflow, showError]
  )

  const handleDuplicateWorkflow = useCallback(() => {
    if (!currentWorkflow) {
      showError({ title: 'Cannot duplicate workflow', description: 'Save the workflow before duplicating.' })
      return
    }
    const { edges, nodePositions } = useWorkflowStore.getState()
    const activities = currentWorkflow.workflow.activities ?? []
    const triggers = currentWorkflow.triggers ?? []
    const definition = buildWorkflowDefinition({
      workflowName: workflowName,
      workflowDescription: workflowDescription,
      activities: activities,
      triggers: triggers,
      edges,
      nodePositions,
    })
    executeDuplicateWorkflow(definition)
  }, [currentWorkflow, workflowName, workflowDescription, executeDuplicateWorkflow, showError])

  const handleSaveBeforeDuplicateNavigation = useCallback(async (): Promise<boolean> => {
    const destinationPath = pendingDuplicateNavigation
    const saved = await guardedSaveWorkflow()
    if (saved) {
      setPendingDuplicateNavigation(null)
      if (destinationPath) {
        setLocation(destinationPath)
      }
    }
    return saved
  }, [pendingDuplicateNavigation, guardedSaveWorkflow, setLocation])

  const handleNavigateWithoutSaving = useCallback(() => {
    if (pendingDuplicateNavigation) {
      setLocation(pendingDuplicateNavigation)
    }
    setPendingDuplicateNavigation(null)
  }, [pendingDuplicateNavigation, setLocation])

  const handleCancelDuplicateNavigation = useCallback(() => {
    setPendingDuplicateNavigation(null)
  }, [])

  const versionPanel = useBuilderVersionPanel({
    workflowId,
    isNew,
    workflow,
    viewingVersion,
    versionHistoryOpen,
    dispatch,
    handleSaveWorkflow,
    workflowName,
    expandAllEvent,
    baseHandleToggleVersionHistory,
    searchParams,
    setSearchParams,
    onOpenRunHistory: handleOpenRunHistory,
    onClearExecutionFilters: clearExecutionFilters,
    executedVersionNumbers: executionsByVersion,
    onDuplicateVersion: (v: WorkflowVersion) => detachPromise(handleDuplicateVersion(v)),
    onVersionUpdated,
    canEdit: builderPermissions.canEdit,
    canCreate: builderPermissions.canCreate,
  })

  const {
    handleNodeClick,
    handleClearDesiredPosition,
    handleAddNodeFromEdge,
    handleConnectFromPanel,
    handleNodesDeleted,
    stepActionsValue,
  } = useBuilderFlowInteractionHandlers({
    reactFlowInstance,
    dispatch,
    duplicateActivity,
    edgeIdToReplace,
    targetNodeId,
    sourceHandle,
    targetHandle,
    onRunStep: handleRunStep,
    canEdit: builderPermissions.canEdit,
  })
  const handleNavigateToStep = useStepPanelNavigation(reactFlowInstance, dispatch)
  const handleAddStepFromPanel = useMemo(
    () => createAddStepHandler(dispatch, builderPermissions.canEdit),
    [dispatch, builderPermissions.canEdit]
  )
  useBuilderWindowEffects(nodesInitialized, reactFlowInstance)
  const {
    pendingApproval,
    isApprovalLoading,
    approvalViewOpen,
    approvalMessage,
    wrappedHandleNodeClick,
    handleApprovalClose,
    handleApprovalDismiss,
    openApprovalView,
  } = useBuilderApproval({
    mostRecentExecutionId,
    showMostRecentRunPanelInEditor,
    currentWorkflow,
    handleNodeClick,
    isLiveRunActive,
  })
  const triggers = currentWorkflow?.triggers ?? []
  const { missingRouteStepId, closeStepEditorWithRoute, dismissMissingStep } = useBuilderStepRoute({
    workflowId,
    isNew,
    routeStepId,
    selectedNode,
    stepEditorMode,
    isStepEditorOpen,
    addStepPanelOpen,
    nodesInitialized,
    triggers,
    reactFlowInstance,
    dispatch,
    onCloseStepEditor: handleCloseStepEditor,
  })
  const missingRouteStepNotifiedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!missingRouteStepId) {
      missingRouteStepNotifiedRef.current = null
      return
    }
    if (missingRouteStepNotifiedRef.current === missingRouteStepId) {
      return
    }
    missingRouteStepNotifiedRef.current = missingRouteStepId
    showWarning(builderStepNotFoundAlert(missingRouteStepId))
    dismissMissingStep()
  }, [dismissMissingStep, missingRouteStepId, showWarning])
  const nodeExpandedAllContextValue = useMemo(
    () => ({ expandAllEvent, collapseAllEvent }),
    [expandAllEvent, collapseAllEvent]
  )
  const dialogProps = useBuilderDialogProps({
    workflowName,
    workflowId,
    confirmDialogOpen,
    deleteDialogOpen,
    selectedTriggerIndex,
    currentWorkflow,
    dispatch,
    handleRunWorkflow,
    handleDeleteWorkflow,
    isDeleting,
    runStepDialog,
    lastRunStepNodeIdRef,
    pendingImport,
    setPendingImport,
    selectedProject: stableProjectId ? { id: stableProjectId } : null,
    createWorkflow: createWorkflow,
    setLocation,
    pinnedMockDataForDialog,
  })
  return (
    <StepActionsContext.Provider value={stepActionsValue}>
      <SynStepExpandedAllContext.Provider value={nodeExpandedAllContextValue}>
        <StepFormReadOnlyContext.Provider value={!builderPermissions.canEdit && builderPermissions.tooltips.edit}>
          <VersionViewProvider value={versionPanel.isViewingVersion}>
            <SynPage>
              <SynReactFlowViewportGuard>
                <StackItem>
                  <BuilderWorkflowPageHeader
                    workflowName={workflowName}
                    workflowDescription={workflowDescription}
                    isNew={isNew}
                    workflow={workflow?.id ? { id: workflow.id } : undefined}
                    isPending={isCreating || isUpdating}
                    isDirty={isDirty}
                    lastSavedAt={workflow?.updated_at}
                    isKebabOpen={isKebabOpen}
                    publishedVersionId={workflow?.published_version_id ?? null}
                    currentVersionId={workflow?.version?.id}
                    isPublishing={isPublishing}
                    ProjectSelector={projectDisplay}
                    dispatch={dispatch}
                    markDirty={markDirty}
                    handleToggleHistory={handleToggleHistory}
                    handleToggleVersionHistory={versionPanel.handleToggleVersionHistory}
                    handleToggleDetails={handleToggleDetails}
                    handleSaveWorkflow={guardedSaveWorkflow}
                    onPublish={onPublish}
                    onUnpublish={onUnpublish}
                    onDuplicate={handleDuplicateWorkflow}
                    onPendingImport={setPendingImport}
                    isLiveRunActive={isLiveRunActive}
                    executionId={mostRecentExecutionId}
                    executionStatus={mostRecentExecution?.status}
                    projectId={builderProjectId}
                    onBackToEditor={isLiveRunActive ? handleCloseMostRecentRunPanel : undefined}
                    hasApprovalPending={!!pendingApproval}
                    isApprovalLoading={isApprovalLoading}
                    isApprovalPanelOpen={approvalViewOpen}
                    onReviewApproval={openApprovalView}
                    triggers={triggers}
                    isAddStepPanelOpen={isAddStepPanelOpen}
                    hasNoWorkflowSteps={hasNoWorkflowSteps}
                    isBuiltin={currentWorkflow?.is_builtin === true}
                    builderPermissions={builderPermissions}
                    isViewingVersion={versionPanel.isViewingVersion}
                    versionHistoryOpen={versionHistoryOpen}
                    viewedVersionDate={versionPanel.viewedVersionDate}
                    viewedVersionStatus={versionPanel.viewedVersionStatus}
                    onExitVersionView={versionPanel.handleExitVersionView}
                    onRestoreVersion={versionPanel.openRestoreDialogForCurrentVersion}
                    isRestoreDisabled={!versionPanel.canRestoreSelectedVersion}
                    restoreTooltip={versionPanel.restoreTooltip}
                    isStepEditorOpen={isStepEditorOpen}
                  />
                </StackItem>
                <BuilderReadOnlyBanner
                  canEdit={builderPermissions.canEdit}
                  isLoading={builderPermissions.isLoading || versionPanel.selectedVersionPermissionLoading}
                  isBuiltin={currentWorkflow?.is_builtin === true}
                  blockedStepTypes={stepTypePermissions.blockedStepTypes.map((stepType) => stepType.label)}
                  blockedStepTypeReasons={stepTypePermissions.blockedStepTypes.map(
                    (stepType) => stepType.description ?? stepType.label
                  )}
                  permissionCheckError={stepTypePermissions.isError || versionPanel.selectedVersionPermissionError}
                  onRetryPermissionCheck={() =>
                    detachPromise(
                      Promise.all([stepTypePermissions.retry(), versionPanel.retrySelectedVersionPermissions()])
                    )
                  }
                />
                <ValidationBanner
                  errors={state.validationErrors}
                  dismissed={state.validationBannerDismissed}
                  source={state.validationSource ?? 'verify'}
                  dispatch={dispatch}
                  onNavigateToStep={handleNavigateToStep}
                />
                <StackItem isFilled className={styles.filledMinHeight}>
                  <Flex
                    alignItems={{ default: 'alignItemsStretch' }}
                    flexWrap={{ default: 'nowrap' }}
                    gap={{ default: 'gapSm' }}
                    className={styles.canvasFlex}
                  >
                    <FlexItem
                      className={styles.canvasFlexItem}
                      style={{ pointerEvents: isStepEditorOpen && !versionPanel.isViewingVersion ? 'none' : 'auto' }}
                    >
                      <SynPanelStack>
                        {!(showMostRecentRunPanelInEditor && isMostRecentRunPanelExpanded) && (
                          <SynPanelStackItem isFilled>
                            <SynPanel hasNoPadding isFullHeight className={styles.canvasPanel}>
                              <VersionInfoCard
                                title={versionPanel.viewedVersionName}
                                date={versionPanel.viewedVersionDate}
                                description={versionPanel.viewedVersionDescription}
                                publishedAt={versionPanel.viewedVersionPublishedAt}
                                unpublishedAt={versionPanel.viewedVersionUnpublishedAt}
                              />
                              <BuilderFlow
                                workflowId={workflowId}
                                readOnly={versionPanel.isViewingVersion || !stepTypePermissions.canAuthor}
                                canEdit={workflowPermissionChecks.canEdit}
                                panelOpen={isAddStepPanelOpen || !!selectedNode}
                                activeEdgeButtonNodeId={isAddStepPanelOpen ? sourceNodeId : null}
                                activeEdgeButtonHandle={isAddStepPanelOpen ? sourceHandle : null}
                                activeEdgeId={isAddStepPanelOpen ? edgeIdToReplace : null}
                                executionStatus={canvasExecutionStatus}
                                copiedRunActivityIds={copiedRunActivityIds}
                                disableDeleteKey={isStepEditorOpen}
                                disableSpacePanning={isStepEditorOpen || confirmDialogOpen}
                                onNodeClick={wrappedHandleNodeClick}
                                onAddNodeFromEdge={handleAddNodeFromEdge}
                                onNodesDeleted={handleNodesDeleted}
                                newNodeDesiredPosition={state.newNodeDesiredPosition}
                                onClearDesiredPosition={handleClearDesiredPosition}
                                validationErrors={state.validationErrors}
                              />
                            </SynPanel>
                          </SynPanelStackItem>
                        )}
                        {showMostRecentRunPanelInEditor && mostRecentExecutionId && (
                          <ExecutionDetailsPanelWrapper
                            executionId={mostRecentExecutionId}
                            workflowDefinition={workflow?.version?.workflow_definition}
                            selectedNodeId={mostRecentSelectedNodeId}
                            selectedNodeName={mostRecentSelectedNodeName}
                            onNodeSelect={handleMostRecentNodeSelect}
                            panelHeight={mostRecentPanelHeight}
                            onResize={handleMostRecentResize}
                            isTerminalStatus={isTerminalStatus}
                            onClosePanel={handleCloseMostRecentRunPanel}
                            isPanelExpanded={isMostRecentRunPanelExpanded}
                            panelExpandControl={mostRecentPanelExpandControl}
                          />
                        )}
                      </SynPanelStack>
                    </FlexItem>
                    <BuilderSidePanels
                      isAddStepPanelOpen={isAddStepPanelOpen}
                      isStepEditorOpen={isStepEditorOpen}
                      canEdit={builderPermissions.canEdit}
                      sourceNodeId={sourceNodeId}
                      replacementNodeId={replacementNodeId}
                      hasNoWorkflowSteps={hasNoWorkflowSteps}
                      projectId={builderProjectId}
                      dispatch={dispatch}
                      historyCardOpen={historyCardOpen}
                      isNew={isNew}
                      executions={executionsQuery.data?.resources ?? []}
                      onExecutionNavigate={handleExecutionNavigate}
                      executionFilters={executionFilters}
                      onFilterChange={handleExecutionFilterChange}
                      executionPaginationFooterProps={executionPaginationFooterProps}
                      detailsOpen={detailsOpen}
                      workflow={workflow}
                      workflowName={workflowName}
                      workflowDescription={workflowDescription}
                      markDirty={markDirty}
                    />

                    {!isStepEditorOpen && approvalViewOpen && pendingApproval && (
                      <FlexItem className={styles.approvalPanelSlot}>
                        <ApprovalSidePanel
                          approval={pendingApproval}
                          message={approvalMessage}
                          onClose={handleApprovalClose}
                          onDecisionSubmitted={handleApprovalDismiss}
                          onNavigate={setLocation}
                        />
                      </FlexItem>
                    )}

                    <VersionHistorySidePanel
                      sidePanel={versionPanel.versionSidePanel}
                      isStepEditorOpen={isStepEditorOpen}
                      projectId={builderProjectId}
                      editPermission={{
                        canEdit: builderPermissions.canEdit,
                        tooltip: builderPermissions.tooltips.edit,
                        canCreate: builderPermissions.canCreate,
                        createTooltip: builderPermissions.tooltips.create,
                      }}
                    />

                    <StepEditorAutoSubmitContext.Provider value={autoSubmitRef}>
                      <StepEditorOverlay
                        isOpen={isStepEditorOpen}
                        mode={stepEditorMode}
                        selectedNode={selectedNode}
                        stepTypeId={stepEditorStepTypeId}
                        stepSubtypeId={stepEditorStepSubtypeId}
                        sourceNodeId={sourceNodeId}
                        replacementNodeId={replacementNodeId}
                        executionId={mostRecentExecutionId}
                        workflowId={workflowId}
                        onConnect={handleConnectFromPanel}
                        onClose={closeStepEditorWithRoute}
                        onNavigateToStep={handleNavigateToStep}
                        onAddStep={handleAddStepFromPanel}
                        projectId={builderProjectId}
                        workflowMetadata={workflowMetadata}
                        onRunStep={selectedNode ? () => detachPromise(handleRunStep(selectedNode.id)) : undefined}
                        validationErrors={state.validationErrors}
                        onFormDefinitionCommitted={handleFormDefinitionCommitted}
                        canEdit={builderPermissions.canEdit}
                        readOnly={!builderPermissions.canEdit}
                      />
                    </StepEditorAutoSubmitContext.Provider>
                  </Flex>
                </StackItem>
              </SynReactFlowViewportGuard>

              <BuilderDialogs
              {...dialogProps}
              canRun={builderPermissions.canRun}
              runTooltip={builderPermissions.tooltips.run}
              conflictDialogProps={conflictDialogProps}
            />
              <UnsavedStepEditorDialog
                isOpen={unsavedStepEditorDialogOpen}
                onClose={() => dispatch({ type: 'SET_UNSAVED_STEP_EDITOR_DIALOG', payload: false })}
              />
              <SaveBeforeViewDialog
                isOpen={pendingDuplicateNavigation !== null}
                onSave={handleSaveBeforeDuplicateNavigation}
                onViewWithoutSaving={handleNavigateWithoutSaving}
                onCancel={handleCancelDuplicateNavigation}
                title="Save changes before opening the duplicated workflow?"
                bodyText="Opening the duplicated workflow will exit the editor view and will permanently delete all recent unsaved progress on your current workflow. Please save your work before leaving."
                buttonLabel="Open without saving"
              />
            </SynPage>
          </VersionViewProvider>
        </StepFormReadOnlyContext.Provider>
      </SynStepExpandedAllContext.Provider>
    </StepActionsContext.Provider>
  )
}
