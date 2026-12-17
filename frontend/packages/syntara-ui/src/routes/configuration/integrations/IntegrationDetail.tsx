import {
  ActionGroup,
  Badge,
  Button,
  DescriptionList,
  Flex,
  FlexItem,
  LabelGroup,
  Skeleton,
  Stack,
  StackItem,
  Tab,
} from '@patternfly/react-core'
import { RhUiCheckCircleIcon, RhUiTrashIcon, RhUiWarningIcon } from '@patternfly/react-icons'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { Navigate, useParams, useRouterState } from '@tanstack/react-router'

import { AppRoute } from '../../../app/AppRoute'
import { breadcrumbsIntegrationDetail, breadcrumbsIntegrationDetailEarlyShell } from '../../../app/breadcrumbBuilders'
import { credentialsClient, integrationsClient } from '../../../client'
import { SynDetail } from '../../../components/details/SynDetail'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { IconLabel } from '../../../components/IconLabel'
import { SynLabel } from '../../../components/labels/SynLabel'
import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynPageHeader } from '../../../components/layout/SynPageHeader'
import { SynPanel } from '../../../components/layout/SynPanel'
import { SynErrorState } from '../../../components/states/SynErrorState'
import { useQueryState } from '../../../components/states/useQueryState'
import { SynDetailEditLink } from '../../../components/SynDetailEditLink'
import type { KebabAction } from '../../../components/SynKebabMenu'
import { SynKebabMenu } from '../../../components/SynKebabMenu'
import { SynLink } from '../../../components/SynLink'
import { SynPageTitle } from '../../../components/SynPageTitle'
import { DateCell } from '../../../components/table/DateCell'
import { SynUrlTabs } from '../../../components/tabs/SynUrlTabs'
import { useUrlTab } from '../../../hooks/useUrlTab'
import { getErrorStatus } from '../../../utils/apiErrors'
import { detachPromise } from '../../../utils/detachPromise'
import { useDocLink } from '../../../utils/docs/useDocLink'

import { ExecutionPlaneEnabledState } from './ExecutionPlaneEnabledState'
import styles from './IntegrationDetail.module.css'
import { IntegrationDialogs } from './IntegrationDialogs'
import { IntegrationEnabledSwitch } from './IntegrationEnabledSwitch'
import {
  getIntegrationCredentialLabel,
  getKafkaCredentialCompatibilityError,
  getKafkaTlsMode,
  INTEGRATION_TYPE_LABELS,
  PROVIDER_HINT_LABELS,
} from './integrationFilters'
import type { IntegrationRead } from './integrationTypes'
import {
  getIntegrationPaths,
  getBaseUrl,
  getEnabledResourceCount,
  getProviderHint,
  getResourceNoun,
  getTotalResourceCount,
  isExecutionPlaneInfrastructure,
  isLLMProvider,
} from './integrationUtils'
import { ResourcesTabContent } from './ResourcesTabContent'
import { SecuritySection } from './SecuritySection'
import { StatusLabel } from './StatusLabel'
import { useAllIntegrationTools } from './useAllIntegrationTools'
import { useIntegrationActions } from './useIntegrationActions'
import { useIntegrationModelsState } from './useIntegrationModelsState'
import { type IntegrationPermissions, useIntegrationPermissions } from './useIntegrationPermissions'
import { useItemSelection } from './useItemSelection'
import { useResourcesSave } from './useResourcesSave'

function IntegrationProjectsList({ integrationId }: Readonly<{ integrationId: string }>) {
  const { data, isPending } = integrationsClient.useQuery('get', '/integrations/{integration_id}/projects', {
    params: { path: { integration_id: integrationId } },
  })

  if (isPending) return <Skeleton width="200px" />

  const assignments = data?.resources ?? []
  if (assignments.length === 0) return <>—</>

  return (
    <LabelGroup numLabels={5}>
      {assignments.map((a) => (
        <SynLabel key={a.project_id}>{a.project_name}</SynLabel>
      ))}
    </LabelGroup>
  )
}

