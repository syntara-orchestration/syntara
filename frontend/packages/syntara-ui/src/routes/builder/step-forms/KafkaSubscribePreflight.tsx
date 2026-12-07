import { Alert, Button, Content, ContentVariants, Stack, StackItem } from '@patternfly/react-core'
import type { WorkflowAPI } from '@syntara/contracts'

import { workflowClient } from '../../../client'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { FieldHelpPopover } from '../../../components/FieldHelpPopover'
import { SynErrorState } from '../../../components/states/SynErrorState'
import { useMutationErrorHandler } from '../../../hooks/useMutationErrorHandler'
import { useBuilderPermissions } from '../useBuilderPermissions'

import type { KafkaSubscribeParameters } from './kafkaSubscribeMapping'

type PreflightResult = WorkflowAPI.components['schemas']['EventSubscriptionTestResponse']
type KafkaSubscribePreflightProps = Readonly<{
  workflowId?: string | null
  projectId?: string
  parameters?: KafkaSubscribeParameters
  isReadOnly: boolean
  isLoading?: boolean
}>

const MTLS_ERROR_GUIDANCE = new Map<string, string>([
  [
    'mtls_untrusted_ca',
    'The broker’s certificate authority could not be verified. Update the CA certificate in the Kafka integration to trust the broker’s certificate chain.',
  ],
  [
    'mtls_invalid_client_certificate',
    'The client certificate is invalid. Update the mTLS Client Identity credential with a valid PEM client certificate.',
  ],
  [
    'mtls_invalid_private_key',
    'The client private key is invalid. Update the mTLS Client Identity credential with a valid PEM private key.',
  ],
  [
    'mtls_wrong_passphrase',
    'The key passphrase could not open the private key. Update the key passphrase in the mTLS Client Identity credential, or clear it if the key is unprotected.',
  ],
  [
    'mtls_certificate_key_mismatch',
    'The private key does not match the client certificate. Update the mTLS Client Identity credential with a matching certificate and key.',
  ],
  [
    'mtls_hostname_mismatch',
    'The broker hostname does not match its certificate. Use broker hostnames that match the certificate in the Kafka integration’s bootstrap servers.',
  ],
  [
    'mtls_handshake_failed',
    'The mutual TLS connection could not be established. Check that the Kafka integration uses SSL and the broker trusts the client certificate chain.',
  ],
])

/** Keyed by configuration by its parent so pending or old results cannot describe new fields. */
export function KafkaSubscribePreflight({
  workflowId,
  projectId,
  parameters,
  isReadOnly,
  isLoading = false,
}: KafkaSubscribePreflightProps) {
  const permissions = useBuilderPermissions(!workflowId, false, projectId)
  const handleError = useMutationErrorHandler()
  const mutation = workflowClient.useMutation('post', '/workflows/{workflow_id}/event_subscriptions/test')
  const canTest = Boolean(
    workflowId && parameters && permissions.canEdit && !isReadOnly && !isLoading && !mutation.isPending
  )
  const testAccess = () => {
    if (!canTest || !workflowId || !parameters) return
    mutation.mutate(
      { params: { path: { workflow_id: workflowId } }, body: parameters },
      {
        onError: handleError({ title: 'Unable to test Kafka runtime access' }),
      }
    )
  }

  return (
    <Stack hasGutter>
      <StackItem>
        <DisabledWithTooltip isDisabled={!permissions.canEdit} content={permissions.tooltips.edit}>
          <Button variant="secondary" isAriaDisabled={!canTest} isLoading={mutation.isPending} onClick={testAccess}>
            Test runtime access
          </Button>
        </DisabledWithTooltip>
        <FieldHelpPopover
          headerContent="Test runtime access"
          helpText="This check does not consume messages or preview payloads. Integration health and runtime access are separate checks."
        />
      </StackItem>
      {!workflowId && (
        <StackItem>
          <Content component={ContentVariants.p}>Save the workflow before testing runtime access.</Content>
        </StackItem>
      )}
      {workflowId && !parameters && !isLoading && (
        <StackItem>
          <Content component={ContentVariants.p}>
            Select an available Kafka Integration, a compatible runtime credential, and one exact topic before testing.
            Payload schema is optional; if supplied, it must be valid.
          </Content>
        </StackItem>
      )}
      <StackItem aria-live="polite" aria-atomic>
        {mutation.isPending && <Content component={ContentVariants.p}>Checking runtime access…</Content>}
        {mutation.isError && (
          <SynErrorState title="Unable to test Kafka runtime access" message={mutation.error} onRetry={testAccess} />
        )}
        {mutation.data && <KafkaPreflightResult result={mutation.data} />}
      </StackItem>
    </Stack>
  )
}

function KafkaPreflightResult({ result }: Readonly<{ result: PreflightResult }>) {
  const errorCode = result.success ? undefined : result.error_code
  const guidance = errorCode ? MTLS_ERROR_GUIDANCE.get(errorCode) : undefined

  return (
    <Alert
      variant={result.success ? 'info' : 'warning'}
      isInline
      title={result.success ? 'Connection and topic metadata checked' : 'Runtime access check failed'}
      component="h4"
    >
      <Content>
        {guidance && <Content component={ContentVariants.p}>{guidance}</Content>}
        <Content component={ContentVariants.p}>
          Connection: {result.connection ?? 'unverified'}. Topic metadata: {result.topic_metadata ?? 'unverified'}.
        </Content>
        <Content component={ContentVariants.p}>
          Topic read permission: unverified. Consumer group access: unverified. A successful check does not prove
          permission to consume messages.
        </Content>
        {errorCode && <Content component={ContentVariants.small}>Error code: {errorCode}</Content>}
      </Content>
    </Alert>
  )
}
