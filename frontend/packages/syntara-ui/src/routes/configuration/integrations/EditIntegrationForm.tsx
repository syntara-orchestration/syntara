import {
  ActionGroup,
  Button,
  Content,
  ContentVariants,
  DescriptionList,
  Divider,
  Form,
  FormGroup,
  Title,
} from '@patternfly/react-core'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams, useRouterState } from '@tanstack/react-router'
import { useEffect, useMemo, useRef } from 'react'
import { useFormContext, useFormState, useWatch, type Control, type UseFormSetValue } from 'react-hook-form'

import { breadcrumbsIntegrationEdit } from '../../../app/breadcrumbBuilders'
import { integrationsClient } from '../../../client'
import { SynDetail } from '../../../components/details/SynDetail'
import { SynForm } from '../../../components/forms/SynForm'
import { SynFormCancelButton } from '../../../components/forms/SynFormCancelButton'
import { SynFormField } from '../../../components/forms/SynFormField'
import { SynTextAreaField } from '../../../components/forms/SynTextAreaField'
import { SynTextField } from '../../../components/forms/SynTextField'
import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynPageHeader } from '../../../components/layout/SynPageHeader'
import { SynPanel } from '../../../components/layout/SynPanel'
import { SynErrorState } from '../../../components/states/SynErrorState'
import { useQueryState } from '../../../components/states/useQueryState'
import { SynPageTitle } from '../../../components/SynPageTitle'
import { useDirtyFormGuard } from '../../../hooks/useDirtyFormGuard'
import { useSynForm } from '../../../hooks/useSynForm'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { detachPromise } from '../../../utils/detachPromise'
import { useDocLink } from '../../../utils/docs/useDocLink'
import { CredentialSelector } from '../../builder/components/CredentialSelector'

import styles from './EditIntegrationForm.module.css'
import type { EditIntegrationFormValues, IntegrationRead } from './editIntegrationFormSchema'
import { buildConfiguration, buildEditSchema, editIntegrationSchema } from './editIntegrationFormSchema'
import { EditKafkaFields } from './editKafkaFields'
import { editFormRequiresBaseUrl, shouldHideBaseUrl, usesServiceName } from './editKafkaForm'
import { EditSecurityFields } from './EditSecurityFields'
import { ScopeFields } from './form/ScopeFields'
import { integrationHelp } from './integrationFieldHelp'
import {
  getIntegrationCredentialLabel,
  getKafkaCredentialCompatibilityError,
  getKafkaCredentialTypes,
  getKafkaTlsMode,
  isIntegrationCredentialRequired,
  CREDENTIAL_TYPES_BY_INTEGRATION,
  INTEGRATION_TYPE_LABELS,
  PROVIDER_HINT_LABELS,
} from './integrationFilters'
import { getIntegrationPaths, getProviderHint, getStoredConfiguration, isLLMProvider } from './integrationUtils'
import { formatBootstrapServers } from './kafkaBootstrapServers'
import { DEFAULT_KAFKA_SASL_MECHANISM } from './kafkaSasl'
import { useEditTestConnection } from './useEditTestConnection'
import { useKafkaCredentialType } from './useKafkaCredentialType'
import { useProjectAssignmentSync } from './useProjectAssignmentSync'

const CREDENTIAL_DESCRIPTION: Record<string, string> = {
  [IntegrationTypeEnum.MCP_SERVER]:
    'This credential is used for tool discovery and connection status checks. MCP servers that do not require authentication can be configured without one.',
  [IntegrationTypeEnum.LLM_PROVIDER]:
    'This credential is used to verify the connection to this integration and perform periodic health checks. Workflow credentials are configured separately in the workflow builder.',
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]:
    'This credential is used to verify the connection to the Ansible Automation Platform. Workflow credentials are configured separately in the workflow builder.',
  [IntegrationTypeEnum.KAFKA]:
    'This credential is used for integration connection checks. Workflow credentials are configured separately in the workflow builder.',
}