function KafkaTlsModeDetail({
  integration,
  credentialTypeId,
}: Readonly<{ integration: IntegrationRead; credentialTypeId?: string }>) {
  const credentialId = integration.management_credential_id
  const kafkaConfiguration =
    integration.integration_type === IntegrationTypeEnum.KAFKA ? integration.configuration : undefined
  const protocol = kafkaConfiguration?.security_protocol
  const { data: credentialTypes } = credentialsClient.useQuery('get', '/credential_types', undefined, {
    enabled: protocol === 'SSL' && Boolean(credentialTypeId),
  })
  const credentialType = credentialTypeId
    ? credentialTypes?.resources.find((type) => type.id === credentialTypeId)?.name
    : undefined
  const credentialError = getKafkaCredentialCompatibilityError(
    credentialType,
    protocol,
    kafkaConfiguration?.insecure_skip_tls_verify
  )
  const tlsMode =
    !credentialError && (!credentialId || credentialType) ? getKafkaTlsMode(protocol, credentialType) : undefined

  return <SynDetail label="TLS mode">{tlsMode}</SynDetail>
}

function IntegrationDetailsTab({
  integration,
  enabledResourceCount,
  credentialName,
  credentialEnabled,
  credentialTypeId,
}: Readonly<{
  integration: IntegrationRead
  enabledResourceCount: number
  credentialName: string | undefined
  credentialEnabled: boolean
  credentialTypeId: string | undefined
}>) {
  const credentialId = integration.management_credential_id
  const resourceNoun = getResourceNoun(integration)

  return (
    <Stack hasGutter className={styles.tabContent}>
      <StackItem>
        <DescriptionList isHorizontal>
          <SynDetail label={isLLMProvider(integration) ? 'Name' : 'Server name / ID'}>{integration.name}</SynDetail>
          <SynDetail label="Description">{integration.description}</SynDetail>
          <SynDetail label="Integration type">
            {INTEGRATION_TYPE_LABELS[integration.integration_type ?? ''] ?? integration.integration_type ?? ''}
          </SynDetail>
          <SynDetail label="Status">
            <StatusLabel
              status={integration.validation_status ?? 'unknown'}
              errorMessage={integration.validation_error}
            />
          </SynDetail>
          {isExecutionPlaneInfrastructure(integration) && (
            <SynDetail label="State">
              <ExecutionPlaneEnabledState enabled={integration.enabled} />
            </SynDetail>
          )}
          <SynDetail label="Last checked">
            <DateCell dateString={integration.last_validated_at} />
          </SynDetail>
          <SynDetail label="Scope">{integration.scope === 'project' ? 'Project' : 'Global'}</SynDetail>
          {integration.scope === 'project' && integration.id && (
            <SynDetail label="Assigned projects">
              <IntegrationProjectsList integrationId={integration.id} />
            </SynDetail>
          )}
          {isLLMProvider(integration) && (
            <SynDetail label="Provider type">
              {PROVIDER_HINT_LABELS[getProviderHint(integration)] ?? getProviderHint(integration)}
            </SynDetail>
          )}
          <SynDetail label={integration.integration_type === IntegrationTypeEnum.KAFKA ? 'Bootstrap servers' : 'URL'}>
            {getBaseUrl(integration) || '—'}
          </SynDetail>
          <SynDetail label={getIntegrationCredentialLabel(integration.integration_type)}>
            {!credentialId || !credentialName ? (
              <>None</>
            ) : (
              <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
                <FlexItem>
                  <SynLink to={AppRoute.Configuration.Credentials.Detail.replace(':credentialId', credentialId)}>
                    {credentialName}
                  </SynLink>
                </FlexItem>
                {!credentialEnabled && (
                  <FlexItem>
                    <SynLabel variant="outline" status="warning" icon={<RhUiWarningIcon />}>
                      Credential disabled
                    </SynLabel>
                  </FlexItem>
                )}
              </Flex>
            )}
          </SynDetail>
          <KafkaTlsModeDetail integration={integration} credentialTypeId={credentialTypeId} />
          {(isLLMProvider(integration) || integration.integration_type === IntegrationTypeEnum.MCP_SERVER) && (
            <SynDetail label={`Enabled ${resourceNoun}`}>{String(enabledResourceCount)}</SynDetail>
          )}
        </DescriptionList>
      </StackItem>
      <SecuritySection configuration={integration.configuration} />
    </Stack>
  )
}

