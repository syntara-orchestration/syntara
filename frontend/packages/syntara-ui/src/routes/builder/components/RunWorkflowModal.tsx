import { Button, HelperText, HelperTextItem, Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core'
import { useCallback, useMemo, useState } from 'react'

import { executionsClient } from '../../../client'
import { useBlurOnOpen } from '../../../hooks/useBlurOnOpen'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { schemaToTemplateJson } from '../../../utils/jsonSchemaTemplate'
import { matchesJsonSchemaType, validateAgainstSchema } from '../../../utils/simpleJsonSchemaValidation'

import { ExpandableCodeEditor } from './ExpandableCodeEditor'
import { JsonEditorControls } from './JsonEditorToolbar'

type RunWorkflowModalProps = Readonly<{
  isOpen: boolean
  onClose: () => void
  onConfirm: (inputData: Record<string, unknown>, triggerNodeId?: string) => void
  workflowName: string
  triggerName: string
  triggerNodeId?: string
  inputSchema?: Record<string, unknown>
  isEventSubscribe?: boolean
  workflowId?: string | null
}>

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateEventEnvelope(input: Record<string, unknown>, schema?: Record<string, unknown>): string[] {
  if (!Object.hasOwn(input, 'payload')) return ['Include a payload field in the event JSON.']
  if (!schema) return []

  const payload = input.payload
  const expectedType =
    schema.type ?? (Array.isArray(schema.required) || isJsonObject(schema.properties) ? 'object' : undefined)
  if (typeof expectedType === 'string') {
    const matches = expectedType === 'null' ? payload === null : matchesJsonSchemaType(payload, expectedType)
    if (!matches) return [`Payload must match the configured type (${expectedType}).`]
  }
  return isJsonObject(payload) ? validateAgainstSchema(payload, { type: expectedType, ...schema }) : []
}

export function RunWorkflowModal({
  isOpen,
  onClose,
  onConfirm,
  workflowName,
  triggerName,
  triggerNodeId,
  inputSchema,
  isEventSubscribe = false,
  workflowId,
}: RunWorkflowModalProps) {
  useBlurOnOpen(isOpen)
  const { showError } = useAlerts()

  const latestExecQuery = executionsClient.useQuery(
    'get',
    '/executions',
    {
      params: {
        query: {
          workflow_id: workflowId ?? '',
          status: 'completed',
          sort: '-created_at',
          limit: 1,
        },
      },
    },
    { enabled: isOpen && !!workflowId }
  )

  const latestExecutionId = useMemo(() => {
    const resources = latestExecQuery.data?.resources
    if (resources && resources.length > 0) {
      return resources[0].id
    }
    return null
  }, [latestExecQuery.data])

  const activitiesQuery = executionsClient.useQuery(
    'get',
    '/executions/{execution_id}/kafka_compatible_activities',
    {
      params: { path: { execution_id: latestExecutionId ?? '' } },
    },
    { enabled: !!latestExecutionId }
  )

  const previousTriggerData = useMemo(() => {
    if (!activitiesQuery.data || !triggerNodeId) return null
    const activities = activitiesQuery.data.resources ?? []
    const triggerActivity = activities.find((a) => a.activity_name === triggerNodeId)
    if (triggerActivity?.output_data && typeof triggerActivity.output_data === 'object') {
      return triggerActivity.output_data
    }
    return null
  }, [activitiesQuery.data, triggerNodeId])

  const defaultCode = useMemo(() => {
    if (previousTriggerData) {
      const input =
        isEventSubscribe && !Object.hasOwn(previousTriggerData, 'payload')
          ? { payload: previousTriggerData }
          : previousTriggerData
      return JSON.stringify(input, null, 2)
    }
    if (isEventSubscribe) {
      return schemaToTemplateJson({ type: 'object', properties: { payload: { type: 'object', ...inputSchema } } })
    }
    return inputSchema ? schemaToTemplateJson(inputSchema) : '{}'
  }, [previousTriggerData, inputSchema, isEventSubscribe])

  const [userCode, setUserCode] = useState<string | null>(null)
  const code = userCode ?? defaultCode
  const setCode = useCallback((value: string) => setUserCode(value), [])

  const isPrePopulated = previousTriggerData !== null && userCode === null

  const handleConfirm = useCallback(() => {
    let parsed: Record<string, unknown>
    try {
      const raw: unknown = JSON.parse(code.trim() || '{}')
      if (!isJsonObject(raw)) {
        showError({
          title: 'Invalid input',
          description: 'Input data must be a JSON object, not an array or primitive value.',
        })
        return
      }
      parsed = raw
    } catch {
      showError({
        title: 'Invalid JSON',
        description: 'The data must be valid JSON.',
      })
      return
    }

    const errors = isEventSubscribe
      ? validateEventEnvelope(parsed, inputSchema)
      : validateAgainstSchema(parsed, inputSchema ?? {})
    if (errors.length > 0) {
      showError({
        title: 'Validation failed',
        description: errors.join('; '),
      })
      return
    }

    onConfirm(parsed, triggerNodeId)
  }, [code, onConfirm, showError, inputSchema, isEventSubscribe, triggerNodeId])

  return (
    <Modal isOpen={isOpen} onClose={onClose} variant="medium" aria-label="Run workflow modal">
      <ModalHeader
        title={`Set mock output data for ${triggerName}`}
        description="This data will be accessible for downstream nodes."
      />
      <ModalBody>
        <ExpandableCodeEditor
          code={code}
          onCodeChange={setCode}
          language="json"
          height="300px"
          modalTitle="Edit data"
          ariaLabel="Workflow data editor"
          additionalControls={
            <JsonEditorControls
              code={code}
              onCodeChange={setCode}
              defaultCode={defaultCode}
              downloadFilename={`${workflowName}-data.json`}
            />
          }
        />
        {isPrePopulated && (
          <HelperText>
            <HelperTextItem variant="indeterminate">Pre-populated from the last successful run</HelperTextItem>
          </HelperText>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" onClick={handleConfirm}>
          Run
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  )
}
