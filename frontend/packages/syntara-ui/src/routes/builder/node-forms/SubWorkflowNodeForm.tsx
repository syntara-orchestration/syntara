import { zodResolver } from '@hookform/resolvers/zod'
import { Alert, Button, Flex, FlexItem, Spinner, Stack, StackItem } from '@patternfly/react-core'
import { useCallback, use, useEffect, useMemo } from 'react'
import { Controller, FormProvider, useForm, useWatch, type UseFormReturn } from 'react-hook-form'
import { z } from 'zod'

import { useCanI } from '../../../hooks/useCanI'
import { useProjectStore } from '../../../stores/useProjectStore'
import { detachPromise } from '../../../utils/detachPromise'
import { NodeEditorAutoSubmitContext, useRegisterAutoSubmit } from '../hooks/useNodeEditorAutoSubmit'
import type { BaseNodeFormProps } from '../registry/NodeRegistry'
import { useIsVersionView } from '../VersionViewContext'

import { ChildWorkflowSelector } from './ChildWorkflowSelector'
import { InputMappingFields } from './InputMappingFields'
import {
  formatInputMappingJson,
  getInvocationInputFields,
  parseFreeformInputMapping,
  serializeInvocationInputMapping,
  type InvocationInputField,
} from './invocationSchemaUtils'
import { ActivityNameField } from './shared/ActivityNameField'
import { nodeHelp } from './shared/nodeFieldHelp'
import { NodeFormContainer } from './shared/NodeFormContainer'
import { NodeFormTabsLayout } from './shared/NodeFormTabsLayout'
import { nodeSettingsSchema } from './shared/nodeSettingsSchema'
import { SubWorkflowSettingsForm } from './SubWorkflowSettingsForm'
import {
  isInvocationSchemaForbidden,
  isInvocationSchemaNotFound,
  useChildWorkflowSelector,
  type InvocationTrigger,
} from './useChildWorkflowSelector'

const subWorkflowSettingsSchema = nodeSettingsSchema.omit({ retry_policy: true })

export type SubWorkflowFormData = {
  name: string
  workflow_id: string
  trigger_node_id: string
  input_mapping: Record<string, unknown>
  settings?: z.infer<typeof subWorkflowSettingsSchema>
}

type SubWorkflowFormValues = SubWorkflowFormData & {
  input_mapping_json: string
}

type WorkflowSelectorState = ReturnType<typeof useChildWorkflowSelector>
type SubWorkflowMethods = UseFormReturn<SubWorkflowFormValues>

const subWorkflowFormSchema = z.object({
  name: z.string().trim().min(1, 'Step name is required'),
  workflow_id: z.string(),
  trigger_node_id: z.string(),
  input_mapping: z.record(z.string(), z.unknown()),
  input_mapping_json: z.string(),
  settings: subWorkflowSettingsSchema.optional(),
})

function resolveSelectedTrigger(triggers: InvocationTrigger[], triggerNodeId: string): InvocationTrigger | undefined {
  if (triggerNodeId) return triggers.find((trigger) => trigger.trigger_node_id === triggerNodeId)
  return triggers.length === 1 ? triggers[0] : undefined
}

function normalizeProjectId(projectId: string | undefined): string | null {
  return projectId ?? null
}

function normalizeWorkflowId(workflowId: string): string | null {
  return workflowId || null
}

function ChildExecutionPermissionPreview({
  workflowId,
  projectId,
  projectName,
  isVersionView,
  selectedSchemaError,
  hasEligibleTrigger,
}: Readonly<{
  workflowId: string
  projectId: string | undefined
  projectName: string | null
  isVersionView: boolean
  selectedSchemaError: unknown
  hasEligibleTrigger: boolean | undefined
}>) {
  const isInvocationUnavailable =
    isInvocationSchemaForbidden(selectedSchemaError) ||
    isInvocationSchemaNotFound(selectedSchemaError) ||
    hasEligibleTrigger === false
  // The picker only offers same-project children, and runtime execution checks are project-scoped.
  const permission = useCanI('run', 'execution', {
    resourceProject: projectId,
    enabled: Boolean(workflowId && projectId && !isVersionView && !isInvocationUnavailable),
  })

  if (!workflowId || !projectId || isVersionView || isInvocationUnavailable || permission.allowed) {
    return null
  }
  if (permission.isError) {
    return (
      <StackItem>
        <Alert variant="warning" isInline title="Unable to verify execution permission">
          This permission preview is unavailable. Runtime authorization will still apply when the parent runs.{' '}
          {permission.refetch && (
            <Button
              variant="link"
              type="button"
              isDisabled={permission.isChecking || permission.isRefetching}
              onClick={() => detachPromise(permission.refetch?.())}
            >
              {permission.isChecking || permission.isRefetching ? 'Checking' : 'Retry'}
            </Button>
          )}
        </Alert>
      </StackItem>
    )
  }
  if (permission.isChecking || permission.isRefetching) return null

  return (
    <StackItem>
      <Alert
        variant="info"
        isInline
        title={
          projectName
            ? `You do not have permission to run workflows in the “${projectName}” project`
            : 'You do not have permission to run workflows in this project'
        }
      >
        You can still configure this step and save the parent workflow. The user or service account that runs the parent
        may have different permissions.
      </Alert>
    </StackItem>
  )
}

