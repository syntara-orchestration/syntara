import { Stack, StackItem, Switch } from '@patternfly/react-core'
import type { ReactNode } from 'react'
import { use, useEffect, useMemo, useRef, useState } from 'react'
import { FormProvider, useForm, useFormContext, useWatch, type UseFormSetValue } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import { useAAPBrowser, type AAPJobTemplate } from '../../../hooks/useAAPBrowser'
import { detachPromise } from '../../../utils/detachPromise'
import { AAPIntegrationSection } from '../components/AAPIntegrationSection'
import type { ExpandableCodeEditorHandle } from '../components/ExpandableCodeEditor'
import { StepEditorAutoSubmitContext, useRegisterAutoSubmit } from '../hooks/useStepEditorAutoSubmit'
import { resolveJobTemplateUseInputVariables } from '../utils/aapHelpers'
import { useIsVersionView } from '../VersionViewContext'

import { applyDefaultValues, sanitizeArrayField } from './aapFormHelpers'
import { aapJobTemplateSchema, type AAPJobTemplateFormData } from './aapJobTemplateSchema'
import { PromptOnLaunchFields } from './AAPPromptOnLaunchFields'
import { AAPResourcePickers } from './AAPResourcePickers'
import { ExpressionTextField } from './ExpressionTextField'
import { ActivityNameField } from './shared/ActivityNameField'
import { zodResolver } from './shared/formSchemaUtils'
import { stepHelp } from './shared/stepFieldHelp'
import { StepFormContainer } from './shared/StepFormContainer'
import stepFormStyles from './shared/stepFormStyles.module.css'
import { StepFormTabsLayout } from './shared/StepFormTabsLayout'
import { StepSettingsForm } from './shared/StepSettingsForm'

export type { AAPJobTemplateFormData } from './aapJobTemplateSchema'

type AAPStepFormProps = {
  onSubmit: (data: AAPJobTemplateFormData) => void
  onCancel?: () => void
  initialData?: Partial<AAPJobTemplateFormData>
  onHeaderContentChange?: (content: ReactNode | null) => void
  projectId?: string
}

type ResolveJobTemplateIdSync = {
  jobTemplates: readonly AAPJobTemplate[]
  selectJobTemplate: (id: number | undefined) => void
  organizationName: string | undefined
  jobTemplateName: string | undefined
  jobTemplateId: number | undefined
  setValue: UseFormSetValue<AAPJobTemplateFormData>
}

function useResolveJobTemplateIdFromName({
  jobTemplates,
  selectJobTemplate,
  organizationName,
  jobTemplateName,
  jobTemplateId,
  setValue,
}: ResolveJobTemplateIdSync) {
  useEffect(() => {
    if (!jobTemplateName) {
      if (jobTemplateId != null) {
        setValue('job_template_id', undefined)
      }
      return
    }

    const match = jobTemplates.find((t) => t.name === jobTemplateName)

    if (!match) {
      if (jobTemplateId != null) {
        setValue('job_template_id', undefined)
      }
      return
    }

    if (jobTemplateId === match.id) return

    setValue('job_template_id', match.id)
    selectJobTemplate(match.id)
  }, [jobTemplates, organizationName, jobTemplateName, jobTemplateId, setValue, selectJobTemplate])
}

