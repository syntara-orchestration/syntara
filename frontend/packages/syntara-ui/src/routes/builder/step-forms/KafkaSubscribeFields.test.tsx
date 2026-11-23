import { IntegrationTypeEnum, TriggerTypeEnum, type IntegrationsAPI } from '@syntara/contracts'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { credentialsClient, integrationsFetchClient, workflowClient, workflowFetchClient } from '../../../client'
import { FormFieldError } from '../../../components/FormFieldError'
import { submitForm } from '../../../test/submit-form'
import type { CredentialSelectorProps } from '../components/CredentialSelector'
import { useAllCredentials } from '../components/useAllCredentials'
import { useBuilderPermissions } from '../useBuilderPermissions'
import { VersionViewContext } from '../VersionViewContext'

import { buildKafkaSubscribeTrigger } from './kafkaSubscribeMapping'
import { renderWithHeader } from './test-utils/renderWithHeader'
import type { TriggerFormData } from './triggerFormSchema'
import { TriggerStepForm } from './TriggerStepForm'

vi.mock('../../../providers/theme/useColorScheme', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }))

const mutate = vi.fn()
vi.mock('../../../client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../client')>()),
  integrationsFetchClient: { GET: vi.fn() },
  workflowFetchClient: { GET: vi.fn() },
  workflowClient: { useMutation: vi.fn() },
  credentialsClient: { useQuery: vi.fn() },
}))
vi.mock('../../configuration/integrations/useIntegrationPermissions', () => ({
  useIntegrationPermissions: () => ({ canCreate: true }),
}))
vi.mock('../components/useAllCredentials', () => ({ useAllCredentials: vi.fn() }))
vi.mock('../../configuration/credentials/useCredentialPermissions', () => ({
  useCredentialPermissions: () => ({ canCreate: true }),
}))
vi.mock('../useBuilderPermissions', () => ({ useBuilderPermissions: vi.fn() }))
vi.mock('../../../hooks/useMutationErrorHandler', () => ({ useMutationErrorHandler: () => () => vi.fn() }))
vi.mock('../components/CredentialSelector', () => ({
  CredentialSelector: ({ value, onChange, isDisabled, label, isRequired, errorMessage }: CredentialSelectorProps) => (
    <>
      <input
        aria-label={label}
        aria-required={isRequired}
        aria-invalid={Boolean(errorMessage)}
        aria-describedby={errorMessage ? 'runtime-credential-error' : undefined}
        value={value ?? ''}
        disabled={isDisabled}
        onChange={(event) => onChange(event.target.value)}
      />
      <FormFieldError id="runtime-credential-error" message={errorMessage} />
    </>
  ),
}))

const integrationId = '11111111-1111-4111-8111-111111111111'
const secondId = '33333333-3333-4333-8333-333333333333'
const credentialId = '22222222-2222-4222-8222-222222222222'
const initialData = {
  triggerType: TriggerTypeEnum.EVENT_SUBSCRIBE,
  integrationId,
  runtimeCredentialId: credentialId,
  topic: 'orders.created',
}
const integration: IntegrationsAPI.components['schemas']['KafkaIntegrationRead'] = {
  id: integrationId,
  name: 'Orders Kafka',
  integration_type: IntegrationTypeEnum.KAFKA,
  enabled: true,
  validation_status: 'available',
  configuration: { integration_type: IntegrationTypeEnum.KAFKA, bootstrap_servers: ['kafka.example.com:9093'] },
}

function setupMutation(overrides = {}) {
  vi.mocked(workflowClient.useMutation).mockReturnValue({
    mutate,
    isPending: false,
    isError: false,
    data: undefined,
    ...overrides,
  })
}