function IntegrationToolbar({
  integration,
  kebabActions,
  onToggleEnabled,
  editTo,
  permissions,
}: Readonly<{
  integration: IntegrationRead
  kebabActions: KebabAction[]
  onToggleEnabled: () => void
  editTo: string
  permissions: IntegrationPermissions
}>) {
  return (
    <>
      {!isExecutionPlaneInfrastructure(integration) && (
        <IntegrationEnabledSwitch
          integration={integration}
          switchId="integration-enabled-toggle"
          canUpdate={permissions.canUpdate}
          isPermissionsLoading={permissions.isLoading}
          updateDeniedTooltip={permissions.tooltips.enable}
          onToggle={onToggleEnabled}
        />
      )}
      <DisabledWithTooltip isDisabled={!permissions.canUpdate} content={permissions.tooltips.update}>
        <SynDetailEditLink to={editTo} isAriaDisabled={!permissions.canUpdate}>
          Edit integration
        </SynDetailEditLink>
      </DisabledWithTooltip>
      <SynKebabMenu actions={kebabActions} aria-label="Integration actions" />
    </>
  )
}

function buildKebabActions(
  integration: IntegrationRead | undefined,
  validateDialog: { open: (item: IntegrationRead) => void },
  deleteDialog: { open: (item: IntegrationRead) => void },
  permissions: IntegrationPermissions
): KebabAction[] {
  const actions: KebabAction[] = [
    {
      key: 'validate',
      title: <IconLabel icon={<RhUiCheckCircleIcon />}>Validate integration</IconLabel>,
      isAriaDisabled: !permissions.canUpdate,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.validate },
      onClick: permissions.canUpdate
        ? () => {
            if (integration) validateDialog.open(integration)
          }
        : undefined,
    },
  ]

  if (integration && !isExecutionPlaneInfrastructure(integration)) {
    actions.push(
      { key: 'separator', isSeparator: true },
      {
        key: 'delete',
        title: <IconLabel icon={<RhUiTrashIcon />}>Delete integration</IconLabel>,
        isDanger: true,
        isAriaDisabled: !permissions.canDelete,
        tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
        onClick: permissions.canDelete ? () => deleteDialog.open(integration) : undefined,
      }
    )
  }

  return actions
}

function ResourcesFooter({
  isDirty,
  isSaving,
  onSave,
  saveLabel = 'Save tools',
}: Readonly<{ isDirty: boolean; isSaving: boolean; onSave: () => void; saveLabel?: string }>) {
  return (
    <ActionGroup>
      <Button variant="primary" onClick={isDirty ? onSave : undefined} isAriaDisabled={!isDirty} isLoading={isSaving}>
        {saveLabel}
      </Button>
    </ActionGroup>
  )
}

function getFooterState({
  isLLM,
  modelsState,
  toolsDirty,
  isToolsSaving,
  handleToolsSave,
}: {
  isLLM: boolean
  modelsState: ReturnType<typeof useIntegrationModelsState>
  toolsDirty: boolean
  isToolsSaving: boolean
  handleToolsSave: () => void
}) {
  if (isLLM) {
    return {
      isDirty: modelsState.isDirty,
      isSaving: modelsState.isSaving,
      onSave: modelsState.handleSave,
      saveLabel: 'Save models',
    }
  }
  return { isDirty: toolsDirty, isSaving: isToolsSaving, onSave: handleToolsSave, saveLabel: 'Save tools' }
}

