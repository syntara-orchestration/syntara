import {
  Checkbox,
  Content,
  ContentVariants,
  ExpandableSection,
  Form,
  FormGroup,
  HelperText,
  HelperTextItem,
  MenuToggle,
  type MenuToggleElement,
  SelectList,
  SelectOption,
  Title,
} from '@patternfly/react-core'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { type ReactElement, type ReactNode, type Ref, useCallback, useState } from 'react'
import { useFormContext, useWatch, type UseFormSetValue } from 'react-hook-form'

import { SynFormField } from '../../../../components/forms/SynFormField'
import { SynTextAreaField } from '../../../../components/forms/SynTextAreaField'
import { SynTextField } from '../../../../components/forms/SynTextField'
import { SynSelect } from '../../../../components/SynSelect'
import { CaCertificateField } from '../CaCertificateField'
import { integrationHelp } from '../integrationFieldHelp'
import { EXECUTION_PLANE_SINGLETON_HELP } from '../integrationFieldHelpText'
import { PROVIDERS_HIDING_BASE_URL, PROVIDERS_REQUIRING_BASE_URL } from '../integrationFilters'
import { KafkaSaslMechanismField } from '../kafkaSaslField'
import { KafkaTransportFields } from '../KafkaTransportFields'

import { ExecutionPlaneScopeField } from './ExecutionPlaneScopeField'
import { INTEGRATION_TYPE_OPTIONS, PROVIDER_HINT_OPTIONS, type IntegrationFormData } from './integrationFormSchema'
import { ScopeFields } from './ScopeFields'
import styles from './WizardSteps.module.css'

function ProviderHintMenuToggle({
  toggleRef,
  value,
  onClick,
  isExpanded,
}: Readonly<{
  toggleRef: Ref<MenuToggleElement>
  value: string
  onClick: () => void
  isExpanded: boolean
}>) {
  const label = PROVIDER_HINT_OPTIONS.find((opt) => opt.value === value)?.label ?? value
  return (
    <MenuToggle ref={toggleRef} onClick={onClick} isExpanded={isExpanded} isFullWidth>
      {label}
    </MenuToggle>
  )
}

function ProviderHintSelect({
  value,
  isOpen,
  onOpenChange,
  onSelect,
  renderToggle,
}: Readonly<{
  value: string | undefined
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (value: string) => void
  renderToggle: (toggleRef: Ref<MenuToggleElement>) => ReactNode
}>) {
  return (
    <SynSelect
      id="provider-hint"
      isOpen={isOpen}
      selected={value}
      onSelect={(_event, v) => {
        if (typeof v === 'string') onSelect(v)
      }}
      onOpenChange={onOpenChange}
      toggle={renderToggle}
      shouldFocusToggleOnSelect
    >
      <SelectList>
        {PROVIDER_HINT_OPTIONS.map((opt) => (
          <SelectOption key={opt.value} value={opt.value}>
            {opt.label}
          </SelectOption>
        ))}
      </SelectList>
    </SynSelect>
  )
}

function IntegrationTypeMenuToggle({
  toggleRef,
  value,
  onClick,
  isExpanded,
}: Readonly<{
  toggleRef: Ref<MenuToggleElement>
  value: string
  onClick: () => void
  isExpanded: boolean
}>) {
  const label = INTEGRATION_TYPE_OPTIONS.find((opt) => opt.value === value)?.label ?? value
  return (
    <MenuToggle ref={toggleRef} onClick={onClick} isExpanded={isExpanded} isFullWidth>
      {label}
    </MenuToggle>
  )
}

function IntegrationTypeSelect({
  value,
  isOpen,
  onOpenChange,
  onSelect,
  renderToggle,
  isOpenShiftDisabled,
  openShiftDisabledDescription,
}: Readonly<{
  value: string
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (value: string) => void
  renderToggle: (toggleRef: Ref<MenuToggleElement>) => ReactNode
  isOpenShiftDisabled: boolean
  /** Shown only when the option is disabled because an EP integration already exists. */
  openShiftDisabledDescription?: string
}>) {
  return (
    <SynSelect
      id="integration-type"
      isOpen={isOpen}
      selected={value}
      onSelect={(_event, v) => {
        if (typeof v === 'string') onSelect(v)
      }}
      onOpenChange={onOpenChange}
      toggle={renderToggle}
      shouldFocusToggleOnSelect
    >
      <SelectList>
        {INTEGRATION_TYPE_OPTIONS.map((opt) => {
          const isDisabled = opt.value === IntegrationTypeEnum.OPENSHIFT && isOpenShiftDisabled
          return (
            <SelectOption
              key={opt.value}
              value={opt.value}
              isDisabled={isDisabled}
              description={isDisabled ? openShiftDisabledDescription : undefined}
            >
              {opt.label}
            </SelectOption>
          )
        })}
      </SelectList>
    </SynSelect>
  )
}

