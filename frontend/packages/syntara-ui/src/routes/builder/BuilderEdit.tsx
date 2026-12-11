import { Title } from '@patternfly/react-core'
import { useParams, useRouterState } from '@tanstack/react-router'
import { ReactFlowProvider } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { type ReactNode, useMemo } from 'react'

import { executionsClient, workflowClient } from '../../client'
import { SynPage, SynPageBody } from '../../components/layout/SynPage'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynPanel } from '../../components/layout/SynPanel'
import { SynErrorState } from '../../components/states/SynErrorState'
import { SynLoadingState } from '../../components/states/SynLoadingState'
import { SynPageTitle } from '../../components/SynPageTitle'
import { useFeatureFlag } from '../../providers/use-feature-flag'

import { BuilderContent } from './BuilderContent'
import styles from './BuilderContent.module.css'
import type { ExecutionCopyData } from './hooks/useExecutionCopyToEditor'
import { useWorkflowBuilderQolCompassChrome } from './useWorkflowBuilderQolCompassChrome'

/**
 * Loading/error shell for the edit route. When QoL is on, skip SynPageHeader so the
 * classic title bar does not flash before BuilderContent mounts the floating toolbar.
 */
function BuilderEditStatusPage({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  const isWorkflowBuilderQolEnabled = useFeatureFlag('workflow_builder_qol')
  useWorkflowBuilderQolCompassChrome(isWorkflowBuilderQolEnabled)

  return (
    <SynPage hasGutter={!isWorkflowBuilderQolEnabled}>
      <SynPageTitle segments={[title, 'Workflows']} />
      {isWorkflowBuilderQolEnabled ? (
        <Title headingLevel="h1" className="pf-v6-u-screen-reader">
          {title}
        </Title>
      ) : (
        <SynPageHeader title={title} />
      )}
      <SynPageBody className={isWorkflowBuilderQolEnabled ? styles.qolPageBody : undefined}>
        <SynPanel isFullHeight>{children}</SynPanel>
      </SynPageBody>
    </SynPage>
  )
}

export default function BuilderEdit() {
  const { workflowId: workflowIdParam, stepId: routeStepId }: { workflowId: string; stepId?: string } = useParams({
    strict: false,
  })
  const workflowId = workflowIdParam ?? null
  const searchParams = useRouterState({ select: (s) => s.location.searchStr.replace(/^\?/, '') })
  const parsedParams = useMemo(() => {
    const p = new URLSearchParams(searchParams)
    return {
      fromExecution: p.get('fromExecution'),
      linkExecution: p.get('linkExecution'),
      version: p.get('version'),
    }
  }, [searchParams])
  const parsedVersion = parsedParams.version ? Number.parseInt(parsedParams.version, 10) : null
  const initialViewVersion =
    parsedVersion !== null && Number.isFinite(parsedVersion) && parsedVersion > 0 ? parsedVersion : null
  const executionIdParam = parsedParams.fromExecution ?? parsedParams.linkExecution

  // Fetch existing workflow - always refetch on mount to ensure fresh data
  const workflowQuery = workflowClient.useQuery(
    'get',
    '/workflows/{workflow_id}',
    {
      params: { path: { workflow_id: workflowId ?? '' } },
    },
    {
      enabled: !!workflowId,
      refetchOnMount: 'always',
      refetchOnWindowFocus: false,
    }
  )

  const executionQuery = executionsClient.useQuery(
    'get',
    '/executions/{execution_id}',
    {
      params: {
        path: { execution_id: executionIdParam ?? '' },
        query: { include: 'workflow_definition' },
      },
    },
    {
      enabled: !!executionIdParam,
      refetchOnMount: 'always',
    }
  )

  const executionCopy = useMemo((): ExecutionCopyData | undefined => {
    if (!executionIdParam || !executionQuery.data) return undefined
    const exec = executionQuery.data
    const wfDef = exec.workflow_definition as Record<string, unknown> | undefined
    if (!wfDef) return undefined
    return {
      executionId: executionIdParam,
      workflowDefinition: wfDef,
      preserveWorkflow: !!parsedParams.linkExecution,
    }
  }, [executionIdParam, executionQuery.data, parsedParams.linkExecution])

  // Show loading/error states only on initial load, not during refetch
  // This prevents unmounting the component (and losing ButtonEdges) when refetching after save
  const { error, isLoading } = workflowQuery

  if (error) {
    return (
      <BuilderEditStatusPage title="Error loading workflow">
        <SynErrorState title="Error loading workflow" message={error} />
      </BuilderEditStatusPage>
    )
  }

  // Use isLoading instead of isPending to distinguish initial load from refetch
  // isLoading = true only on first fetch, isPending = true on both initial and refetch
  if (isLoading) {
    return (
      <BuilderEditStatusPage title="Loading workflow">
        <SynLoadingState />
      </BuilderEditStatusPage>
    )
  }

  return (
    <ReactFlowProvider key={workflowId}>
      <BuilderContent
        workflow={workflowQuery.data}
        isNew={false}
        workflowId={workflowId}
        executionCopy={executionCopy}
        pendingCopyNavigation={!!executionIdParam}
        copyNavigationExecutionId={executionIdParam}
        initialViewVersion={initialViewVersion}
        routeStepId={routeStepId}
      />
    </ReactFlowProvider>
  )
}
