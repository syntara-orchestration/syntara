import { TriggerTypeEnum } from '@syntara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { RegistryStepId } from '../../../../constants/registryStepIds'
import { useWorkflowStore } from '../../../../stores/useWorkflowStore'
import {
  createEdaTrigger,
  createFormTrigger,
  createScheduledTrigger,
  createSubworkflowTrigger,
  createWebhookTrigger,
} from '../../../../stores/workflowFactories'
import { StepRegistry } from '../StepRegistry'

import registerTriggerStep from './registerTriggerStep'

vi.mock('../../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: {
    getState: vi.fn(() => ({
      addTrigger: vi.fn(),
    })),
  },
}))

vi.mock('../../../../stores/workflowFactories', () => ({
  createManualTrigger: vi.fn((id: string, _: unknown, name: string) => ({
    id,
    name,
    type: TriggerTypeEnum.MANUAL_TRIGGER,
  })),
  createScheduledTrigger: vi.fn((id: string) => ({
    id,
    type: TriggerTypeEnum.SCHEDULED,
  })),
  createWebhookTrigger: vi.fn(({ id }: { id: string }) => ({
    id,
    type: TriggerTypeEnum.WEBHOOK_TRIGGER,
  })),
  createEdaTrigger: vi.fn(({ id }: { id: string }) => ({
    id,
    type: TriggerTypeEnum.EDA_TRIGGER,
  })),
  createFormTrigger: vi.fn(({ id, name }: { id: string; name?: string }) => ({
    id,
    name: name ?? 'Form trigger',
    type: TriggerTypeEnum.FORM_TRIGGER,
  })),
  createSubworkflowTrigger: vi.fn((id: string) => ({
    id,
    type: TriggerTypeEnum.SUBWORKFLOW_TRIGGER,
  })),
}))

vi.mock('../../../../utils/jsonSafeParse', () => ({
  parseJsonSchema: vi.fn((schema: string | undefined) => (schema?.trim() ? { type: 'object' } : undefined)),
}))

vi.mock('../../../../utils/webhookPath', () => ({
  normalizeWebhookPath: vi.fn((path: string) => path),
}))