function AAPFormFields({
  onHeaderContentChange,
  extraVarsEditorRef,
  initialData,
  selectedCredentialId,
  selectedIntegrationId,
  projectId,
}: Readonly<{
  onHeaderContentChange?: (content: ReactNode | null) => void
  extraVarsEditorRef: React.RefObject<ExpandableCodeEditorHandle | null>
  initialData?: Partial<AAPJobTemplateFormData>
  selectedCredentialId: string | undefined
  selectedIntegrationId: string | undefined
  projectId?: string
}>) {
  const isVersionView = useIsVersionView()
  const { control, setValue, getValues } = useFormContext<AAPJobTemplateFormData>()

  const expressionMode = Boolean(useWatch({ name: 'use_input_variables' }))

  const browser = useAAPBrowser(
    selectedCredentialId,
    {
      organization: initialData?.organization_name,
      jobTemplateId: initialData?.job_template_id,
    },
    undefined,
    selectedIntegrationId
  )

  const nameField = useMemo(
    () => <ActivityNameField control={control} fieldId="aap-name" ariaLabel="Name" />,
    [control]
  )

  const organizationName = useWatch({ control, name: 'organization_name' })
  const jobTemplateName = useWatch({ control, name: 'job_template_name' })
  const jobTemplateId = useWatch({ control, name: 'job_template_id' })

  // Imported workflows only carry organization_name/job_template_name; resolve id when the list loads
  // or when the user edits those names in expression mode (see aapHelpers portability rules).
  const { jobTemplates, selectJobTemplate } = browser
  useResolveJobTemplateIdFromName({
    jobTemplates,
    selectJobTemplate,
    organizationName,
    jobTemplateName,
    jobTemplateId,
    setValue,
  })

  useEffect(() => {
    onHeaderContentChange?.(nameField)
    return () => {
      onHeaderContentChange?.(null)
    }
  }, [nameField, onHeaderContentChange])

  // Pre-populate prompt-on-launch fields with defaults when template detail is loaded
  // This includes BOTH resource defaults (inventory, credentials, etc.) AND scalar defaults
  // (verbosity, job_type, forks, timeout, diff_mode, limit, tags, skip_tags, labels, extra_vars)
  // Track the last template ID to detect template switches and re-apply defaults
  // Initialize with the initial template ID to avoid overwriting saved values when editing
  const lastTemplateIdRef = useRef<number | undefined>(initialData?.job_template_id)

  useEffect(() => {
    const detail = browser.templateDetail
    if (!detail || browser.loadingTemplateDetail) return

    const templateChanged = lastTemplateIdRef.current !== detail.id
    lastTemplateIdRef.current = detail.id

    // applyDefaultValues calls applyResourceDefaults, applyScalarDefaults, applyExtraVarsDefaults, and applyLabelsDefaults
    applyDefaultValues(detail, templateChanged, getValues, setValue)
    // getValues is stable from react-hook-form, no need to include in deps
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browser.templateDetail, setValue])

  const parametersContent = (
    <Stack hasGutter>
      <StackItem>
        <SynFormField<AAPJobTemplateFormData, 'use_input_variables'>
          name="use_input_variables"
          label="Use input variables"
          labelHelp={stepHelp.aapUseExpressions}
          fieldId="aap-expression-mode"
          hideFooter
        >
          {({ field }) => (
            <Switch
              id="aap-expression-mode"
              aria-label="Use input variables"
              isChecked={Boolean(field.value)}
              onChange={(_e, checked) => field.onChange(checked)}
              isDisabled={isVersionView}
            />
          )}
        </SynFormField>
      </StackItem>

      <StackItem>
        <AAPIntegrationSection
          selectedIntegrationId={selectedIntegrationId}
          selectedCredentialId={selectedCredentialId}
          isDisabled={isVersionView}
          projectId={projectId}
        />
      </StackItem>

      <StackItem>
        <fieldset disabled={isVersionView} className={stepFormStyles.disabledFieldset}>
          <Stack hasGutter>
            {expressionMode ? (
              <>
                <StackItem>
                  <ExpressionTextField
                    name="organization_name"
                    id="aap-organization-expr"
                    label="Organization"
                    placeholder="org name or drag expression"
                    isRequired
                    labelHelp={stepHelp.aapOrganization}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="job_template_name"
                    id="aap-jobTemplate-expr"
                    label="Job template"
                    placeholder="template name or drag expression"
                    isRequired
                    labelHelp={stepHelp.aapJobTemplate}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="inventory_name"
                    id="aap-inventory-expr"
                    label="Inventory"
                    placeholder="inventory name or drag expression"
                    labelHelp={stepHelp.aapInventory}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="limit"
                    id="aap-limit-expr"
                    label="Limit"
                    placeholder="host pattern or drag expression"
                    labelHelp={stepHelp.aapLimit}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="tags"
                    id="aap-tags-expr"
                    label="Tags"
                    placeholder="tags or drag expression"
                    labelHelp={stepHelp.aapTags}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="skip_tags"
                    id="aap-skipTags-expr"
                    label="Skip tags"
                    placeholder="skip tags or drag expression"
                    labelHelp={stepHelp.aapSkipTags}
                  />
                </StackItem>
                <StackItem>
                  <ExpressionTextField
                    name="extra_vars"
                    id="aap-extraVars-expr"
                    label="Extra variables"
                    placeholder='{"key": "value"} or drag expression'
                    labelHelp={stepHelp.aapExtraVars}
                  />
                </StackItem>
              </>
            ) : (
              <>
                <AAPResourcePickers browser={browser} />

                <StackItem>
                  <PromptOnLaunchFields
                    extraVarsEditorRef={extraVarsEditorRef}
                    templateDetail={browser.templateDetail}
                    isLoadingDetail={browser.loadingTemplateDetail}
                    inventories={browser.inventories}
                    loadingInventories={browser.loadingInventories}
                    executionEnvironments={browser.executionEnvironments}
                    loadingExecutionEnvironments={browser.loadingExecutionEnvironments}
                    credentials={browser.credentials}
                    loadingCredentials={browser.loadingCredentials}
                    instanceGroups={browser.instanceGroups}
                    loadingInstanceGroups={browser.loadingInstanceGroups}
                    labels={browser.labels}
                    loadingLabels={browser.loadingLabels}
                    onSearchInventories={browser.searchInventories}
                    onSearchExecutionEnvironments={browser.searchExecutionEnvironments}
                    onSearchCredentials={browser.searchCredentials}
                    onSearchInstanceGroups={browser.searchInstanceGroups}
                    onSearchLabels={browser.searchLabels}
                  />
                </StackItem>
              </>
            )}
          </Stack>
        </fieldset>
      </StackItem>
    </Stack>
  )

  const settingsContent = <StepSettingsForm timeoutStepType="aap" />

  return <StepFormTabsLayout parametersContent={parametersContent} settingsContent={settingsContent} />
}

