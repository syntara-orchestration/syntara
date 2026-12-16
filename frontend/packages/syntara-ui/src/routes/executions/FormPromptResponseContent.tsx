import {
  ActionGroup,
  Alert,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Spinner,
  Stack,
  StackItem,
} from '@patternfly/react-core'
import type { FormsAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { formsClient } from '../../client'
import { SynCodeBlock } from '../../components/details/SynCodeBlock'
import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynEmptyStateAccessDenied } from '../../components/states/SynEmptyStateAccessDenied'
import { useQueryState } from '../../components/states/useQueryState'
import { SynButton } from '../../components/SynButton'
import { formDefinitionHasUnresolvedDynamicOptions } from '../../forms/formPromptDynamicOptions'
import { formFieldValueNames, orderValuesByFieldOrder } from '../../forms/orderFormValues'
import { invalidateAuthzCaches } from '../../hooks/invalidateAuthzCaches'
import { useMutationErrorHandler } from '../../hooks/useMutationErrorHandler'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { detachPromise } from '../../utils/detachPromise'
import { useExecutionStore } from '../workflows/stores/useExecutionStore'

import {
  canvasNodeIdFromPromptNodeId,
  lookupMapByPromptNodeId,
  resolveFormPromptWaitingStartedAt,
} from './formPrompt/formPromptNodeId'
import { FormPromptPendingResponseForm } from './formPrompt/FormPromptPendingResponseForm'
import { FormPromptRespondPanelFooterSlot } from './formPrompt/FormPromptRespondPanelFooter'
import { formPromptClosedStatusLabel, isFormPromptResponsePending } from './formPrompt/formPromptResponseState'
import { FormPromptUnresolvedDynamicOptionsAlert } from './formPrompt/FormPromptUnresolvedDynamicOptionsAlert'
import styles from './FormPromptResponseContent.module.css'
import { FormPromptWaitingDuration } from './FormPromptWaitingDuration'
import { useCanSubmitFormPrompt } from './hooks/useCanSubmitFormPrompt'
import { useFormPromptPermissions } from './hooks/useFormPromptPermissions'

type FormPromptRead = FormsAPI.components['schemas']['FormPromptRead']

function formPromptResponseFormId(formPromptId: string): string {
  return `form-prompt-response-${formPromptId}`
}

type FormPromptResponseContentProps = Readonly<{
  executionId: string
  formPromptId: string
  activityNameMap?: Map<string, string>
  onSubmitted?: () => void
}>

function isFormPromptRead(data: unknown): data is FormPromptRead {
  return typeof data === 'object' && data !== null && 'form_definition' in data
}

function resolvePromptStepLabel(prompt: FormPromptRead, activityNameMap?: Map<string, string>): string {
  return (
    lookupMapByPromptNodeId(activityNameMap, prompt.prompt_node_id) ??
    canvasNodeIdFromPromptNodeId(prompt.prompt_node_id) ??
    prompt.name
  )
}

function SubmittedDataReadOnly({
  data,
  definition,
}: Readonly<{ data: Record<string, unknown>; definition: FormPromptRead['form_definition'] }>) {
  const orderedData = orderValuesByFieldOrder(data, formFieldValueNames(definition))

  return (
    <DescriptionList isCompact isHorizontal>
      {Object.entries(orderedData).map(([key, value]) => (
        <DescriptionListGroup key={key}>
          <DescriptionListTerm>{key}</DescriptionListTerm>
          <DescriptionListDescription>
            {typeof value === 'string' ? value : <SynCodeBlock>{JSON.stringify(value, null, 2)}</SynCodeBlock>}
          </DescriptionListDescription>
        </DescriptionListGroup>
      ))}
    </DescriptionList>
  )
}