function getInvocationTriggers(invocation: WorkflowSelectorState): InvocationTrigger[] {
  return invocation.selectedSchema?.triggers ?? invocation.selectedOption?.triggers ?? []
}

function hasUnavailableTriggerSelection(
  invocation: WorkflowSelectorState,
  triggers: InvocationTrigger[],
  triggerNodeId: string
): boolean {
  return Boolean(
    triggerNodeId &&
    invocation.selectedSchema?.is_eligible &&
    triggers.length > 0 &&
    !triggers.some((trigger) => trigger.trigger_node_id === triggerNodeId)
  )
}

function hasExplicitEmptyInputSchema(trigger?: InvocationTrigger): boolean {
  const schema = trigger?.input_schema
  if (schema?.type !== 'object') return false

  const properties = schema.properties
  return (
    typeof properties === 'object' &&
    properties !== null &&
    !Array.isArray(properties) &&
    Object.keys(properties).length === 0 &&
    schema.additionalProperties === false
  )
}

function handleWorkflowSelection(methods: SubWorkflowMethods, workflowId: string | null, triggerNodeId: string) {
  methods.setValue('workflow_id', workflowId ?? '', { shouldDirty: true, shouldValidate: true })
  methods.setValue('trigger_node_id', triggerNodeId, { shouldDirty: true, shouldValidate: true })
  // Preserve input_mapping values - serializeInvocationInputMapping filters to current schema on submit
  methods.clearErrors(['workflow_id', 'trigger_node_id', 'input_mapping', 'input_mapping_json'])
}

function handleTriggerSelection(methods: SubWorkflowMethods, triggerNodeId: string) {
  methods.setValue('trigger_node_id', triggerNodeId, { shouldDirty: true, shouldValidate: true })
  // Preserve input_mapping values - serializeInvocationInputMapping filters to current schema on submit
  methods.clearErrors(['trigger_node_id', 'input_mapping', 'input_mapping_json'])
}