describe('registerTriggerStep', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    StepRegistry.unregister(RegistryStepId.TRIGGER)
  })

  it('registers the Trigger step type in the StepRegistry', () => {
    registerTriggerStep()

    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    expect(registration).toBeDefined()
    expect(registration?.id).toBe(RegistryStepId.TRIGGER)
    expect(registration?.label).toBe('Triggers')
    expect(registration?.category).toBe('trigger')
    expect(registration?.description).toBe('Start workflow execution with manual, scheduled, or event triggers')
  })

  it('registers with correct order', () => {
    registerTriggerStep()

    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    expect(registration?.order).toBe(100)
  })

  it('registers with searchable keywords', () => {
    registerTriggerStep()

    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    expect(registration?.keywords).toEqual(expect.arrayContaining(['start', 'manual', 'schedule', 'event', 'webhook']))
  })

  it('includes six subtypes: manual, scheduled, webhook, EDA, form, and sub-workflow', () => {
    registerTriggerStep()

    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    expect(registration?.subtypes).toHaveLength(6)

    const manual = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_MANUAL)
    expect(manual).toBeDefined()
    expect(manual?.label).toBe('Manual trigger')
    expect(manual?.initialData).toEqual({ triggerType: TriggerTypeEnum.MANUAL_TRIGGER })

    const scheduled = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_SCHEDULED)
    expect(scheduled).toBeDefined()
    expect(scheduled?.label).toBe('Schedule trigger')
    expect(scheduled?.initialData).toEqual({ triggerType: TriggerTypeEnum.SCHEDULED })

    const webhook = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_WEBHOOK)
    expect(webhook).toBeDefined()
    expect(webhook?.label).toBe('Webhook trigger')

    const eda = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_EDA)
    expect(eda).toBeDefined()
    expect(eda?.label).toBe('Event-Driven Ansible trigger')
    expect(eda?.initialData).toEqual({ triggerType: TriggerTypeEnum.EDA_TRIGGER })

    const form = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_FORM)
    expect(form).toBeDefined()
    expect(form?.label).toBe('Form trigger')
    expect(form?.initialData).toEqual({ triggerType: TriggerTypeEnum.FORM_TRIGGER })

    const subworkflow = registration?.subtypes?.find((s) => s.id === RegistryStepId.TRIGGER_SUBWORKFLOW)
    expect(subworkflow).toBeDefined()
    expect(subworkflow?.label).toBe('Workflow trigger')
    expect(subworkflow?.description).toBe('Workflow will start when invoked by another workflow.')
    expect(subworkflow?.initialData).toEqual({ triggerType: TriggerTypeEnum.SUBWORKFLOW_TRIGGER })
  })

  it('onSubmit creates a form trigger with default id and calls onSuccess', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
      currentWorkflow: { triggers: [] },
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'Intake',
        triggerType: TriggerTypeEnum.FORM_TRIGGER,
        form_definition: { fields: [{ type: 'text', label: 'Name', value_name: 'name', required: false }] },
      },
      onSuccess,
      onError
    )

    expect(vi.mocked(createFormTrigger)).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'form',
        name: 'Intake',
      })
    )
    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('onSubmit creates a sub-workflow trigger with its input schema and calls onSuccess', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'Child entry',
        triggerType: TriggerTypeEnum.SUBWORKFLOW_TRIGGER,
        inputSchema: '{"type":"object"}',
      },
      onSuccess,
      onError
    )

    expect(vi.mocked(createSubworkflowTrigger)).toHaveBeenCalledWith(
      expect.any(String),
      { type: 'object' },
      expect.any(String)
    )
    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('onSubmit creates a manual trigger and calls onSuccess', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      { name: 'My Trigger', triggerType: TriggerTypeEnum.MANUAL_TRIGGER, inputSchema: undefined },
      onSuccess,
      onError
    )

    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('onSubmit creates a scheduled trigger and calls onSuccess', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'Daily Run',
        triggerType: TriggerTypeEnum.SCHEDULED,
        scheduleType: 'cron',
        cron: '0 9 * * *',
        timezone: 'UTC',
        interval: undefined,
      },
      onSuccess,
      onError
    )

    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('defaults scheduleType to interval when omitted', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'No Schedule Type',
        triggerType: TriggerTypeEnum.SCHEDULED,
        interval: '30m',
      },
      onSuccess,
      onError
    )

    expect(vi.mocked(createScheduledTrigger)).toHaveBeenCalledWith(
      expect.any(String),
      'interval',
      expect.objectContaining({ interval: '30m' }),
      expect.any(String)
    )
    expect(onSuccess).toHaveBeenCalled()
  })

  it('defaults webhookPath to empty string when omitted', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'Webhook no path',
        triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
      },
      onSuccess,
      onError
    )

    const [webhookArgs] = vi.mocked(createWebhookTrigger).mock.calls[0] ?? []
    expect(webhookArgs).toMatchObject({
      webhookPath: '',
      inputSchema: undefined,
      authorizedServiceAccountIds: undefined,
    })
    expect(typeof webhookArgs?.id).toBe('string')
    expect(typeof webhookArgs?.name).toBe('string')
    expect(onSuccess).toHaveBeenCalled()
  })

  it('onSubmit creates a webhook trigger and calls onSuccess', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit(
      {
        name: 'Webhook',
        triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
        webhookPath: '/hooks/deploy',
        inputSchema: undefined,
      },
      onSuccess,
      onError
    )

    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('passes authorizedServiceAccountIds to createWebhookTrigger (regression: AAP-84946)', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const serviceAccountIds = ['sa-id-1', 'sa-id-2']
    registration?.onSubmit(
      {
        name: 'Webhook with SA',
        triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
        webhookPath: '/hooks/deploy',
        inputSchema: undefined,
        authorizedServiceAccountIds: serviceAccountIds,
      },
      onSuccess,
      onError
    )

    const [webhookArgs] = vi.mocked(createWebhookTrigger).mock.calls[0] ?? []
    expect(webhookArgs).toMatchObject({
      webhookPath: '/hooks/deploy',
      inputSchema: undefined,
      authorizedServiceAccountIds: serviceAccountIds,
    })
    expect(typeof webhookArgs?.id).toBe('string')
    expect(typeof webhookArgs?.name).toBe('string')
    expect(onSuccess).toHaveBeenCalled()
  })

  it('passes authorizedServiceAccountIds to createEdaTrigger (regression: AAP-84946)', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const serviceAccountIds = ['sa-id-3']
    registration?.onSubmit(
      {
        name: 'EDA with SA',
        triggerType: TriggerTypeEnum.EDA_TRIGGER,
        webhookPath: '/eda/events',
        inputSchema: undefined,
        authorizedServiceAccountIds: serviceAccountIds,
      },
      onSuccess,
      onError
    )

    const [edaArgs] = vi.mocked(createEdaTrigger).mock.calls[0] ?? []
    expect(edaArgs).toMatchObject({
      webhookPath: '/eda/events',
      inputSchema: undefined,
      authorizedServiceAccountIds: serviceAccountIds,
    })
    expect(typeof edaArgs?.id).toBe('string')
    expect(typeof edaArgs?.name).toBe('string')
    expect(onSuccess).toHaveBeenCalled()
  })

  it('creates a manual trigger when trigger type is unknown', () => {
    const mockAddTrigger = vi.fn()
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: mockAddTrigger,
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit({ name: 'Bad', triggerType: 'unknown_type' as never }, onSuccess, onError)

    expect(mockAddTrigger).toHaveBeenCalled()
    expect(onSuccess).toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('onSubmit handles thrown errors and calls onError', () => {
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: vi.fn(() => {
        throw new Error('Store error')
      }),
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit({ name: 'Crash', triggerType: TriggerTypeEnum.MANUAL_TRIGGER }, onSuccess, onError)

    expect(onError).toHaveBeenCalledWith('Store error')
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('onSubmit handles non-Error throws with generic message', () => {
    vi.mocked(useWorkflowStore.getState).mockReturnValue({
      addTrigger: vi.fn(() => {
        throw Object.create(null) as Error
      }),
    } as never)

    registerTriggerStep()
    const registration = StepRegistry.get(RegistryStepId.TRIGGER)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    registration?.onSubmit({ name: 'Crash', triggerType: TriggerTypeEnum.MANUAL_TRIGGER }, onSuccess, onError)

    expect(onError).toHaveBeenCalledWith('Failed to add trigger')
    expect(onSuccess).not.toHaveBeenCalled()
  })
})