function configurationFormFields(config: ReturnType<typeof getStoredConfiguration>) {
  return {
    base_url: config && 'base_url' in config ? String(config.base_url ?? '') : '',
    bootstrap_servers:
      config && 'bootstrap_servers' in config && Array.isArray(config.bootstrap_servers)
        ? formatBootstrapServers(config.bootstrap_servers)
        : '',
    security_protocol: config && 'security_protocol' in config ? (config.security_protocol ?? 'SASL_SSL') : 'SASL_SSL',
    allow_plaintext: config && 'allow_plaintext' in config ? Boolean(config.allow_plaintext) : false,
    sasl_mechanism:
      config && 'sasl_mechanism' in config && config.sasl_mechanism
        ? config.sasl_mechanism
        : DEFAULT_KAFKA_SASL_MECHANISM,
    insecure_skip_tls_verify:
      config && 'insecure_skip_tls_verify' in config ? Boolean(config.insecure_skip_tls_verify) : false,
    ca_certificate: config && 'ca_certificate' in config ? (config.ca_certificate ?? null) : null,
  }
}

function allowHttpForEdit(integration: IntegrationRead): boolean {
  if (integration.integration_type === IntegrationTypeEnum.KAFKA) return false
  const config = integration.configuration
  if (!config || !('allow_http' in config)) return false
  return Boolean(config.allow_http)
}

function useEditConnectionCredential(
  control: Control<EditIntegrationFormValues>,
  integrationType?: IntegrationRead['integration_type']
) {
  const credentialId = useWatch({ control, name: 'management_credential_id' })
  const protocol = useWatch({ control, name: 'security_protocol' })
  const skipTlsVerification = useWatch({ control, name: 'insecure_skip_tls_verify' })
  const isKafka = integrationType === IntegrationTypeEnum.KAFKA
  const credentialType = useKafkaCredentialType(isKafka ? credentialId : undefined)
  const credentialError = getKafkaCredentialCompatibilityError(credentialType, protocol, skipTlsVerification)
  const isCredentialRequired = isIntegrationCredentialRequired(integrationType ?? '', protocol)
  const tlsMode =
    isKafka && !credentialError && (!credentialId || credentialType)
      ? getKafkaTlsMode(protocol, credentialType)
      : undefined

  return {
    isKafka,
    protocol,
    credentialError,
    hasError: Boolean(credentialError),
    isCredentialRequired,
    missingRequiredCredential: isCredentialRequired && !credentialId,
    compatibleTypeNames: isKafka
      ? getKafkaCredentialTypes(protocol)
      : CREDENTIAL_TYPES_BY_INTEGRATION[integrationType ?? IntegrationTypeEnum.MCP_SERVER],
    tlsMode,
  }
}

type FormFieldsProps = Readonly<{
  integration: IntegrationRead
  scope: string
  connection: ReturnType<typeof useEditConnectionCredential>
  isTesting: boolean
  setValue: UseFormSetValue<EditIntegrationFormValues>
  onTestConnection: () => void
}>