function SecurityFields({
  allowHttpDescription = 'Permits unencrypted HTTP URLs for this integration',
  showAllowHttp = true,
}: Readonly<{ allowHttpDescription?: string; showAllowHttp?: boolean }>) {
  const [isExpanded, setIsExpanded] = useState(false)
  const skipTlsVerify = useWatch<IntegrationFormData, 'configuration.insecure_skip_tls_verify'>({
    name: 'configuration.insecure_skip_tls_verify',
  })

  return (
    <ExpandableSection
      toggleText="Security"
      isExpanded={isExpanded}
      onToggle={(_e, expanded) => setIsExpanded(expanded)}
      isIndented
    >
      <div className={styles.securityFields}>
        {showAllowHttp && (
          <SynFormField<IntegrationFormData, 'configuration.allow_http'>
            name="configuration.allow_http"
            label="Allow HTTP connections"
            fieldId="allow-http"
            hideFormGroupLabel
            hideFooter
          >
            {({ field }) => (
              <Checkbox
                id="allow-http"
                label="Allow HTTP connections"
                description={allowHttpDescription}
                isChecked={field.value}
                onChange={(_event, checked) => field.onChange(checked)}
              />
            )}
          </SynFormField>
        )}
        <SynFormField<IntegrationFormData, 'configuration.insecure_skip_tls_verify'>
          name="configuration.insecure_skip_tls_verify"
          label="Disable TLS certificate verification"
          fieldId="insecure-skip-tls-verify"
          hideFormGroupLabel
          hideFooter
        >
          {({ field }) => (
            <Checkbox
              id="insecure-skip-tls-verify"
              label="Disable TLS certificate verification"
              description="Skips validation of the server's TLS certificate on connections"
              isChecked={field.value}
              onChange={(_event, checked) => field.onChange(checked)}
              body={
                skipTlsVerify ? (
                  <HelperText>
                    <HelperTextItem variant="warning">
                      The server's TLS certificate will not be verified. Only enable in trusted networks.
                    </HelperTextItem>
                  </HelperText>
                ) : undefined
              }
            />
          )}
        </SynFormField>
        {!skipTlsVerify && (
          <CaCertificateField<IntegrationFormData, 'configuration.ca_certificate'>
            name="configuration.ca_certificate"
            fieldId="ca-certificate"
          />
        )}
      </div>
    </ExpandableSection>
  )
}

type IntegrationDetailsStepProps = Readonly<{
  setValue: UseFormSetValue<IntegrationFormData>
  onTypeChange: (newType: string) => void
  /** True when an Execution plane infrastructure integration already exists. */
  openShiftExists: boolean
  /** True while the singleton lookup is pending/failed, or when one already exists. */
  isOpenShiftUnavailable: boolean
}>

