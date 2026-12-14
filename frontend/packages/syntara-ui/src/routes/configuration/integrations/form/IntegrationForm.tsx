import {
  ActionList,
  ActionListGroup,
  ActionListItem,
  Button,
  Wizard,
  WizardFooterWrapper,
  WizardStep,
  useWizardContext,
} from '@patternfly/react-core'
import type { IntegrationsAPI } from '@syntara/contracts'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { useCallback, useState } from 'react'
import { useWatch, type UseFormTrigger } from 'react-hook-form'

import { AppRoute } from '../../../../app/AppRoute'
import { breadcrumbsIntegrationConfigure } from '../../../../app/breadcrumbBuilders'
import { integrationsClient } from '../../../../client'
import { SynForm } from '../../../../components/forms/SynForm'
import { SynFormCancelButton } from '../../../../components/forms/SynFormCancelButton'
import { SynPage, SynPageBody } from '../../../../components/layout/SynPage'
import { SynPageHeader } from '../../../../components/layout/SynPageHeader'
import { SynPanel } from '../../../../components/layout/SynPanel'
import { SynPageTitle } from '../../../../components/SynPageTitle'
import { useDirtyFormGuard } from '../../../../hooks/useDirtyFormGuard'
import { useSynForm } from '../../../../hooks/useSynForm'
import { useAlerts } from '../../../../providers/alerts/AlertContext'
import { getErrorMessage } from '../../../../utils/apiErrors'
import { detachPromise } from '../../../../utils/detachPromise'
import { useDocLink } from '../../../../utils/docs/useDocLink'
import { CA_CERTIFICATE_REQUIRED_MESSAGE } from '../caCertificate'
import {
  getKafkaCredentialCompatibilityError,
  getKafkaTlsMode,
  isIntegrationCredentialRequired,
} from '../integrationFilters'
import { useKafkaCredentialType } from '../useKafkaCredentialType'

import { CredentialStep } from './CredentialStep'
import { EnableModelsWrapper } from './EnableModelsStep'
import { EnableToolsWrapper } from './EnableToolsStep'
import { IntegrationDetailsStep } from './IntegrationDetailsStep'
import {
  integrationFormSchema,
  getStep1Fields,
  getDefaultConfiguration,
  toApiConfiguration,
  type IntegrationFormData,
} from './integrationFormSchema'
import { useCreateIntegration } from './useCreateIntegration'
import { useOpenShiftIntegrationExists } from './useOpenShiftIntegrationExists'
import styles from './WizardSteps.module.css'

type DiscoverResult = IntegrationsAPI.components['schemas']['DiscoverResult']
type InitialModelSelection = IntegrationsAPI.components['schemas']['InitialModelSelection']

function discoveredDescription(count: number, singular: string): string {
  if (count === 0) return 'Successfully connected. The integration is reachable.'
  const noun = count === 1 ? singular : `${singular}s`
  return `Successfully connected. Discovered ${String(count)} ${noun}.`
}

type WizardNavFooterProps = Readonly<{
  trigger: UseFormTrigger<IntegrationFormData>
  onSubmit: () => void
  credentialId: string | null | undefined
  integrationTypeValue: string
  scopeValue: string
  isCredentialRequired: boolean
  hasCredentialError: boolean
  onDetailsStepValidated: () => void
}>

function getCredentialStepName(isOpenShift: boolean, integrationTypeValue: string): string {
  if (isOpenShift) return 'Authentication'
  if (integrationTypeValue === IntegrationTypeEnum.KAFKA) return 'Health check credential'
  return 'Connection credential'
}