function EditIntegrationFormFields({
  integration,
  scope,
  connection,
  isTesting,
  setValue,
  onTestConnection,
}: FormFieldsProps) {
  const { control } = useFormContext<EditIntegrationFormValues>()
  const { errors } = useFormState({ control })
  const { isKafka, protocol, isCredentialRequired, compatibleTypeNames, credentialError, tlsMode } = connection
  const isTestDisabled = connection.missingRequiredCredential || isTesting || connection.hasError
  const isAnsibleAutomationPlatform = integration.integration_type === IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM
  const isLLM = isLLMProvider(integration)
  const hideBaseUrl = shouldHideBaseUrl(integration)
  const nameUsesServiceLabel = usesServiceName(isLLM, integration.integration_type)

  const credentialDescription =
    CREDENTIAL_DESCRIPTION[integration.integration_type ?? ''] ?? CREDENTIAL_DESCRIPTION[IntegrationTypeEnum.MCP_SERVER]

  return (
    <>
      <Title headingLevel="h2" size="lg">
        Integration details
      </Title>

      <DescriptionList isCompact isHorizontal>
        <SynDetail label="Integration type">
          {INTEGRATION_TYPE_LABELS[integration.integration_type ?? ''] ?? integration.integration_type ?? ''}
        </SynDetail>
        {isLLM && (
          <SynDetail label="Provider type">
            {PROVIDER_HINT_LABELS[getProviderHint(integration)] ?? getProviderHint(integration)}
          </SynDetail>
        )}
      </DescriptionList>

      <SynTextField<EditIntegrationFormValues, 'name'>
        name="name"
        label={nameUsesServiceLabel ? 'Name' : 'Server name / ID'}
        fieldId="edit-name"
        isRequired
        labelHelp={nameUsesServiceLabel ? integrationHelp.name : integrationHelp.serverName}
      />

      <SynTextAreaField<EditIntegrationFormValues, 'description'>
        name="description"
        label="Description"
        fieldId="edit-description"
        resizeOrientation="vertical"
      />

      {!hideBaseUrl && (
        <SynTextField<EditIntegrationFormValues, 'base_url'>
          name="base_url"
          label="API URL"
          fieldId="edit-base-url"
          isRequired={!isLLM}
          labelHelp={isAnsibleAutomationPlatform ? integrationHelp.aapUrl : integrationHelp.apiUrl}
        />
      )}

      {isKafka && <EditKafkaFields control={control} errorMessage={errors.bootstrap_servers?.message} />}

      {(!isKafka || protocol !== 'PLAINTEXT') && <EditSecurityFields showAllowHttp={!isKafka} />}

      <ScopeFields<EditIntegrationFormValues>
        scope={scope}
        scopeName="scope"
        projectIdsName="project_ids"
        idPrefix="edit-integration"
        onScopeChange={(newScope) => {
          if (newScope === 'global') setValue('project_ids', [])
        }}
      />

      <Divider />

      <div>
        <Title headingLevel="h2" size="lg" className={styles.credentialHeading}>
          {getIntegrationCredentialLabel(integration.integration_type)}
        </Title>
        <Content component={ContentVariants.p} className={styles.credentialDescription}>
          {credentialDescription}
        </Content>
      </div>

      <SynFormField<EditIntegrationFormValues, 'management_credential_id'>
        name="management_credential_id"
        label="Health check credential"
        fieldId="edit-credential-select"
        isRequired={isCredentialRequired}
        labelHelp={integrationHelp.healthCheckCredential}
        hideFormGroupLabel
        hideFooter
      >
        {({ field }) => (
          <CredentialSelector
            value={field.value ?? undefined}
            onChange={(id) => setValue('management_credential_id', id ?? null)}
            compatibleTypeNames={compatibleTypeNames}
            label="Health check credential"
            fieldId="edit-credential-select"
            isRequired={isCredentialRequired}
            allowCreate
            placeholder="Select a credential"
            labelHelp={integrationHelp.healthCheckCredential}
            errorMessage={credentialError}
          />
        )}
      </SynFormField>
      {tlsMode && (
        <DescriptionList isCompact isHorizontal>
          <SynDetail label="TLS mode">{tlsMode}</SynDetail>
        </DescriptionList>
      )}

      <FormGroup fieldId="test-connection">
        <Button
          variant="secondary"
          onClick={isTestDisabled ? undefined : onTestConnection}
          isLoading={isTesting}
          isAriaDisabled={isTestDisabled}
        >
          Test connection
        </Button>
      </FormGroup>
    </>
  )
}

function EditFormFooter({
  isSaving,
  hasCredentialError,
  cancelTo,
}: Readonly<{ isSaving: boolean; hasCredentialError: boolean; cancelTo: string }>) {
  return (
    <ActionGroup>
      <Button
        variant="primary"
        type="submit"
        form="edit-integration-form"
        isLoading={isSaving}
        isAriaDisabled={isSaving || hasCredentialError}
      >
        Save integration
      </Button>
      <SynFormCancelButton to={cancelTo} isDisabled={isSaving} />
    </ActionGroup>
  )
}