function getDisabledFieldTooltip(
  permissions: ReturnType<typeof useFormPromptPermissions>,
  canSubmitAsResponder: boolean
): string | undefined {
  if (permissions.canSubmit && canSubmitAsResponder) {
    return undefined
  }
  if (!permissions.canSubmit) {
    return permissions.tooltips.submit
  }

  return 'You are not configured as a responder for this form. Contact your Admin to request access.'
}

function getSubmitTooltip(
  permissions: ReturnType<typeof useFormPromptPermissions>,
  canSubmitAsResponder: boolean
): string | undefined {
  return getDisabledFieldTooltip(permissions, canSubmitAsResponder)
}

function FormPromptSummary({
  promptStepLabel,
  message,
  waitingStartedAt,
  isPending,
}: Readonly<{
  promptStepLabel: string
  message?: string | null
  waitingStartedAt?: string | null
  isPending: boolean
}>) {
  return (
    <DescriptionList>
      <DescriptionListGroup>
        <DescriptionListTerm>Prompt step</DescriptionListTerm>
        <DescriptionListDescription>{promptStepLabel}</DescriptionListDescription>
      </DescriptionListGroup>
      {isPending && waitingStartedAt ? (
        <DescriptionListGroup>
          <DescriptionListTerm>Waiting</DescriptionListTerm>
          <DescriptionListDescription>
            <FormPromptWaitingDuration waitingStartedAt={waitingStartedAt} isPending={isPending} />
          </DescriptionListDescription>
        </DescriptionListGroup>
      ) : null}
      {message ? (
        <DescriptionListGroup>
          <DescriptionListTerm>Message</DescriptionListTerm>
          <DescriptionListDescription className={styles.message}>{message}</DescriptionListDescription>
        </DescriptionListGroup>
      ) : null}
    </DescriptionList>
  )
}

function FormPromptResponseBody({
  prompt,
  activityNameMap,
  isPending,
  canSubmit,
  disabledFieldTooltip,
  submitTooltip,
  submitMutation,
  onSubmit,
}: Readonly<{
  prompt: FormPromptRead
  activityNameMap?: Map<string, string>
  isPending: boolean
  canSubmit: boolean
  disabledFieldTooltip: string | undefined
  submitTooltip: string | undefined
  submitMutation: { isPending: boolean }
  onSubmit: (responseData: Record<string, unknown>) => Promise<void>
}>) {
  const promptStepLabel = resolvePromptStepLabel(prompt, activityNameMap)
  const responseFormId = formPromptResponseFormId(prompt.id ?? 'form-prompt')
  const submitLabel = prompt.submit_label ?? 'Submit'
  const submitDisabled = !canSubmit || submitMutation.isPending
  const activityStates = useExecutionStore((state) => state.activityStates)
  const waitingStartedAt = resolveFormPromptWaitingStartedAt(prompt, activityStates)
  const hasUnresolvedDynamicOptions = formDefinitionHasUnresolvedDynamicOptions(prompt.form_definition)

  return (
    <Stack hasGutter className={styles.outerStack}>
      <StackItem isFilled className={styles.scrollableBody}>
        <Stack hasGutter>
          <StackItem>
            <FormPromptSummary
              promptStepLabel={promptStepLabel}
              message={prompt.message}
              waitingStartedAt={waitingStartedAt}
              isPending={isPending}
            />
          </StackItem>
          {isPending ? (
            <StackItem>
              {hasUnresolvedDynamicOptions ? <FormPromptUnresolvedDynamicOptionsAlert /> : null}
              <FormPromptPendingResponseForm
                responseFormId={responseFormId}
                definition={prompt.form_definition}
                submitLabel={submitLabel}
                isDisabled={submitMutation.isPending}
                isReadOnly={!canSubmit}
                disabledFieldTooltip={disabledFieldTooltip}
                onSubmit={onSubmit}
              />
            </StackItem>
          ) : null}
          {prompt.status === 'submitted' ? (
            <StackItem>
              <DescriptionList>
                <DescriptionListGroup>
                  <DescriptionListTerm>Submitted response</DescriptionListTerm>
                  <DescriptionListDescription>
                    {prompt.response_data && Object.keys(prompt.response_data).length > 0 ? (
                      <SubmittedDataReadOnly data={prompt.response_data} definition={prompt.form_definition} />
                    ) : (
                      'No response data was recorded for this submission.'
                    )}
                  </DescriptionListDescription>
                </DescriptionListGroup>
              </DescriptionList>
            </StackItem>
          ) : null}
          {!isPending && prompt.status !== 'submitted' ? (
            <StackItem>
              <Alert variant="info" isInline title="Form prompt closed">
                This prompt is no longer accepting responses ({formPromptClosedStatusLabel(prompt)}).
              </Alert>
            </StackItem>
          ) : null}
        </Stack>
      </StackItem>

      {isPending && canSubmit ? (
        <FormPromptRespondPanelFooterSlot>
          <ActionGroup>
            <DisabledWithTooltip isDisabled={submitDisabled} content={submitTooltip}>
              <SynButton
                type="submit"
                form={responseFormId}
                variant="primary"
                isDisabled={submitDisabled}
                isLoading={submitMutation.isPending}
              >
                {submitLabel}
              </SynButton>
            </DisabledWithTooltip>
          </ActionGroup>
        </FormPromptRespondPanelFooterSlot>
      ) : null}
    </Stack>
  )
}

