import { RhUiFileCodeIcon, RhUiElectricityFillIcon, RhUiPlugFillIcon, RhUiNetworkIcon } from '@patternfly/react-icons'
import { ExecutorTypeEnum } from '@syntara/contracts'
import type React from 'react'

import { RegistryStepId } from '../../../../constants/registryStepIds'
import {
  createApiActivity,
  createBashScriptActivity,
  createPythonScriptActivity,
  useWorkflowStore,
} from '../../../../stores/useWorkflowStore'
import { createSubWorkflowActivity } from '../../../../stores/workflowFactories'
import { ActionStepForm } from '../../step-forms/ActionStepForm'
import { SubWorkflowStepForm, type SubWorkflowFormData } from '../../step-forms/SubWorkflowStepForm'
import type { ActionFormData } from '../../stepFormTypes'
import { buildNamedActivity } from '../../utils/stepCreationHelpers'
import { getDefaultStepBaseName } from '../../utils/stepNaming'
import { createCustomStep } from '../helpers/stepTemplates'
import { StepRegistry, type BaseStepFormProps } from '../StepRegistry'

function isSubWorkflowFormData(data: ActionFormData | SubWorkflowFormData): data is SubWorkflowFormData {
  return (
    'workflow_id' in data &&
    typeof data.workflow_id === 'string' &&
    'trigger_node_id' in data &&
    typeof data.trigger_node_id === 'string' &&
    'input_mapping' in data &&
    typeof data.input_mapping === 'object' &&
    data.input_mapping !== null
  )
}

/**
 * Register the Action step type
 */
export default function registerActionStep() {
  StepRegistry.register(
    createCustomStep<ActionFormData | SubWorkflowFormData>(
      {
        id: RegistryStepId.ACTION,
        label: 'Action',
        icon: RhUiElectricityFillIcon,
        category: 'action',
        description: 'Run scripts, make API calls, or invoke another published workflow.',
        keywords: ['script', 'api', 'http', 'python', 'javascript', 'bash', 'rest'],
        order: 30,
        selectionTitle: 'Select an action step type',
        subtypes: [
          {
            id: RegistryStepId.ACTION_SCRIPT_PYTHON,
            label: 'Python Script',
            icon: RhUiFileCodeIcon,
            description: 'Execute Python code in an isolated container.',
            formTitle: 'Configure Python Script',
            initialData: { executor: ExecutorTypeEnum.SCRIPT_PYTHON },
          },
          {
            id: RegistryStepId.ACTION_SCRIPT_BASH,
            label: 'Bash Script',
            icon: RhUiFileCodeIcon,
            description: 'Execute Bash code in an isolated container.',
            formTitle: 'Configure Bash Script',
            initialData: { executor: ExecutorTypeEnum.SCRIPT_BASH },
          },
          {
            id: RegistryStepId.ACTION_API,
            label: 'REST API',
            icon: RhUiPlugFillIcon,
            description: 'Trigger an action or retrieve data from an external source.',
            formTitle: 'Configure REST API Actions',
            initialData: { executor: ExecutorTypeEnum.HTTP_REQUEST },
          },
          {
            id: RegistryStepId.SUB_WORKFLOW,
            label: 'Sub-workflow',
            icon: RhUiNetworkIcon,
            description: 'Call another published workflow and receive its output.',
            formTitle: 'Configure Sub-workflow',
            formComponent: SubWorkflowStepForm as React.ComponentType<
              BaseStepFormProps<ActionFormData | SubWorkflowFormData> & Record<string, unknown>
            >,
          },
        ],
        formComponent: ActionStepForm,
      },
      (
        data: ActionFormData | SubWorkflowFormData,
        onSuccess: (newNodeId?: string) => void,
        onError: (error: string) => void,
        subtypeId?: string
      ) => {
        try {
          // Handle Sub-workflow subtype separately
          if (subtypeId === RegistryStepId.SUB_WORKFLOW && isSubWorkflowFormData(data)) {
            const baseName = getDefaultStepBaseName({
              stepTypeId: RegistryStepId.SUB_WORKFLOW,
              label: 'Sub-workflow',
            })
            const { activityId, activity } = buildNamedActivity(baseName, data.name, (id, name) =>
              createSubWorkflowActivity({
                id,
                name,
                workflowId: data.workflow_id,
                triggerNodeId: data.trigger_node_id,
                inputMapping: data.input_mapping,
                settings: data.settings,
              })
            )
            useWorkflowStore.getState().addActivity(activity)
            onSuccess(activityId)
            return
          }

          if (subtypeId === RegistryStepId.SUB_WORKFLOW) {
            throw new Error('Sub-workflow configuration is incomplete.')
          }

          // Handle Script and REST API subtypes
          const actionData = data as ActionFormData
          let label = 'Python Script'
          if (actionData.executor === ExecutorTypeEnum.HTTP_REQUEST) {
            label = 'REST API'
          } else if (actionData.executor === ExecutorTypeEnum.SCRIPT_BASH) {
            label = 'Bash Script'
          }
          const baseName = getDefaultStepBaseName({
            stepTypeId: RegistryStepId.ACTION,
            initialData: { executor: actionData.executor },
            label,
          })
          const { activityId, activity } = buildNamedActivity(baseName, actionData.name, (id, name) => {
            if (actionData.executor === ExecutorTypeEnum.HTTP_REQUEST) {
              return createApiActivity({
                id,
                name,
                method: actionData.method,
                url: actionData.url,
                headers: actionData.headers,
                body: actionData.body,
                inputs: actionData.parameters,
                credentialId: actionData.credential_id,
              })
            }
            const scriptOptions = {
              id,
              name,
              code: actionData.code ?? '',
              environment: actionData.parameters,
              affinity: actionData.affinity,
              executionTargetId: actionData.execution_target_id,
              settings: actionData.settings,
            }
            return actionData.executor === ExecutorTypeEnum.SCRIPT_BASH
              ? createBashScriptActivity(scriptOptions)
              : createPythonScriptActivity(scriptOptions)
          })

          useWorkflowStore.getState().addActivity(activity)
          onSuccess(activityId)
        } catch (error) {
          onError(error instanceof Error ? error.message : 'Failed to add action')
        }
      }
    )
  )
}