function getIntegrationUpdateFields(values: EditIntegrationFormValues) {
  return {
    name: values.name,
    description: values.description || null,
    scope: values.scope,
    management_credential_id: values.management_credential_id,
  }
}

export function EditIntegrationForm() {
  const { integrationId }: { integrationId: string } = useParams({ strict: false })
  const isKafkaRoute = useRouterState({
    select: (state) => state.location.pathname.startsWith('/configuration/integrations/kafka/'),
  })
  const { resourcePath, detailPath } = getIntegrationPaths(isKafkaRoute, integrationId)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { showAlert } = useAlerts()
  const docLink = useDocLink('integrations')

  const query = integrationsClient.useQuery('get', resourcePath, {
    params: { path: { integration_id: integrationId ?? '' } },
  })
  const integration = query.data

  const assignmentsQuery = integrationsClient.useQuery(
    'get',
    '/integrations/{integration_id}/projects',
    { params: { path: { integration_id: integrationId ?? '' } } },
    { enabled: integration?.scope === 'project' }
  )
  const initialProjectIds = useMemo(
    () => assignmentsQuery.data?.resources?.map((a) => a.project_id) ?? [],
    [assignmentsQuery.data]
  )
  const initialProjectIdsRef = useRef<string[]>([])

  const { syncAssignments } = useProjectAssignmentSync()

  const breadcrumbs = breadcrumbsIntegrationEdit(integration?.name ?? 'Integration', detailPath)

  const schema = useMemo(() => {
    if (!integration) return editIntegrationSchema
    return buildEditSchema(editFormRequiresBaseUrl(integration))
  }, [integration])

  useEffect(() => {
    const projectIds = integration?.scope === 'project' ? initialProjectIds : []
    initialProjectIdsRef.current = projectIds
  }, [integration, initialProjectIds])

  const formValues = useMemo<EditIntegrationFormValues | undefined>(() => {
    if (!integration) return undefined
    const config = getStoredConfiguration(integration)
    const projectIds = integration.scope === 'project' ? initialProjectIds : []
    return {
      name: integration.name ?? '',
      description: integration.description ?? '',
      integration_type: integration.integration_type ?? IntegrationTypeEnum.MCP_SERVER,
      ...configurationFormFields(config),
      allow_http: allowHttpForEdit(integration),
      scope: (integration.scope as 'global' | 'project') ?? 'global',
      project_ids: projectIds,
      management_credential_id: integration.management_credential_id ?? null,
    }
  }, [integration, initialProjectIds])

  const form = useSynForm({
    schema,
    defaultValues: {
      name: '',
      description: '',
      integration_type: '',
      base_url: '',
      bootstrap_servers: '',
      sasl_mechanism: DEFAULT_KAFKA_SASL_MECHANISM,
      security_protocol: 'SASL_SSL',
      allow_plaintext: false,
      allow_http: false,
      insecure_skip_tls_verify: false,
      ca_certificate: null,
      scope: 'global',
      project_ids: [],
      management_credential_id: null,
    },
    values: formValues,
    resetOptions: { keepDirtyValues: true },
  })
  const {
    control,
    handleSubmit,
    handleError,
    setValue,
    getValues,
    reset,
    formState: { isDirty },
  } = form

  const scope = useWatch({ control, name: 'scope' })
  const connection = useEditConnectionCredential(control, integration?.integration_type)
  const goToDetail = () => detachPromise(navigate({ to: detailPath }))

  const { dismiss } = useDirtyFormGuard({
    isDirty,
    onDiscard: () => reset(),
    title: 'Discard unsaved changes?',
    body: 'You have unsaved changes to this integration. Your changes will be lost if you leave.',
  })

  const { mutateAsync: patchIntegration, isPending: isLegacySaving } = integrationsClient.useMutation(
    'patch',
    '/integrations/{integration_id}'
  )
  const { mutateAsync: patchKafkaIntegration, isPending: isKafkaSaving } = integrationsClient.useMutation(
    'patch',
    '/kafka_integrations/{integration_id}'
  )
  const isSaving = isLegacySaving || isKafkaSaving

  const { handleTestConnection, isTesting } = useEditTestConnection(integration, getValues)

  function onSubmit(values: EditIntegrationFormValues) {
    if (!integrationId || !integration || connection.hasError) return

    const integrationType = integration.integration_type ?? IntegrationTypeEnum.MCP_SERVER

    const configuration = buildConfiguration(
      integrationType,
      values,
      isLLMProvider(integration) ? getProviderHint(integration) : undefined
    )
    const common = getIntegrationUpdateFields(values)

    detachPromise(
      (async () => {
        try {
          const params = { path: { integration_id: integrationId } }
          if (configuration.integration_type === IntegrationTypeEnum.KAFKA) {
            await patchKafkaIntegration({ params, body: { ...common, configuration } })
          } else {
            await patchIntegration({ params, body: { ...common, configuration } })
          }
          await queryClient.invalidateQueries({ queryKey: ['get', resourcePath] })
          await queryClient.invalidateQueries({ queryKey: ['get', '/integrations/{integration_id}/projects'] })

          let variant: 'success' | 'warning' = 'success'
          let description = `"${values.name}" has been updated.`
          if (values.scope === 'project') {
            const { errors: syncErrors } = await syncAssignments(
              integrationId,
              initialProjectIdsRef.current,
              values.project_ids ?? []
            )
            if (syncErrors.length > 0) {
              variant = 'warning'
              description = `"${values.name}" was updated but some project assignments failed.`
            }
          }
          showAlert({
            title: `Integration updated${variant === 'warning' ? ' with warnings' : ''}`,
            description,
            variant,
            autoDismiss: true,
          })
          dismiss()
          goToDetail()
        } catch (error: unknown) {
          handleError({ title: 'Failed to update integration', context: `Integration "${values.name}"` })(error)
        }
      })()
    )
  }
  const queryState = useQueryState(query, {
    title: 'Error loading integration',
    onRetry: () => detachPromise(query.refetch()),
  })
  if (!integrationId || queryState) {
    return (
      <SynPage>
        <SynPageTitle segments={['Edit integration', 'Integrations']} />
        <SynPageHeader title="Edit integration" breadcrumbs={breadcrumbs} docLink={docLink} />
        <SynPageBody>
          <SynPanel isFullHeight>
            {queryState ?? <SynErrorState message="Missing integration ID" title="Error" />}
          </SynPanel>
        </SynPageBody>
      </SynPage>
    )
  }

  if (!integration || (integration.scope === 'project' && assignmentsQuery.isPending)) return null

  return (
    <SynPage>
      <SynPageTitle segments={['Edit integration', 'Integrations']} />
      <SynPageHeader title="Edit integration" breadcrumbs={breadcrumbs} docLink={docLink} />
      <SynPageBody>
        <SynPanel
          isFullHeight
          isScrollable
          panelMainBodyProps={{ className: styles.panelBody }}
          footer={<EditFormFooter isSaving={isSaving} hasCredentialError={connection.hasError} cancelTo={detailPath} />}
        >
          <Form
            id="edit-integration-form"
            className={styles.form}
            onSubmit={(e) => {
              e.preventDefault()
              detachPromise(handleSubmit(onSubmit)())
            }}
          >
            <SynForm form={form}>
              <EditIntegrationFormFields
                integration={integration}
                scope={scope}
                connection={connection}
                isTesting={isTesting}
                setValue={setValue}
                onTestConnection={handleTestConnection}
              />
            </SynForm>
          </Form>
        </SynPanel>
      </SynPageBody>
    </SynPage>
  )
}