function shouldShowResourcesFooter(
  isLLM: boolean,
  tools: ReturnType<typeof useAllIntegrationTools>['tools'],
  modelsState: ReturnType<typeof useIntegrationModelsState>
): boolean {
  if (isLLM) {
    if (modelsState.isLoading || modelsState.error) return false
    return modelsState.models.length > 0
  }
  return tools.length > 0
}

function hasResourcesTab(integration: IntegrationRead): boolean {
  return isLLMProvider(integration) || integration.integration_type === IntegrationTypeEnum.MCP_SERVER
}

type IntegrationDetailTab = 'details' | 'resources' | 'edit'

function renderResourcesFooter(
  activeTab: IntegrationDetailTab,
  showResourcesFooter: boolean,
  footerState: ReturnType<typeof getFooterState>
) {
  return activeTab === 'resources' && showResourcesFooter ? <ResourcesFooter {...footerState} /> : undefined
}

function useIntegrationDetailQuery(integrationId: string, isKafkaRoute: boolean) {
  const params = { path: { integration_id: integrationId } }
  const legacyQuery = integrationsClient.useQuery(
    'get',
    '/integrations/{integration_id}',
    { params },
    {
      enabled: !isKafkaRoute && Boolean(integrationId),
    }
  )
  // Generic integration links can reference Kafka, which has its own detail API.
  const tryKafka = !isKafkaRoute && getErrorStatus(legacyQuery.error) === 404
  const kafkaQuery = integrationsClient.useQuery(
    'get',
    '/kafka_integrations/{integration_id}',
    { params },
    {
      enabled: (isKafkaRoute || tryKafka) && Boolean(integrationId),
    }
  )
  return {
    query: isKafkaRoute || tryKafka ? kafkaQuery : legacyQuery,
    redirectToKafka: tryKafka && Boolean(kafkaQuery.data),
  }
}

