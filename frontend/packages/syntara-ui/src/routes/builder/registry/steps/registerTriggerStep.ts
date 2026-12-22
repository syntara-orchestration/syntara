import { RhUiCalendarIcon, RhUiDocumentIcon, RhUiLanguageIcon, RhUiPlayIcon } from '@patternfly/react-icons'
import { type ScheduleType, TriggerTypeEnum, WEBHOOK_TRIGGER_TYPES } from '@syntara/contracts'

import EdaIcon from '../../../../assets/eda.svg?react'
import { createEmptyFormDefinition } from '../../../../components/forms/formFieldBuilder/createDefaultField'
import { WorkflowBuilderIcon } from '../../../../components/WorkflowBuilderIcon'
import { RegistryStepId } from '../../../../constants/registryStepIds'
import { useWorkflowStore } from '../../../../stores/useWorkflowStore'
import {
  createEdaTrigger,
  createFormTrigger,
  createManualTrigger,
  createScheduledTrigger,
  createWebhookTrigger,
  createSubworkflowTrigger,
} from '../../../../stores/workflowFactories'
import { parseJsonSchema } from '../../../../utils/jsonSafeParse'
import { normalizeWebhookPath } from '../../../../utils/webhookPath'
import { TriggerStepForm } from '../../step-forms/TriggerStepForm'
import type { TriggerFormData } from '../../stepFormTypes'
import { buildNamedFormTrigger, buildNamedTrigger } from '../../utils/stepCreationHelpers'
import { getDefaultStepBaseName } from '../../utils/stepNaming'
import { createCustomStep } from '../helpers/stepTemplates'
import { StepRegistry } from '../StepRegistry'

/**
 * Register the Trigger step type
 */
export default function registerTriggerStep() {
  StepRegistry.register(
    createCustomStep<TriggerFormData>(
      {
        id: RegistryStepId.TRIGGER,
        label: 'Triggers',
        icon: RhUiPlayIcon,
        category: 'trigger',
        description: 'Start workflow execution with manual, scheduled, or event triggers',
        keywords: [
          'start',
          'begin',
          'manual',
          'schedule',
          'event',
          'webhook',
          'api',
          'http',
          'eda',
          'form',
          'sub-workflow',
          'child',
          'invoke',
        ],
        order: 100,
        selectionTitle: 'Select a trigger step type',
        subtypes: [
          {
            id: RegistryStepId.TRIGGER_MANUAL,
            label: 'Manual trigger',
            icon: RhUiPlayIcon,
            description: 'Workflow will start when run is clicked.',
            formTitle: 'Configure Manual Triggers',
            keywords: ['manual', 'start', 'run'],
            initialData: { triggerType: TriggerTypeEnum.MANUAL_TRIGGER },
          },
          {
            id: RegistryStepId.TRIGGER_SCHEDULED,
            label: 'Schedule trigger',
            icon: RhUiCalendarIcon,
            description: 'Workflow will start based on a schedule.',
            formTitle: 'Configure Schedule Triggers',
            keywords: ['schedule', 'cron', 'timer'],
            initialData: { triggerType: TriggerTypeEnum.SCHEDULED },
          },
          {
            id: RegistryStepId.TRIGGER_WEBHOOK,
            label: 'Webhook trigger',
            icon: RhUiLanguageIcon,
            description: 'Workflow will start when called by an external webhook.',
            formTitle: 'Configure Webhook Trigger',
            keywords: ['webhook', 'api', 'http'],
            initialData: { triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER },
          },
          {
            id: RegistryStepId.TRIGGER_EDA,
            label: 'Event-Driven Ansible trigger',
            icon: EdaIcon,
            description: 'Workflow will start when an EDA rulebook activation fires.',
            formTitle: 'Configure EDA Trigger',
            keywords: ['eda', 'ansible', 'event', 'rulebook'],
            initialData: { triggerType: TriggerTypeEnum.EDA_TRIGGER },
          },
          {
            id: RegistryStepId.TRIGGER_SUBWORKFLOW,
            label: 'Workflow trigger',
            icon: WorkflowBuilderIcon,
            description: 'Workflow will start when invoked by another workflow.',
            formTitle: 'Configure Workflow Trigger',
            initialData: { triggerType: TriggerTypeEnum.SUBWORKFLOW_TRIGGER },
          },
          {
            id: RegistryStepId.TRIGGER_FORM,
            label: 'Form trigger',
            icon: RhUiDocumentIcon,
            description: 'Workflow will start after a user submits a configured form.',
            formTitle: 'Configure Form Trigger',
            initialData: { triggerType: TriggerTypeEnum.FORM_TRIGGER },
          },
        ],
        formComponent: TriggerStepForm,
      },
      (data, onSuccess, onError) => {
        try {
          if (data.triggerType === TriggerTypeEnum.FORM_TRIGGER) {
            const { trigger } = buildNamedFormTrigger(data.name, (triggerId, name) =>
              createFormTrigger({
                id: triggerId,
                name,
                form_definition: data.form_definition ?? createEmptyFormDefinition(),
                message: data.message,
                submit_label: data.submit_label,
                success_message: data.success_message,
              })
            )
            useWorkflowStore.getState().addTrigger(trigger)
            onSuccess()
            return
          }

          const baseName = getDefaultStepBaseName({ stepTypeId: RegistryStepId.TRIGGER, label: 'Trigger' })
          const { trigger } = buildNamedTrigger(baseName, data.name, (triggerId, name) => {
            if (data.triggerType === TriggerTypeEnum.MANUAL_TRIGGER) {
              const inputSchema = parseJsonSchema(data.inputSchema)
              return createManualTrigger(triggerId, undefined, name, inputSchema)
            }
            if (data.triggerType === TriggerTypeEnum.SCHEDULED) {
              return createScheduledTrigger(
                triggerId,
                (data.scheduleType as ScheduleType) ?? 'interval',
                {
                  cron: data.cron,
                  timezone: data.timezone,
                  interval: data.interval,
                  missed_schedule_policy: data.missedSchedulePolicy,
                },
                name
              )
            }
            if (data.triggerType === TriggerTypeEnum.SUBWORKFLOW_TRIGGER) {
              const inputSchema = parseJsonSchema(data.inputSchema)
              return createSubworkflowTrigger(triggerId, inputSchema, name)
            }
            if (WEBHOOK_TRIGGER_TYPES.has(data.triggerType)) {
              const inputSchema = parseJsonSchema(data.inputSchema)
              const factory =
                data.triggerType === TriggerTypeEnum.WEBHOOK_TRIGGER ? createWebhookTrigger : createEdaTrigger
              return factory({
                id: triggerId,
                webhookPath: normalizeWebhookPath(data.webhookPath ?? ''),
                inputSchema,
                name,
                authorizedServiceAccountIds: data.authorizedServiceAccountIds,
              })
            }
            return createManualTrigger(triggerId, undefined, name)
          })

          useWorkflowStore.getState().addTrigger(trigger)
          onSuccess()
        } catch (error) {
          onError(error instanceof Error ? error.message : 'Failed to add trigger')
        }
      }
    )
  )
}