function submitSubWorkflowForm(
  values: SubWorkflowFormValues,
  context: {
    onSubmit: (data: SubWorkflowFormData) => void
    methods: SubWorkflowMethods
    selectedTrigger?: InvocationTrigger
    inputFields: InvocationInputField[]
  }
): boolean {
  // Persist the current configuration, including incomplete references and mappings. The
  // database-backed workflow validator reports missing configuration after the parent is saved.
  const { methods, selectedTrigger, inputFields, onSubmit } = context

  let inputMapping: Record<string, unknown>
  try {
    if (hasExplicitEmptyInputSchema(selectedTrigger)) {
      inputMapping = {}
    } else if (inputFields.length > 0) {
      inputMapping = serializeInvocationInputMapping(values.input_mapping, inputFields)
    } else {
      inputMapping = parseFreeformInputMapping(values.input_mapping_json)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid input mapping.'
    methods.setError(inputFields.length > 0 ? 'input_mapping' : 'input_mapping_json', {
      type: 'validation',
      message,
    })
    return false
  }

  onSubmit({
    name: values.name,
    workflow_id: values.workflow_id,
    trigger_node_id: values.trigger_node_id || selectedTrigger?.trigger_node_id || '',
    input_mapping: inputMapping,
    settings: values.settings,
  })
  return true
}

function WorkflowSelectionFields({
  methods,
  invocation,
  workflowId,
  triggerNodeId,
  hasTriggers,
  isTriggerUnavailable,
  isVersionView,
}: Readonly<{
  methods: SubWorkflowMethods
  invocation: WorkflowSelectorState
  workflowId: string
  triggerNodeId: string
  hasTriggers: boolean
  isTriggerUnavailable: boolean
  isVersionView: boolean
}>) {
  return (
    <Stack hasGutter>
      <StackItem>
        <Controller
          name="workflow_id"
          control={methods.control}
          render={({ field }) => (
            <ChildWorkflowSelector
              options={invocation.options}
              selectedOption={invocation.selectedOption}
              selectedWorkflowLabel={invocation.selectedWorkflowLabel}
              selectedWorkflowId={field.value || null}
              selectedTriggerNodeId={triggerNodeId}
              workflowError={methods.formState.errors.workflow_id?.message}
              triggerError={methods.formState.errors.trigger_node_id?.message}
              onWorkflowChange={(selectedWorkflowId, defaultTriggerId) =>
                handleWorkflowSelection(methods, selectedWorkflowId, defaultTriggerId)
              }
              onTriggerChange={(selectedTriggerId) => handleTriggerSelection(methods, selectedTriggerId)}
              setSearchTerm={invocation.setSearchTerm}
              isLoading={invocation.isLoading}
              hasNextPage={Boolean(invocation.hasNextPage)}
              isFetchingNextPage={invocation.isFetchingNextPage}
              onLoadMore={invocation.loadMoreWorkflows}
              hasError={invocation.hasError}
              errorMessage={invocation.errorMessage}
              errorVariant={invocation.errorVariant}
              onRetry={invocation.retryFailedLookups}
              hasProject={invocation.hasProject}
              labelHelp={nodeHelp.subworkflowWorkflow}
              triggerLabelHelp={nodeHelp.subworkflowTrigger}
              isRequired
              isDisabled={isVersionView}
            />
          )}
        />
      </StackItem>

      {workflowId && isInvocationSchemaForbidden(invocation.selectedSchemaError) && (
        <StackItem>
          <Alert variant="warning" isInline title="You do not have permission to read this child workflow.">
            <Button variant="link" type="button" onClick={() => invocation.retryFailedLookups(workflowId)}>
              Retry
            </Button>
          </Alert>
        </StackItem>
      )}
      {workflowId && isInvocationSchemaNotFound(invocation.selectedSchemaError) && (
        <StackItem>
          <Alert variant="warning" isInline title="This workflow has no published version available to invoke.">
            Publish the child workflow, then retry.{' '}
            <Button variant="link" type="button" onClick={() => invocation.retryFailedLookups(workflowId)}>
              Retry
            </Button>
          </Alert>
        </StackItem>
      )}
      {workflowId && invocation.selectedSchema && (!invocation.selectedSchema.is_eligible || !hasTriggers) && (
        <StackItem>
          <Alert variant="warning" isInline title="This workflow has no eligible Sub-workflow Trigger.">
            Add a Sub-workflow Trigger to the child workflow, publish it, then{' '}
            <Button variant="link" type="button" onClick={() => invocation.retryFailedLookups(workflowId)}>
              retry
            </Button>
            .
          </Alert>
        </StackItem>
      )}
      {workflowId && isTriggerUnavailable && (
        <StackItem>
          <Alert variant="warning" isInline title="The configured Sub-workflow Trigger is unavailable.">
            The child’s current published version no longer exposes the saved Sub-workflow Trigger.{' '}
            {isVersionView
              ? 'This saved version still references that trigger.'
              : 'Select an available trigger to update this step; the saved reference will not change automatically.'}
          </Alert>
        </StackItem>
      )}
      {workflowId && invocation.selectedSchemaQuery?.isPending && (
        <StackItem>
          <Spinner size="sm" aria-label="Loading child workflow inputs" />
        </StackItem>
      )}
    </Stack>
  )
}

function WorkflowInputMapping({
  methods,
  inputFields,
  sectionTitle,
  freeformJson,
  isDisabled,
}: Readonly<{
  methods: SubWorkflowMethods
  inputFields: InvocationInputField[]
  sectionTitle: string
  freeformJson: string
  isDisabled: boolean
}>) {
  return (
    <Controller
      name="input_mapping"
      control={methods.control}
      render={({ field, fieldState }) => (
        <InputMappingFields
          fields={inputFields}
          sectionTitle={sectionTitle}
          values={field.value}
          onChange={(value) => {
            field.onChange(value)
            methods.clearErrors('input_mapping')
          }}
          freeformJson={freeformJson}
          onFreeformJsonChange={(value) => {
            methods.setValue('input_mapping_json', value, { shouldDirty: true, shouldValidate: true })
            methods.clearErrors('input_mapping_json')
          }}
          isDisabled={isDisabled}
          labelHelp={nodeHelp.subworkflowInputMapping}
          error={fieldState.error?.message ?? methods.formState.errors.input_mapping_json?.message}
        />
      )}
    />
  )
}

function WorkflowInputMappingSection({
  canConfigure,
  hasNoDeclaredInputs,
  methods,
  inputFields,
  freeformJson,
  isDisabled,
}: Readonly<{
  canConfigure: boolean
  hasNoDeclaredInputs: boolean
  methods: SubWorkflowMethods
  inputFields: InvocationInputField[]
  freeformJson: string
  isDisabled: boolean
}>) {
  if (!canConfigure || hasNoDeclaredInputs) return null

  return (
    <StackItem>
      <WorkflowInputMapping
        methods={methods}
        inputFields={inputFields}
        sectionTitle="Inputs"
        freeformJson={freeformJson}
        isDisabled={isDisabled}
      />
    </StackItem>
  )
}

/** Configure a child workflow, its Subworkflow Trigger, and input mappings. */
export function SubWorkflowNodeForm({
  onSubmit,
  initialData,
  onHeaderContentChange,
  projectId,
}: BaseNodeFormProps<SubWorkflowFormData>) {
  const isVersionView = useIsVersionView()
  const methods = useForm<SubWorkflowFormValues>({
    resolver: zodResolver(subWorkflowFormSchema, undefined, { mode: 'sync' }),
    defaultValues: {
      name: initialData?.name ?? '',
      workflow_id: initialData?.workflow_id ?? '',
      trigger_node_id: initialData?.trigger_node_id ?? '',
      input_mapping: initialData?.input_mapping ?? {},
      input_mapping_json: formatInputMappingJson(initialData?.input_mapping),
      settings: initialData?.settings ?? {},
    },
  })

  const { control } = methods
  const workflowId = useWatch({ control, name: 'workflow_id' })
  const triggerNodeId = useWatch({ control, name: 'trigger_node_id' })
  const freeformJson = useWatch({ control, name: 'input_mapping_json' })
  const projectName = useProjectStore((state) =>
    state.selectedProjectId === projectId ? state.selectedProjectName : null
  )
  const invocation = useChildWorkflowSelector({
    projectId: normalizeProjectId(projectId),
    selectedWorkflowId: normalizeWorkflowId(workflowId),
  })
  const triggers = getInvocationTriggers(invocation)
  const selectedTrigger = resolveSelectedTrigger(triggers, triggerNodeId)
  const isTriggerUnavailable = hasUnavailableTriggerSelection(invocation, triggers, triggerNodeId)
  const hasNoDeclaredInputs = hasExplicitEmptyInputSchema(selectedTrigger)
  const canConfigureInputMapping =
    Boolean(workflowId) && invocation.selectedSchema?.is_eligible === true && selectedTrigger !== undefined
  const inputFields = useMemo(
    () => getInvocationInputFields(selectedTrigger?.input_schema),
    [selectedTrigger?.input_schema]
  )
  const autoSubmitRef = use(NodeEditorAutoSubmitContext)

  const submitForm = useCallback(
    (values: SubWorkflowFormValues) =>
      submitSubWorkflowForm(values, {
        onSubmit,
        methods,
        selectedTrigger,
        inputFields,
      }),
    [inputFields, methods, onSubmit, selectedTrigger]
  )
  useRegisterAutoSubmit(autoSubmitRef, methods, submitForm)

  const headerContent = useMemo(
    () => (
      <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
        <FlexItem>
          <ActivityNameField
            control={control}
            fieldId="sub-workflow-name"
            placeholder="Enter step name"
            ariaLabel="Name"
          />
        </FlexItem>
      </Flex>
    ),
    [control]
  )

  // Pass header content to parent for builder UI, clearing it on unmount or when
  // the content changes (single effect with cleanup, matching the other node forms).
  useEffect(() => {
    onHeaderContentChange?.(headerContent)
    return () => {
      onHeaderContentChange?.(null)
    }
  }, [headerContent, onHeaderContentChange])

  const parametersContent = (
    <Stack hasGutter>
      <StackItem>
        <WorkflowSelectionFields
          methods={methods}
          invocation={invocation}
          workflowId={workflowId}
          triggerNodeId={triggerNodeId}
          hasTriggers={triggers.length > 0}
          isTriggerUnavailable={isTriggerUnavailable}
          isVersionView={isVersionView}
        />
      </StackItem>
      <ChildExecutionPermissionPreview
        workflowId={workflowId}
        projectId={projectId}
        projectName={projectName}
        isVersionView={isVersionView}
        selectedSchemaError={invocation.selectedSchemaError}
        hasEligibleTrigger={
          invocation.selectedSchema ? invocation.selectedSchema.is_eligible && triggers.length > 0 : undefined
        }
      />
      <WorkflowInputMappingSection
        canConfigure={canConfigureInputMapping}
        hasNoDeclaredInputs={hasNoDeclaredInputs}
        methods={methods}
        inputFields={inputFields}
        freeformJson={freeformJson}
        isDisabled={isVersionView}
      />
    </Stack>
  )

  return (
    <FormProvider {...methods}>
      <NodeFormContainer formId="sub-workflow-node-form" onSubmit={methods.handleSubmit(submitForm)}>
        <NodeFormTabsLayout parametersContent={parametersContent} settingsContent={<SubWorkflowSettingsForm />} />
      </NodeFormContainer>
    </FormProvider>
  )
}