function renderExecutionMismatchAlert() {
  return (
    <Alert variant="danger" isInline title="Form prompt unavailable">
      This form prompt belongs to a different workflow run.
    </Alert>
  )
}

function renderPermissionVerificationError(onRetry: () => void) {
  return (
    <Alert
      variant="danger"
      isInline
      title="Could not verify permissions"
      actionLinks={
        <SynButton variant="link" isInline onClick={onRetry}>
          Retry
        </SynButton>
      }
    >
      Authorization checks failed. Try again in a moment.
    </Alert>
  )
}

function FormPromptResponseReady({
  prompt,
  formPromptId,
  activityNameMap,
  permissions,
  canSubmitAsResponder,
  submitMutation,
  promptQuery,
  queryClient,
  onSubmitted,
  showSuccess,
  showAlert,
  handleMutationError,
}: Readonly<{
  prompt: FormPromptRead
  formPromptId: string
  activityNameMap?: Map<string, string>
  permissions: ReturnType<typeof useFormPromptPermissions>
  canSubmitAsResponder: boolean
  submitMutation: {
    isPending: boolean
    mutateAsync: (input: {
      params: { path: { form_prompt_id: string } }
      body: { response_data: Record<string, unknown> }
    }) => Promise<FormPromptRead>
  }
  promptQuery: { refetch: () => Promise<unknown> }
  queryClient: ReturnType<typeof useQueryClient>
  onSubmitted?: () => void
  showSuccess: ReturnType<typeof useAlerts>['showSuccess']
  showAlert: ReturnType<typeof useAlerts>['showAlert']
  handleMutationError: ReturnType<typeof useMutationErrorHandler>
}>) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!prompt.timeout_at) return undefined
    if (prompt.status !== 'pending') return undefined
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [prompt.status, prompt.timeout_at])

  const isPending = isFormPromptResponsePending(prompt, now)
  const canSubmit = permissions.canSubmit && canSubmitAsResponder && isPending
  const disabledFieldTooltip = getDisabledFieldTooltip(permissions, canSubmitAsResponder)
  const submitTooltip = getSubmitTooltip(permissions, canSubmitAsResponder)

  const handleSubmit = async (responseData: Record<string, unknown>) => {
    try {
      const submitted = await submitMutation.mutateAsync({
        params: { path: { form_prompt_id: formPromptId } },
        body: { response_data: responseData },
      })
      if (submitted.signal_delivery_error) {
        // The response is saved, but the workflow engine never received it. The error is only on
        // this response (later reads return null), so this alert is the operator's only notice.
        showAlert({
          variant: 'warning',
          title: 'Response saved, but the workflow did not resume',
          description:
            'Your response was recorded, but the workflow could not be signaled to continue. The execution is still waiting at this step. Contact an administrator, or cancel and rerun the execution.',
          autoDismiss: false,
        })
      } else {
        showSuccess({ title: 'Form submitted', description: prompt.success_message ?? 'Your response was recorded.' })
      }
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ['get', '/executions/{execution_id}'] }),
        queryClient.refetchQueries({ queryKey: ['get', '/form_prompts'] }),
        queryClient.refetchQueries({ queryKey: ['get', '/form_prompts/{form_prompt_id}'] }),
      ])
      await promptQuery.refetch()
      onSubmitted?.()
    } catch (error) {
      handleMutationError({ title: 'Failed to submit form' })(error)
    }
  }

  return (
    <FormPromptResponseBody
      prompt={prompt}
      activityNameMap={activityNameMap}
      isPending={isPending}
      canSubmit={canSubmit}
      disabledFieldTooltip={disabledFieldTooltip}
      submitTooltip={submitTooltip}
      submitMutation={submitMutation}
      onSubmit={handleSubmit}
    />
  )
}