function getTypeConfig(
  integrationType: string,
  providerHint: string | undefined
): {
  nameLabel: string
  namePlaceholder: string
  nameLabelHelp: ReactElement
  showProviderHint: boolean
  hideBaseUrl: boolean
  showBootstrapServers: boolean
  requireBaseUrl: boolean
  baseUrlLabel: string
  baseUrlPlaceholder: string
  baseUrlLabelHelp: ReactElement
} {
  const isLLM = integrationType === IntegrationTypeEnum.LLM_PROVIDER
  const isAAP = integrationType === IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM
  const isOpenShift = integrationType === IntegrationTypeEnum.OPENSHIFT

  if (isLLM) {
    return {
      nameLabel: 'Name',
      namePlaceholder: 'Enter provider name',
      nameLabelHelp: integrationHelp.name,
      showProviderHint: true,
      hideBaseUrl: typeof providerHint === 'string' && PROVIDERS_HIDING_BASE_URL.has(providerHint),
      showBootstrapServers: false,
      requireBaseUrl: typeof providerHint === 'string' && PROVIDERS_REQUIRING_BASE_URL.has(providerHint),
      baseUrlLabel: 'API URL',
      baseUrlPlaceholder: 'https://api.example.com/v1',
      baseUrlLabelHelp: integrationHelp.apiUrl,
    }
  }

  if (integrationType === IntegrationTypeEnum.KAFKA) {
    return {
      nameLabel: 'Name',
      namePlaceholder: 'Enter cluster name',
      nameLabelHelp: integrationHelp.name,
      showProviderHint: false,
      hideBaseUrl: true,
      showBootstrapServers: true,
      requireBaseUrl: false,
      baseUrlLabel: '',
      baseUrlPlaceholder: '',
      baseUrlLabelHelp: integrationHelp.apiUrl,
    }
  }

  if (isOpenShift) {
    return {
      nameLabel: 'Connection name',
      namePlaceholder: 'ocp-us-east-prod',
      nameLabelHelp: integrationHelp.executionPlaneConnectionName,
      showProviderHint: false,
      hideBaseUrl: false,
      showBootstrapServers: false,
      requireBaseUrl: true,
      baseUrlLabel: 'API endpoint',
      baseUrlPlaceholder: 'https://api.your-cluster.example.com:6443',
      baseUrlLabelHelp: integrationHelp.executionPlaneApiEndpoint,
    }
  }

  return {
    nameLabel: 'Server name / ID',
    namePlaceholder: 'Enter server name / ID',
    nameLabelHelp: integrationHelp.serverName,
    showProviderHint: false,
    hideBaseUrl: false,
    showBootstrapServers: false,
    requireBaseUrl: true,
    baseUrlLabel: 'API URL',
    baseUrlPlaceholder: isAAP ? 'e.g. https://aap.example.com' : 'https://mcp-server.example.com/mcp',
    baseUrlLabelHelp: isAAP ? integrationHelp.aapUrl : integrationHelp.apiUrl,
  }
}