function renderKafka(onSubmit = vi.fn(), workflowId: string | null = 'workflow-1') {
  return renderWithHeader(
    <TriggerStepForm initialData={initialData} onSubmit={onSubmit} workflowId={workflowId} projectId="project-1" />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
    data: { resources: [integration] },
    response: new Response(),
  })
  vi.mocked(useBuilderPermissions).mockReturnValue({
    canEdit: true,
    tooltips: { edit: 'Edit permission required' },
  } as never)
  vi.mocked(useAllCredentials).mockReturnValue({
    credentials: [
      { id: credentialId, project_id: 'project-1', name: 'Runtime', credential_type_id: 'kafka-type', enabled: true },
    ],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  })
  vi.mocked(credentialsClient.useQuery).mockReturnValue({
    data: { resources: [{ id: 'kafka-type', name: 'Kafka' }] },
    isPending: false,
    isError: false,
  })
  setupMutation()
})

describe('Kafka Subscribe form', () => {
  it.each(['established-custom', 'stale-draft', null, 'invalid group'])(
    'preserves the established custom group when updating a draft containing %s',
    async (kafkaGroupId) => {
      const source = {
        trigger_node_id: 'subscribe',
        source_id: 'source-1',
        generation: 1,
        configuration_revision: 1,
        group_id_is_generated: false,
        integration_id: integrationId,
        topic: initialData.topic,
        group_id: 'established-custom',
      }
      vi.mocked(workflowFetchClient.GET).mockResolvedValue({
        data: { kafka_subscription_sources: [source] },
        response: new Response(),
      })
      const onSubmit = vi.fn()
      renderWithHeader(
        <TriggerStepForm
          initialData={{ ...initialData, kafkaGroupId }}
          kafkaTriggerId="subscribe"
          workflowId="workflow-1"
          onSubmit={onSubmit}
        />
      )
      const group = await screen.findByRole('group', { name: 'Consumer group ID' })
      expect(group).toHaveTextContent('established-custom')
      expect(screen.queryByRole('textbox', { name: 'Consumer group ID' })).not.toBeInTheDocument()
      await submitForm()
      await waitFor(() =>
        expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ kafkaGroupId: 'established-custom' }))
      )
      expect(workflowFetchClient.GET).toHaveBeenCalledTimes(2)
    }
  )

  it.each([undefined, null, 'stale-custom'])('serializes automatic mode after Update from %s', async (kafkaGroupId) => {
    vi.mocked(workflowFetchClient.GET).mockResolvedValue({
      data: {
        kafka_subscription_sources: [
          {
            trigger_node_id: 'subscribe',
            source_id: 'source-1',
            generation: 1,
            configuration_revision: 1,
            integration_id: integrationId,
            topic: initialData.topic,
            group_id: 'syntara.runtime-id',
            group_id_is_generated: true,
          },
        ],
      },
      response: new Response(),
    })
    const onSubmit = vi.fn<(data: TriggerFormData) => void>()
    renderWithHeader(
      <TriggerNodeForm
        initialData={{ ...initialData, kafkaGroupId }}
        kafkaTriggerId="subscribe"
        workflowId="workflow-1"
        onSubmit={onSubmit}
      />
    )
    const group = await screen.findByRole('group', { name: 'Consumer group ID' })
    expect(group).toHaveTextContent('syntara.runtime-id')
    await submitForm()
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    const previous = buildKafkaSubscribeTrigger('subscribe', 'Orders', { ...initialData, kafkaGroupId })
    const submitted = onSubmit.mock.calls[0]?.[0]
    expect(submitted).toBeDefined()
    if (!submitted) throw new Error('Trigger was not submitted')
    const serialized = buildKafkaSubscribeTrigger('subscribe', 'Orders', submitted, previous)
    if (kafkaGroupId === undefined) expect(serialized.parameters).not.toHaveProperty('group_id')
    else expect(serialized.parameters.group_id).toBeNull()
  })

  it('preserves the raw draft when the publication changes to a replacement before Update', async () => {
    const source = {
      trigger_node_id: 'subscribe',
      source_id: 'source-1',
      generation: 1,
      configuration_revision: 1,
      group_id_is_generated: false,
      integration_id: integrationId,
      topic: initialData.topic,
      group_id: 'established-custom',
    }
    vi.mocked(workflowFetchClient.GET)
      .mockResolvedValueOnce({ data: { kafka_subscription_sources: [source] }, response: new Response() })
      .mockResolvedValue({
        data: {
          kafka_subscription_sources: [{ ...source, source_id: 'replacement-source', topic: 'another-session-topic' }],
        },
        response: new Response(),
      })
    const onSubmit = vi.fn()
    renderWithHeader(
      <TriggerStepForm
        initialData={{ ...initialData, kafkaGroupId: 'replacement-group' }}
        kafkaTriggerId="subscribe"
        workflowId="workflow-1"
        onSubmit={onSubmit}
      />
    )
    expect(await screen.findByRole('group', { name: 'Consumer group ID' })).toHaveTextContent('established-custom')
    await submitForm()
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ kafkaGroupId: 'replacement-group' }))
    )
  })

  it('does not apply an update after its trigger editor is closed during the source lookup', async () => {
    const metadata = {
      data: {
        kafka_subscription_sources: [
          {
            trigger_node_id: 'subscribe',
            source_id: 'source-1',
            generation: 1,
            configuration_revision: 1,
            group_id_is_generated: false,
            integration_id: integrationId,
            topic: initialData.topic,
            group_id: 'established-custom',
          },
        ],
      },
      response: new Response(),
    }
    vi.mocked(workflowFetchClient.GET).mockResolvedValue(metadata)
    const onSubmit = vi.fn()
    const { unmount } = renderWithHeader(
      <TriggerStepForm
        initialData={{ ...initialData, kafkaGroupId: 'draft-B' }}
        kafkaTriggerId="subscribe"
        workflowId="workflow-1"
        onSubmit={onSubmit}
      />
    )
    expect(await screen.findByRole('group', { name: 'Consumer group ID' })).toHaveTextContent('established-custom')
    let finish: (() => void) | undefined
    vi.mocked(workflowFetchClient.GET).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(metadata)
        })
    )
    await submitForm()
    await waitFor(() => expect(workflowFetchClient.GET).toHaveBeenCalledTimes(2))
    unmount()
    await act(async () => {
      finish?.()
      await Promise.resolve()
    })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps the saved form present without transient validation rows while resources load', async () => {
    let finishIntegration: (() => void) | undefined
    vi.mocked(integrationsFetchClient.GET).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishIntegration = () => resolve({ data: { resources: [integration] }, response: new Response() })
        })
    )
    vi.mocked(useAllCredentials).mockReturnValue({ credentials: [], isLoading: true, error: null, refetch: vi.fn() })
    vi.mocked(credentialsClient.useQuery).mockReturnValue({ data: undefined, isPending: true, isError: false })
    const { container } = renderKafka()

    const topic = screen.getByRole('textbox', { name: 'Topic' })
    const integrationInput = screen.getByRole('textbox', { name: 'Kafka Integration' })
    expect(topic).toHaveValue('orders.created')
    expect(integrationInput).toHaveValue('')
    expect(integrationInput).toHaveAttribute('placeholder', 'Loading Kafka Integrations…')
    expect(integrationInput).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.queryByRole('textbox', { name: 'Kafka runtime credential' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Set up connection' })).toBeDisabled()
    expect(screen.queryByText(/Wait for Kafka .* to load/)).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Select an available Kafka Integration, a compatible runtime credential/)
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Test runtime access' })).toHaveAttribute('aria-disabled', 'true')
    expect(await axe(container)).toHaveNoViolations()

    await act(async () => {
      vi.mocked(useAllCredentials).mockReturnValue({
        credentials: [
          {
            id: credentialId,
            project_id: 'project-1',
            name: 'Runtime',
            credential_type_id: 'kafka-type',
            enabled: true,
          },
        ],
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })
      vi.mocked(credentialsClient.useQuery).mockReturnValue({
        data: { resources: [{ id: 'kafka-type', name: 'Kafka' }] },
        isPending: false,
        isError: false,
      })
      finishIntegration?.()
      await Promise.resolve()
    })
    await waitFor(() => expect(integrationInput).toHaveValue('Orders Kafka'))
    expect(screen.getByRole('textbox', { name: 'Topic' })).toBe(topic)
    expect(screen.getByText('Runtime')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change' })).toBeEnabled()
    expect(screen.queryByRole('textbox', { name: 'Kafka runtime credential' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Wait for Kafka .* to load/)).not.toBeInTheDocument()
    expect(
      screen.queryByText(/Select an available Kafka Integration, a compatible runtime credential/)
    ).not.toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Test runtime access' })).not.toHaveAttribute('aria-disabled', 'true')
    )
  })

  it('submits original CEL source after unrelated edits and submits cleared source after removal', async () => {
    const expression = '  (input.key.kind == "text")\n && true  '
    const expressionLabel = 'Filter expression (CEL)'
    const user = userEvent.setup()
    const onSubmit = vi.fn<(data: TriggerFormData) => void>()
    renderWithHeader(
      <TriggerStepForm
        initialData={{ ...initialData, filterExpression: expression }}
        onSubmit={onSubmit}
        workflowId="workflow-1"
        projectId="project-1"
      />
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await user.clear(screen.getByRole('textbox', { name: 'Topic' }))
    await user.type(screen.getByRole('textbox', { name: 'Topic' }), 'orders.updated')
    await submitForm()
    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ filterExpression: expression, topic: 'orders.updated' })
    )
    expect(screen.getByRole('textbox', { name: expressionLabel })).toHaveValue(expression)
    await user.clear(screen.getByRole('textbox', { name: expressionLabel }))
    await submitForm()
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ filterExpression: '' }))
  })

  it('keeps over-limit source available for correction while blocking trigger submission and testing', async () => {
    const expression = `${' '.repeat(16_381)}true`
    const onSubmit = vi.fn()
    renderWithHeader(
      <TriggerStepForm
        initialData={{ ...initialData, filterExpression: expression }}
        onSubmit={onSubmit}
        workflowId="workflow-1"
        projectId="project-1"
      />
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await submitForm()
    expect(await screen.findByText('CEL expression must be 16,384 characters or fewer')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Filter expression (CEL)' })).toHaveValue(expression)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Test filter expression' }))
    expect(screen.getByRole('button', { name: 'Test filter' })).toBeDisabled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('explains subscribe behavior in one expandable info alert', async () => {
    const user = userEvent.setup()
    renderKafka()
    expect(screen.getByRole('heading', { name: /Kafka Subscribe behavior/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Message delivery behavior' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Publishing activates the subscription/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /info alert details/i }))
    const activationHelp = screen.getByText(/Publishing activates the subscription/)
    expect(activationHelp).toHaveTextContent(/changes apply on the next publish/)
    expect(activationHelp).toHaveTextContent(/workflow identity and message offsets are handled automatically/)

    const deliveryHelp = screen.getByText(/Consumer settings control initial reading positions and offset-gap recovery/)
    expect(deliveryHelp).toHaveTextContent(
      'Valid committed offsets, saved initialization boundaries, and saved recovery decisions ' +
        'take precedence over policy changes'
    )
    expect(deliveryHelp).toHaveTextContent(/Consumer groups become fixed after the first successful publication/)
    expect(deliveryHelp).toHaveTextContent(
      'Auto-commit is off. Commit follows durable scheduling or resolution, without waiting for workflow completion'
    )
  })

  it('loads visible Kafka Integrations scoped to the workflow project and separates identity from authentication', async () => {
    renderKafka()
    expect(await screen.findByRole('button', { name: 'Kafka Integration' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveValue('Orders Kafka'))
    expect(integrationsFetchClient.GET).toHaveBeenCalledWith(
      '/kafka_integrations',
      expect.objectContaining({
        params: {
          query: { enabled: true, project_id: 'project-1', limit: 100, cursor: undefined },
        },
      })
    )
    expect(screen.getByRole('heading', { name: /Kafka Subscribe behavior/ })).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: /service account|execution account/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/Integration validation:/)).not.toBeInTheDocument()
  })

  it('submits Kafka fields without webhook authorization or schedule settings', async () => {
    const onSubmit = vi.fn<(data: TriggerFormData) => void>()
    renderKafka(onSubmit)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await submitForm()
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining(initialData))
    expect(onSubmit.mock.calls[0]?.[0].authorizedServiceAccountIds).toBeUndefined()
    expect(onSubmit.mock.calls[0]?.[0].interval).toBeUndefined()
  })

  it('tests the unsaved configuration with the generated flat request contract', async () => {
    const user = userEvent.setup()
    renderKafka()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Test runtime access' })).not.toHaveAttribute('aria-disabled', 'true')
    )
    await user.click(screen.getByRole('button', { name: 'Test runtime access' }))
    expect(mutate).toHaveBeenCalledWith(
      {
        params: { path: { workflow_id: 'workflow-1' } },
        body: { integration_id: integrationId, credential_id: credentialId, topic: 'orders.created', filter: null },
      },
      expect.any(Object)
    )
  })

  it('does not test invalid topics or workflows that have not been saved', async () => {
    const user = userEvent.setup()
    renderKafka(vi.fn(), null)
    expect(screen.getByText('Save the workflow before testing runtime access.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Test runtime access' }))
    expect(mutate).not.toHaveBeenCalled()
  })

  it('clears the runtime credential when another Integration is selected with the keyboard', async () => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
      data: { resources: [integration, { ...integration, id: secondId, name: 'Other Kafka' }] },
      response: new Response(),
    })
    const user = userEvent.setup()
    renderKafka()
    const toggle = await screen.findByRole('button', { name: 'Kafka Integration' })
    await waitFor(() => expect(toggle).toBeEnabled())
    toggle.focus()
    await user.keyboard('{Enter}')
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(screen.getByRole('button', { name: 'Set up connection' })).toBeEnabled()
    expect(screen.queryByRole('textbox', { name: 'Kafka runtime credential' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveFocus()
  })

  it('clears the group on Integration changes while retaining consumption policies', async () => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
      data: { resources: [integration, { ...integration, id: secondId, name: 'Other Kafka' }] },
      response: new Response(),
    })
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    renderWithHeader(
      <TriggerStepForm
        initialData={{ ...initialData, kafkaGroupId: 'original-group', kafkaStart: { offset_gap_policy: 'fail' } }}
        onSubmit={onSubmit}
      />
    )
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Kafka Integration' }))
    await user.click(screen.getByRole('option', { name: /Other Kafka/ }))
    expect(screen.getByRole('textbox', { name: 'Consumer group ID' })).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Offset gap policy' })).toHaveTextContent('Fail')
    await submitForm()
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: secondId,
        kafkaGroupId: null,
        kafkaStart: { offset_gap_policy: 'fail' },
      })
    )
  })

  it('prevents requests without workflow update permission', async () => {
    vi.mocked(useBuilderPermissions).mockReturnValue({
      canEdit: false,
      tooltips: { edit: 'Edit permission required' },
    } as never)
    const user = userEvent.setup()
    renderKafka()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Test runtime access' }))
    expect(mutate).not.toHaveBeenCalled()
  })

  it('renders connectivity success while read and group permissions stay explicitly unverified', () => {
    setupMutation({
      data: { success: true, connection: 'verified', topic_metadata: 'verified', checked_at: '2026-01-01T00:00:00Z' },
    })
    renderKafka()
    expect(screen.getByText(/Connection: verified. Topic metadata: verified/)).toBeInTheDocument()
    expect(screen.getByText(/Topic read permission: unverified. Consumer group access: unverified/)).toBeInTheDocument()
  })

  it('shows a safe failed check without rendering broker error text', () => {
    setupMutation({ data: { success: false, connection: 'failed', error_code: 'timeout' } })
    renderKafka()
    expect(screen.getByText('Runtime access check failed')).toBeInTheDocument()
    expect(screen.getByText('Error code: timeout')).toBeInTheDocument()
  })

  it('keeps version views read-only', () => {
    renderWithHeader(
      <VersionViewContext value>
        <TriggerStepForm initialData={initialData} onSubmit={vi.fn()} workflowId="workflow-1" />
      </VersionViewContext>
    )
    expect(screen.getByRole('textbox', { name: /Topic/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Test runtime access' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('disables preflight while the topic is invalid', async () => {
    const user = userEvent.setup()
    renderKafka()
    await user.clear(screen.getByRole('textbox', { name: 'Topic' }))
    await user.type(screen.getByRole('textbox', { name: 'Topic' }), 'orders.*')
    await submitForm()
    expect(screen.getByRole('textbox', { name: 'Topic' })).toHaveAccessibleDescription(/exact Kafka topic/)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kafka Integration' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Test runtime access' }))
    expect(mutate).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        'Select an available Kafka Integration, a compatible runtime credential, and one exact topic before testing. Payload schema is optional; if supplied, it must be valid.'
      )
    ).toBeInTheDocument()
  })

  it('shows an API failure instead of a misleading empty Integration list', async () => {
    vi.mocked(integrationsFetchClient.GET).mockRejectedValue({
      status: 500,
      title: 'Service unavailable',
      retryable: true,
    })
    renderKafka()
    expect(await screen.findByRole('heading', { name: 'Unable to load Kafka Integrations' })).toBeInTheDocument()
  })

  it('follows Integration pagination so choices beyond the first page are available', async () => {
    vi.mocked(integrationsFetchClient.GET)
      .mockResolvedValueOnce({ data: { resources: [], next: 'next-page' }, response: new Response() })
      .mockResolvedValueOnce({ data: { resources: [integration] }, response: new Response() })
    renderKafka()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveValue('Orders Kafka'))
    expect(integrationsFetchClient.GET).toHaveBeenCalledTimes(2)
  })

  it('presents a missing Integration without replacing its saved reference', async () => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({ data: { resources: [] }, response: new Response() })
    renderKafka()
    const integration = await screen.findByRole('textbox', { name: 'Kafka Integration' })
    await waitFor(() => expect(integration).toHaveAccessibleDescription(/Select an available Kafka Integration/))
    expect(integration).toHaveValue('Selected Integration unavailable')
  })

  it.each(['unknown', 'error', 'available'] as const)('omits persistent Integration health for %s', async (status) => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
      data: {
        resources: [{ ...integration, validation_status: status, validation_error: 'Connection check failed' }],
      },
      response: new Response(),
    })
    renderKafka()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveValue('Orders Kafka'))
    expect(screen.queryByText(/Integration validation:/)).not.toBeInTheDocument()
    expect(screen.queryByText('Connection check failed')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change' })).toBeEnabled()
    const user = userEvent.setup()
    await user.click(screen.getByRole('textbox', { name: 'Kafka Integration' }))
    const options = within(screen.getByRole('listbox', { name: 'Kafka Integrations' }))
    expect(options.getByText(status[0].toUpperCase() + status.slice(1))).toBeInTheDocument()
    if (status === 'error') expect(options.getByText('Connection check failed')).toBeInTheDocument()
    expect(screen.queryByText(/Integration validation:/)).not.toBeInTheDocument()
  })

  it('validates Topic on blur before submission and accepts an empty draft topic', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderKafka(onSubmit)
    const topic = screen.getByRole('textbox', { name: 'Topic' })
    await user.clear(topic)
    await user.type(topic, 'orders.*')
    await user.tab()
    expect(await screen.findByText(/Enter one exact Kafka topic/)).toBeInTheDocument()
    expect(topic).toHaveAttribute('aria-invalid', 'true')
    expect(topic).toHaveAccessibleDescription(/Enter one exact Kafka topic/)
    expect(onSubmit).not.toHaveBeenCalled()
    await user.clear(topic)
    await user.type(topic, 'orders.created')
    await user.tab()
    await waitFor(() => expect(topic).not.toHaveAttribute('aria-invalid', 'true'))
    await user.clear(topic)
    await user.tab()
    await waitFor(() => expect(topic).not.toHaveAttribute('aria-invalid', 'true'))
    expect(screen.queryByText(/Enter one exact Kafka topic/)).not.toBeInTheDocument()
  })

  it('blocks submitting and preflight for an unavailable saved Integration', async () => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({ data: { resources: [] }, response: new Response() })
    const onSubmit = vi.fn()
    renderKafka(onSubmit)
    await screen.findByText('Select an available Kafka Integration')
    expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveAccessibleDescription(
      /Select an available Kafka Integration/
    )
    await submitForm()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Test runtime access' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('blocks a saved non-Kafka credential even when its ID is valid', async () => {
    vi.mocked(useAllCredentials).mockReturnValue({
      credentials: [
        { id: credentialId, project_id: 'project-1', name: 'Other', enabled: true, credential_type_id: 'http-type' },
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    const onSubmit = vi.fn()
    renderKafka(onSubmit)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveValue('Orders Kafka'))
    await submitForm()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Test runtime access' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('creates an incomplete trigger and allows clearing an existing trigger', async () => {
    const onSubmit = vi.fn()
    const user = userEvent.setup()
    renderKafka(onSubmit)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Kafka Integration' })).toHaveValue('Orders Kafka'))
    await user.clear(screen.getByRole('textbox', { name: 'Topic' }))
    await user.click(screen.getByRole('button', { name: 'Change' }))
    await user.clear(screen.getByRole('textbox', { name: 'Kafka runtime credential' }))
    await user.click(screen.getByRole('button', { name: 'Clear selection' }))
    await submitForm()
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ integrationId: '', runtimeCredentialId: '', topic: '' })
    )
    expect(screen.getByRole('button', { name: 'Test runtime access' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('textbox', { name: 'Kafka runtime credential' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set up connection' })).not.toBeInTheDocument()
  })

  it('searches Kafka Integrations without changing the saved selection', async () => {
    const user = userEvent.setup()
    renderKafka()
    const input = screen.getByRole('textbox', { name: 'Kafka Integration' })
    await waitFor(() => expect(input).toHaveValue('Orders Kafka'))
    await user.click(input)
    await user.type(input, 'not found')
    expect(screen.getByRole('option', { name: 'No matching Kafka Integrations' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Orders Kafka/ })).not.toBeInTheDocument()
  })

  it('keeps the Integration menu open and restores options after clearing its filter', async () => {
    const user = userEvent.setup()
    renderKafka()
    const input = screen.getByRole('textbox', { name: 'Kafka Integration' })
    await waitFor(() => expect(input).toHaveValue('Orders Kafka'))
    await user.click(input)
    await user.type(input, 'not found')
    await user.click(screen.getByRole('button', { name: 'Clear filter' }))

    expect(screen.getByRole('listbox', { name: 'Kafka Integrations' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Orders Kafka/ })).toBeInTheDocument()
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
  })

  it('has no accessibility violations, including the expanded Integration selector', async () => {
    const user = userEvent.setup()
    const { container } = renderKafka()
    const toggle = screen.getByRole('button', { name: 'Kafka Integration' })
    await waitFor(() => expect(toggle).toBeEnabled())
    await user.click(toggle)
    expect(
      within(screen.getByRole('listbox', { name: 'Kafka Integrations' })).getByRole('option', { name: /Orders Kafka/ })
    ).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })
})