export function FormPromptResponseContent({
  executionId,
  formPromptId,
  activityNameMap,
  onSubmitted,
}: FormPromptResponseContentProps) {
  const queryClient = useQueryClient()
  const { showSuccess, showAlert } = useAlerts()
  const submitMutation = formsClient.useMutation('post', '/form_prompts/{form_prompt_id}/submit')
  const handleMutationError = useMutationErrorHandler()

  const promptQuery = formsClient.useQuery(
    'get',
    '/form_prompts/{form_prompt_id}',
    {
      params: { path: { form_prompt_id: formPromptId } },
    },
    {
      refetchInterval: (query) => (query.state.data?.status === 'pending' ? 15_000 : false),
    }
  )

  const prompt = isFormPromptRead(promptQuery.data) ? promptQuery.data : undefined
  const promptExecutionMismatch =
    prompt !== undefined && prompt.execution_id.toLowerCase() !== executionId.toLowerCase()

  const permissions = useFormPromptPermissions(prompt?.project_id)
  const {
    canSubmit: canSubmitAsResponder,
    isLoading: isCheckingResponder,
    isError: isResponderCheckError,
    refetch: refetchResponderCheck,
  } = useCanSubmitFormPrompt(prompt)

  const queryState = useQueryState(promptQuery, {
    title: 'Error loading form prompt',
    onRetry: () => detachPromise(promptQuery.refetch()),
  })

  if (queryState) {
    return queryState
  }

  if (promptQuery.isLoading || !prompt) {
    return <Spinner aria-label="Loading form prompt" />
  }

  if (promptExecutionMismatch) {
    return renderExecutionMismatchAlert()
  }

  if (permissions.isChecking || isCheckingResponder) {
    return <Spinner aria-label="Checking permissions" />
  }

  if (permissions.isError || isResponderCheckError) {
    const retryAuthorizationChecks = () => {
      invalidateAuthzCaches(queryClient)
      detachPromise(Promise.all([promptQuery.refetch(), refetchResponderCheck()]).then(() => undefined))
    }
    return renderPermissionVerificationError(retryAuthorizationChecks)
  }

  if (!permissions.canRead) {
    return (
      <SynEmptyStateAccessDenied description="You do not have permission to view this form prompt. Contact your administrator to request access." />
    )
  }

  return (
    <FormPromptResponseReady
      prompt={prompt}
      formPromptId={formPromptId}
      activityNameMap={activityNameMap}
      permissions={permissions}
      canSubmitAsResponder={canSubmitAsResponder}
      submitMutation={submitMutation}
      promptQuery={promptQuery}
      queryClient={queryClient}
      onSubmitted={onSubmitted}
      showSuccess={showSuccess}
      showAlert={showAlert}
      handleMutationError={handleMutationError}
    />
  )
}