export function IntegrationDetail() {
  const { integrationId }: { integrationId: string } = useParams({ strict: false })
  const isKafkaRoute = useRouterState({
    select: (state) => state.location.pathname.startsWith('/configuration/integrations/kafka/'),
  })
  const { detailPath, editPath } = getIntegrationPaths(isKafkaRoute, integrationId)
  const [activeTab] = useUrlTab<IntegrationDetailTab>(detailPath)
  const docLink = useDocLink('integrations')
  const permissions = useIntegrationPermissions()

  const { query, redirectToKafka } = useIntegrationDetailQuery(integrationId, isKafkaRoute)
  const integration = query.data

  const credentialQuery = credentialsClient.useQuery(
    'get',
    '/credentials/{credential_id}',
    { params: { path: { credential_id: integration?.management_credential_id ?? '' } } },
    { enabled: !!integration?.management_credential_id }
  )
  const {
    validateDialog,
    deleteDialog,
    disableDialog,
    handleValidate,
    handleDelete,
    handleToggleEnabled,
    handleDisable,
  } = useIntegrationActions(() => query.refetch())

  const kebabActions = buildKebabActions(integration, validateDialog, deleteDialog, permissions)

  const enabledResourceCount = integration ? getEnabledResourceCount(integration) : 0
  const isLLM = integration ? isLLMProvider(integration) : false

  // Tools state (MCP servers)
  const { tools, refetch: refetchTools } = useAllIntegrationTools(integrationId)
  const {
    enabledIds: enabledToolIds,
    enabledCount: toolEnabledCount,
    isDirty: toolsDirty,
    handleSelectItem: handleSelectTool,
    resetToServer: resetToolsToServer,
  } = useItemSelection(tools, tools)
  const { isSaving: isToolsSaving, handleSave: handleToolsSave } = useResourcesSave({
    integrationId,
    tools,
    enabledToolIds,
    isDirty: toolsDirty,
    resetToServer: resetToolsToServer,
    isActive: !isLLM,
  })

  // Models state (LLM providers)
  const modelsState = useIntegrationModelsState(integrationId, isLLM)

  const footerState = getFooterState({ isLLM, modelsState, toolsDirty, isToolsSaving, handleToolsSave })

  const queryState = useQueryState(query, {
    title: 'Error loading integration',
    onRetry: () => detachPromise(query.refetch()),
  })

  if (redirectToKafka) {
    return <Navigate to="/configuration/integrations/kafka/$integrationId" params={{ integrationId }} replace />
  }

  if (activeTab === 'edit') return null

  if (!integrationId) {
    return (
      <SynPage>
        <SynPageTitle segments={['Integration', 'Integrations']} />
        <SynPageHeader title="Error" breadcrumbs={breadcrumbsIntegrationDetailEarlyShell()} />
        <SynPageBody>
          <SynPanel isFullHeight>
            <SynErrorState title="Invalid integration" message="No integration ID provided" />
          </SynPanel>
        </SynPageBody>
      </SynPage>
    )
  }

  if (queryState) {
    return (
      <SynPage>
        <SynPageTitle segments={['Integration', 'Integrations']} />
        <SynPageHeader title="Integration" breadcrumbs={breadcrumbsIntegrationDetailEarlyShell()} />
        <SynPageBody>
          <SynPanel isFullHeight>{queryState}</SynPanel>
        </SynPageBody>
      </SynPage>
    )
  }

  if (!integration?.id) return null

  const showResourcesFooter = shouldShowResourcesFooter(isLLM, tools, modelsState)
  const footer = renderResourcesFooter(activeTab, showResourcesFooter, footerState)

  return (
    <SynPage>
      <SynPageTitle segments={[integration.name, 'Integrations']} />
      <SynPageHeader
        breadcrumbs={breadcrumbsIntegrationDetail(integration.name)}
        title={integration.name}
        docLink={docLink}
        toolbar={
          <IntegrationToolbar
            integration={integration}
            kebabActions={kebabActions}
            onToggleEnabled={() => handleToggleEnabled(integration)}
            editTo={editPath}
            permissions={permissions}
          />
        }
      />

      <SynPageBody>
        <SynPanel isFullHeight isScrollable footer={footer} className={styles.tabsFullHeight}>
          <SynUrlTabs
            basePath={detailPath}
            defaultTab="details"
            validTabs={hasResourcesTab(integration) ? ['details', 'resources'] : ['details']}
            aria-label="Integration details"
            guardUnsavedChanges
          >
            <Tab eventKey="details" title="Details">
              <IntegrationDetailsTab
                integration={integration}
                enabledResourceCount={enabledResourceCount}
                credentialName={credentialQuery.data?.name ?? undefined}
                credentialEnabled={credentialQuery.data?.enabled ?? true}
                credentialTypeId={credentialQuery.data?.credential_type_id}
              />
            </Tab>

            {hasResourcesTab(integration) && (
              <Tab
                eventKey="resources"
                title={
                  <>
                    Enabled resources{' '}
                    {getTotalResourceCount(integration) > 0 && <Badge isRead>{enabledResourceCount}</Badge>}
                  </>
                }
              >
                <ResourcesTabContent
                  integration={integration}
                  isLLM={isLLM}
                  modelsState={modelsState}
                  tools={tools}
                  enabledToolIds={enabledToolIds}
                  toolEnabledCount={toolEnabledCount}
                  handleSelectTool={handleSelectTool}
                  refetchTools={() => refetchTools()}
                  onRefreshed={async () => {
                    const result = await query.refetch()
                    return result.data
                  }}
                  canUpdate={permissions.canUpdate}
                  updateTooltip={permissions.tooltips.update}
                />
              </Tab>
            )}
          </SynUrlTabs>
        </SynPanel>
      </SynPageBody>

      <IntegrationDialogs
        validateDialog={validateDialog}
        deleteDialog={deleteDialog}
        disableDialog={disableDialog}
        onValidate={handleValidate}
        onDelete={handleDelete}
        onDisable={handleDisable}
      />
    </SynPage>
  )
}