export function IntegrationDetailsStep({
  setValue,
  onTypeChange,
  openShiftExists,
  isOpenShiftUnavailable,
}: IntegrationDetailsStepProps) {
  const scope = useWatch<IntegrationFormData, 'scope'>({ name: 'scope' })
  const integrationType = useWatch<IntegrationFormData, 'integration_type'>({ name: 'integration_type' })
  const providerHint = useWatch<IntegrationFormData, 'configuration.provider_hint'>({
    name: 'configuration.provider_hint',
  })
  const { control } = useFormContext<IntegrationFormData>()
  const [isTypeOpen, setIsTypeOpen] = useState(false)
  const [isProviderOpen, setIsProviderOpen] = useState(false)

  const isOpenShift = integrationType === IntegrationTypeEnum.OPENSHIFT
  const kafkaProtocol =
    useWatch<IntegrationFormData, 'configuration.security_protocol'>({ name: 'configuration.security_protocol' }) ??
    'SASL_SSL'
  const isKafka = integrationType === IntegrationTypeEnum.KAFKA
  const typeConfig = getTypeConfig(integrationType, providerHint)

  const renderTypeToggle = useCallback(
    (toggleRef: Ref<MenuToggleElement>) => (
      <IntegrationTypeMenuToggle
        toggleRef={toggleRef}
        value={integrationType}
        onClick={() => setIsTypeOpen((prev) => !prev)}
        isExpanded={isTypeOpen}
      />
    ),
    [integrationType, isTypeOpen]
  )

  const renderProviderToggle = useCallback(
    (toggleRef: Ref<MenuToggleElement>) => (
      <ProviderHintMenuToggle
        toggleRef={toggleRef}
        value={String(providerHint ?? '')}
        onClick={() => setIsProviderOpen((prev) => !prev)}
        isExpanded={isProviderOpen}
      />
    ),
    [providerHint, isProviderOpen]
  )

  return (
    <>
      <Title headingLevel="h2" size="lg" className={styles.stepTitle}>
        Integration details
      </Title>
      <Content component={ContentVariants.p} className={styles.stepDescription}>
        Select an integration type and provide connection details.
      </Content>
      <Form className={styles.stepForm}>
        <SynFormField<IntegrationFormData, 'integration_type'>
          name="integration_type"
          label="Integration type"
          fieldId="integration-type"
          isRequired
          labelHelp={integrationHelp.integrationType}
        >
          {({ field }) => (
            <IntegrationTypeSelect
              value={field.value}
              isOpen={isTypeOpen}
              onOpenChange={setIsTypeOpen}
              isOpenShiftDisabled={isOpenShiftUnavailable}
              openShiftDisabledDescription={openShiftExists ? EXECUTION_PLANE_SINGLETON_HELP : undefined}
              onSelect={(value) => {
                const validType = INTEGRATION_TYPE_OPTIONS.find((opt) => opt.value === value)
                if (!validType) return
                if (validType.value === IntegrationTypeEnum.OPENSHIFT && isOpenShiftUnavailable) return
                onTypeChange(validType.value)
                setIsTypeOpen(false)
              }}
              renderToggle={renderTypeToggle}
            />
          )}
        </SynFormField>
        {isOpenShift && (
          <FormGroup label="Infrastructure type" fieldId="infrastructure-type">
            <Content id="infrastructure-type">OpenShift</Content>
          </FormGroup>
        )}
        <SynTextField<IntegrationFormData, 'name'>
          name="name"
          label={typeConfig.nameLabel}
          fieldId="name"
          placeholder={typeConfig.namePlaceholder}
          isRequired
          labelHelp={typeConfig.nameLabelHelp}
        />
        {!isOpenShift && (
          <SynTextField<IntegrationFormData, 'description'>
            name="description"
            label="Description"
            fieldId="description"
            placeholder="Enter description"
          />
        )}
        {typeConfig.showProviderHint && (
          <SynFormField<IntegrationFormData, 'configuration.provider_hint'>
            name="configuration.provider_hint"
            label="Provider type"
            fieldId="provider-hint"
            isRequired
            labelHelp={integrationHelp.providerType}
          >
            {({ field }) => (
              <ProviderHintSelect
                value={field.value}
                isOpen={isProviderOpen}
                onOpenChange={setIsProviderOpen}
                onSelect={(value) => {
                  const validProvider = PROVIDER_HINT_OPTIONS.find((opt) => opt.value === value)
                  if (!validProvider) return
                  field.onChange(validProvider.value)
                  setValue(
                    'configuration.base_url',
                    PROVIDERS_HIDING_BASE_URL.has(validProvider.value) ? undefined : ''
                  )
                  setIsProviderOpen(false)
                }}
                renderToggle={renderProviderToggle}
              />
            )}
          </SynFormField>
        )}
        {!typeConfig.hideBaseUrl && (
          <SynTextField<IntegrationFormData, 'configuration.base_url'>
            name="configuration.base_url"
            label={typeConfig.baseUrlLabel}
            fieldId="base-url"
            placeholder={typeConfig.baseUrlPlaceholder}
            isRequired={typeConfig.requireBaseUrl}
            labelHelp={typeConfig.baseUrlLabelHelp}
          />
        )}
        {typeConfig.showBootstrapServers && (
          <SynTextAreaField<IntegrationFormData, 'configuration.bootstrap_servers'>
            name="configuration.bootstrap_servers"
            label="Bootstrap servers"
            fieldId="bootstrap-servers"
            isRequired
            labelHelp={integrationHelp.kafkaBootstrapServers}
            placeholder={'broker.example.com:9093\nother.example.com:9092'}
            ariaLabel="Bootstrap servers"
            resizeOrientation="vertical"
            rows={4}
          />
        )}
        {typeConfig.showBootstrapServers && (
          <>
            <KafkaTransportFields
              control={control}
              protocolName="configuration.security_protocol"
              plaintextName="configuration.allow_plaintext"
              fieldId="security-protocol"
            />
            {kafkaProtocol === 'SASL_SSL' && (
              <KafkaSaslMechanismField control={control} name="configuration.sasl_mechanism" fieldId="sasl-mechanism" />
            )}
          </>
        )}

        {isOpenShift ? (
          <CaCertificateField<IntegrationFormData, 'configuration.ca_certificate'>
            name="configuration.ca_certificate"
            fieldId="ca-certificate"
            isRequired
          />
        ) : (
          (!isKafka || kafkaProtocol !== 'PLAINTEXT') && <SecurityFields showAllowHttp={!isKafka} />
        )}

        {isOpenShift ? (
          <ExecutionPlaneScopeField fieldId="integration-scope" />
        ) : (
          <ScopeFields<IntegrationFormData>
            scope={scope}
            scopeName="scope"
            projectIdsName="project_ids"
            idPrefix="integration"
            onScopeChange={(newScope) => {
              if (newScope === 'global') setValue('project_ids', [])
            }}
          />
        )}
      </Form>
    </>
  )
}