export function AAPJobTemplateForm(props: Readonly<AAPStepFormProps>) {
  const extraVarsEditorRef = useRef<ExpandableCodeEditorHandle | null>(null)
  const [, setSubmitValidationTick] = useState(0)

  const initialData = props.initialData
    ? {
        ...props.initialData,
        job_credentials: sanitizeArrayField(props.initialData.job_credentials),
        labels: Array.isArray(props.initialData.labels) ? props.initialData.labels : [],
      }
    : undefined

  const defaultValues: AAPJobTemplateFormData = {
    name: '',
    credential_id: undefined,
    integration_id: undefined,
    organization_name: '',
    job_template_name: '',
    job_template_id: undefined,
    inventory_name: '',
    extra_vars: '',
    limit: '',
    tags: '',
    skip_tags: '',
    verbosity: '',
    job_credentials: [],
    labels: [],
    job_type: '',
    diff_mode: false,
    settings: {},
    ...initialData,
    use_input_variables: resolveJobTemplateUseInputVariables(initialData ?? {}),
  }

  const methods = useForm<AAPJobTemplateFormData>({
    resolver: zodResolver(aapJobTemplateSchema, undefined, { mode: 'sync' }),
    defaultValues,
    mode: 'onChange',
    reValidateMode: 'onChange',
  })

  const selectedIntegrationId = useWatch({
    control: methods.control,
    name: 'integration_id',
  })

  const selectedCredentialId = useWatch({
    control: methods.control,
    name: 'credential_id',
  })

  const handleSubmit = (data: AAPJobTemplateFormData) => {
    const extra_vars = extraVarsEditorRef.current?.getValue() ?? data.extra_vars ?? ''
    props.onSubmit({ ...data, extra_vars })
  }

  const autoSubmitRef = use(StepEditorAutoSubmitContext)
  useRegisterAutoSubmit(autoSubmitRef, methods, handleSubmit)

  const onSubmitWithFlush = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const valueFromEditor = extraVarsEditorRef.current?.getValue() ?? methods.getValues('extra_vars') ?? ''
    methods.setValue('extra_vars', valueFromEditor)
    detachPromise(
      methods.trigger().then((valid) => {
        if (!valid && import.meta.env.DEV) {
          // eslint-disable-next-line no-console -- development-only debugging output
          console.error('[AAPStepForm] Validation failed:', methods.formState.errors)
        }
        setSubmitValidationTick((t) => t + 1)
        const extraVarsError = methods.getFieldState('extra_vars').error
        if (valid && !extraVarsError) {
          return methods.handleSubmit(handleSubmit)()
        }
        const errs = methods.formState.errors
        if (errs.organization_name) methods.setFocus('organization_name')
        else if (errs.job_template_name) methods.setFocus('job_template_name')
        else if (errs.extra_vars) extraVarsEditorRef.current?.focus()
      })
    )
  }

  return (
    <FormProvider {...methods}>
      <StepFormContainer formId="aap-job-template-form" onSubmit={onSubmitWithFlush}>
        <AAPFormFields
          onHeaderContentChange={props.onHeaderContentChange}
          extraVarsEditorRef={extraVarsEditorRef}
          initialData={props.initialData}
          selectedCredentialId={selectedCredentialId}
          selectedIntegrationId={selectedIntegrationId}
          projectId={props.projectId}
        />
      </StepFormContainer>
    </FormProvider>
  )
}