function WizardNavFooter({
  trigger,
  onSubmit,
  credentialId,
  integrationTypeValue,
  scopeValue,
  isCredentialRequired,
  hasCredentialError,
  onDetailsStepValidated,
}: WizardNavFooterProps) {
  const { goToNextStep, goToPrevStep, activeStep } = useWizardContext()
  const isFirst = activeStep.index === 1
  const isSecond = activeStep.id === 'credential'
  const isLast =
    activeStep.id === 'enable-tools' ||
    activeStep.id === 'enable-models' ||
    (integrationTypeValue !== IntegrationTypeEnum.MCP_SERVER &&
      integrationTypeValue !== IntegrationTypeEnum.LLM_PROVIDER &&
      activeStep.id === 'credential')

  const handleNext = useCallback(async () => {
    if (isFirst) {
      const fields = getStep1Fields(integrationTypeValue, scopeValue)
      const valid = await trigger(fields as (keyof IntegrationFormData)[])
      if (valid) {
        onDetailsStepValidated()
        await goToNextStep()
      }
      return
    }
    await goToNextStep()
  }, [trigger, isFirst, goToNextStep, integrationTypeValue, scopeValue, onDetailsStepValidated])

  const isNextDisabled = isSecond && isCredentialRequired && !credentialId
  const isSaveDisabled = isSecond && ((isCredentialRequired && !credentialId) || hasCredentialError)

  return (
    <WizardFooterWrapper>
      <ActionList>
        <ActionListGroup>
          {!isFirst && (
            <ActionListItem>
              <Button variant="secondary" onClick={goToPrevStep}>
                Back
              </Button>
            </ActionListItem>
          )}
          <ActionListItem>
            {isLast ? (
              <Button variant="primary" onClick={isSaveDisabled ? undefined : onSubmit} isAriaDisabled={isSaveDisabled}>
                Save integration
              </Button>
            ) : (
              <Button
                variant="primary"
                onClick={isNextDisabled ? undefined : () => detachPromise(handleNext())}
                isAriaDisabled={isNextDisabled}
              >
                Next
              </Button>
            )}
          </ActionListItem>
        </ActionListGroup>
        <ActionListGroup>
          <ActionListItem>
            <SynFormCancelButton to={AppRoute.Configuration.Integrations.Root} />
          </ActionListItem>
        </ActionListGroup>
      </ActionList>
    </WizardFooterWrapper>
  )
}

function useDiscoverConnection(getValues: () => IntegrationFormData, integrationType: string) {
  const [testResult, setTestResult] = useState<DiscoverResult | null>(null)
  const [selectedToolNames, setSelectedToolNames] = useState<Set<string>>(new Set())
  const [selectedModels, setSelectedModels] = useState<Map<string, InitialModelSelection>>(new Map())

  const { mutate: testConnection, isPending: isTesting } = integrationsClient.useMutation(
    'post',
    integrationType === IntegrationTypeEnum.KAFKA ? '/kafka_integrations/discover' : '/integrations/discover'
  )
  const { showAlert } = useAlerts()

  const resetTestState = useCallback(() => {
    setTestResult(null)
    setSelectedToolNames(new Set())
    setSelectedModels(new Map())
  }, [])

  const handleDiscoverSuccess = useCallback(
    (result: DiscoverResult, isLLMType: boolean) => {
      setTestResult(result)
      if (!result.success) {
        showAlert({
          title: 'Connection failed',
          description: result.error ?? 'Unable to connect to the integration.',
          variant: 'danger',
          autoDismiss: true,
        })
        return
      }

      if (isLLMType) {
        const discoveredModels = result.discovered_models ?? []
        const modelMap = new Map<string, InitialModelSelection>()
        for (const model of discoveredModels) {
          modelMap.set(model.id, {
            model_id: model.id,
            name: model.name,
            description: model.description ?? null,
            enabled: true,
            is_default: false,
          })
        }
        setSelectedModels(modelMap)
        showAlert({
          title: 'Connection tested',
          description: discoveredDescription(discoveredModels.length, 'model'),
          variant: 'success',
          autoDismiss: true,
        })
      } else {
        setSelectedToolNames(new Set(result.discovered_tools?.map((t) => t.name) ?? []))
        showAlert({
          title: 'Connection tested',
          description: discoveredDescription(result.discovered_tools?.length ?? 0, 'tool'),
          variant: 'success',
          autoDismiss: true,
        })
      }
    },
    [showAlert]
  )

  const handleTestConnection = useCallback(() => {
    const values = getValues()
    const credId = values.management_credential_id
    if (
      !credId &&
      isIntegrationCredentialRequired(
        values.integration_type,
        'security_protocol' in values.configuration ? values.configuration.security_protocol : undefined
      )
    )
      return

    resetTestState()

    const isLLMType = values.integration_type === IntegrationTypeEnum.LLM_PROVIDER
    const configuration =
      values.integration_type === IntegrationTypeEnum.OPENSHIFT
        ? { ...values.configuration, ca_certificate: values.configuration.ca_certificate ?? '' }
        : toApiConfiguration(values.configuration)
    const body =
      configuration.integration_type === IntegrationTypeEnum.KAFKA
        ? { integration_type: IntegrationTypeEnum.KAFKA, configuration, credential_id: credId ?? undefined }
        : { integration_type: configuration.integration_type, configuration, credential_id: credId ?? undefined }
    testConnection(
      { body },
      {
        onSuccess: (result) => handleDiscoverSuccess(result, isLLMType),
        onError: (error: unknown) => {
          showAlert({
            title: 'Connection test failed',
            description: getErrorMessage(error),
            variant: 'danger',
            autoDismiss: true,
          })
        },
      }
    )
  }, [getValues, testConnection, showAlert, resetTestState, handleDiscoverSuccess])

  return {
    testResult,
    selectedToolNames,
    setSelectedToolNames,
    selectedModels,
    setSelectedModels,
    isTesting,
    resetTestState,
    handleTestConnection,
  }
}

const integrationFormDefaultValues: IntegrationFormData = {
  name: '',
  description: '',
  integration_type: IntegrationTypeEnum.MCP_SERVER,
  configuration: {
    integration_type: IntegrationTypeEnum.MCP_SERVER,
    base_url: '',
    allow_http: false,
    insecure_skip_tls_verify: false,
    ca_certificate: null,
  },
  management_credential_id: null,
  scope: 'global',
  project_ids: [],
}

export function IntegrationForm() {
  const docLink = useDocLink('configureIntegration')
  const form = useSynForm({
    schema: integrationFormSchema,
    mode: 'onChange',
    defaultValues: integrationFormDefaultValues,
  })
  const {
    control,
    handleSubmit,
    handleError,
    trigger,
    setValue,
    getValues,
    formState: { isDirty },
    reset,
  } = form

  const { dismiss } = useDirtyFormGuard({
    isDirty,
    onDiscard: () => reset(),
    title: 'Discard unsaved changes?',
    body: 'You have unsaved changes to this integration. Your changes will be lost if you leave.',
  })
  const createIntegration = useCreateIntegration({ handleError, onBeforeNavigate: dismiss })
  const credentialId = useWatch({ control, name: 'management_credential_id' })
  const integrationTypeValue = useWatch({ control, name: 'integration_type' })
  const scopeValue = useWatch({ control, name: 'scope' })

  const {
    testResult,
    selectedToolNames,
    setSelectedToolNames,
    selectedModels,
    setSelectedModels,
    isTesting,
    resetTestState,
    handleTestConnection,
  } = useDiscoverConnection(getValues, integrationTypeValue)

  const [isDetailsStepValid, setIsDetailsStepValid] = useState(false)
  const { showAlert } = useAlerts()
  const isLLM = integrationTypeValue === IntegrationTypeEnum.LLM_PROVIDER
  const protocol = useWatch({ control, name: 'configuration.security_protocol' })
  const skipTlsVerification = useWatch({ control, name: 'configuration.insecure_skip_tls_verify' })
  const isKafka = integrationTypeValue === IntegrationTypeEnum.KAFKA
  const credentialType = useKafkaCredentialType(isKafka ? credentialId : undefined)
  const credentialError = getKafkaCredentialCompatibilityError(
    credentialType,
    protocol,
    skipTlsVerification,
    'Go back to Integration details, open Security, and clear Disable TLS certificate verification to use an mTLS Client Identity.'
  )
  const tlsMode = isKafka && (!credentialId || credentialType) ? getKafkaTlsMode(protocol, credentialType) : undefined
  const isCredentialRequired = isIntegrationCredentialRequired(integrationTypeValue, protocol)
  const isOpenShift = integrationTypeValue === IntegrationTypeEnum.OPENSHIFT
  const { exists: openShiftExists, isUnavailable: isOpenShiftUnavailable } = useOpenShiftIntegrationExists()

  const onTypeChange = useCallback(
    (newType: string) => {
      setValue('configuration', getDefaultConfiguration(newType), { shouldValidate: false })
      setValue('integration_type', newType as IntegrationFormData['integration_type'])
      setValue('management_credential_id', null)
      if (newType === IntegrationTypeEnum.OPENSHIFT) {
        setValue('scope', 'global')
        setValue('project_ids', [])
      }
      resetTestState()
      setIsDetailsStepValid(false)
    },
    [setValue, resetTestState]
  )

  // If a singleton appears after the user already selected EP (e.g. race with another
  // create), clear the selection so a disabled menu option is not left as the value.
  // Adjust during render (not an effect) per React "adjusting state when props change".
  if (isOpenShift && openShiftExists) {
    onTypeChange(IntegrationTypeEnum.MCP_SERVER)
  }

  const onSubmit = handleSubmit(
    (formData) => {
      if (credentialError) return
      if (formData.integration_type === IntegrationTypeEnum.LLM_PROVIDER) {
        const discoveredModels = Array.from(selectedModels.values())
        createIntegration(formData, undefined, discoveredModels)
      } else {
        const discoveredTools = testResult?.discovered_tools?.map((tool) => ({
          name: tool.name,
          description: tool.description,
          enabled: selectedToolNames.has(tool.name),
          parameters: tool.parameters as
            { name: string; type?: string; description?: string; required?: boolean }[] | undefined,
        }))
        createIntegration(formData, discoveredTools)
      }
    },
    (errors) => {
      const messages: string[] = []
      if (errors.name) messages.push(errors.name.message ?? 'Name is invalid')
      if (errors.configuration && 'base_url' in errors.configuration && errors.configuration.base_url) {
        messages.push(errors.configuration.base_url.message ?? 'Base URL is invalid')
      }
      if (
        errors.configuration &&
        'bootstrap_servers' in errors.configuration &&
        errors.configuration.bootstrap_servers
      ) {
        messages.push(errors.configuration.bootstrap_servers.message ?? 'Bootstrap servers are invalid')
      }
      if (errors.configuration && 'ca_certificate' in errors.configuration && errors.configuration.ca_certificate) {
        messages.push(errors.configuration.ca_certificate.message ?? CA_CERTIFICATE_REQUIRED_MESSAGE)
      }
      if (messages.length > 0) {
        showAlert({
          title: 'Unable to save integration',
          description: messages.join('. '),
          variant: 'danger',
          autoDismiss: true,
        })
      }
    }
  )

  return (
    <SynPage>
      <SynPageTitle segments={['Configure integration', 'Integrations']} />
      <SynPageHeader title="Configure integration" breadcrumbs={breadcrumbsIntegrationConfigure()} docLink={docLink} />
      <SynPageBody>
        <SynPanel isFullHeight panelMainBodyProps={{ className: styles.wizardPanel }}>
          <SynForm form={form}>
            <Wizard
              isVisitRequired
              footer={
                <WizardNavFooter
                  trigger={trigger}
                  onSubmit={() => detachPromise(onSubmit())}
                  credentialId={credentialId}
                  integrationTypeValue={integrationTypeValue}
                  scopeValue={scopeValue}
                  isCredentialRequired={isCredentialRequired}
                  hasCredentialError={Boolean(credentialError)}
                  onDetailsStepValidated={() => setIsDetailsStepValid(true)}
                />
              }
            >
              <WizardStep name="Integration details" id="integration-details">
                <IntegrationDetailsStep
                  setValue={setValue}
                  onTypeChange={onTypeChange}
                  openShiftExists={openShiftExists}
                  isOpenShiftUnavailable={isOpenShiftUnavailable}
                />
              </WizardStep>

              <WizardStep
                name={getCredentialStepName(isOpenShift, integrationTypeValue)}
                id="credential"
                navItem={{ isDisabled: !isDetailsStepValid }}
              >
                <CredentialStep
                  setValue={setValue}
                  credentialId={credentialId}
                  integrationTypeValue={integrationTypeValue}
                  isTesting={isTesting}
                  credentialError={credentialError}
                  tlsMode={tlsMode}
                  onTestConnection={handleTestConnection}
                  onCredentialChange={resetTestState}
                />
              </WizardStep>

              <WizardStep
                name="Enable tools"
                id="enable-tools"
                isHidden={integrationTypeValue !== IntegrationTypeEnum.MCP_SERVER}
                isDisabled={isCredentialRequired && !credentialId}
              >
                <EnableToolsWrapper
                  testResult={testResult}
                  selectedNames={selectedToolNames}
                  onSelectionChange={setSelectedToolNames}
                  onTestConnection={handleTestConnection}
                  isTestDisabled={(isCredentialRequired && !credentialId) || isTesting}
                />
              </WizardStep>

              <WizardStep
                name="Enable models"
                id="enable-models"
                isHidden={!isLLM}
                isDisabled={isCredentialRequired && !credentialId}
              >
                <EnableModelsWrapper
                  testResult={testResult}
                  selectedModels={selectedModels}
                  onSelectionChange={setSelectedModels}
                  onTestConnection={handleTestConnection}
                  isTestDisabled={(isCredentialRequired && !credentialId) || isTesting}
                />
              </WizardStep>
            </Wizard>
          </SynForm>
        </SynPanel>
      </SynPageBody>
    </SynPage>
  )
}
