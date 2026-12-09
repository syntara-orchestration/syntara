import {
  AlertActionLink,
  Button,
  Form,
  FormGroup,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
} from '@patternfly/react-core'
import type { V2WorkflowDefinition } from '@syntara/contracts'
import { useNavigate } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useWatch } from 'react-hook-form'

import { workflowFetchClient } from '../../client'
import { SynFileField } from '../../components/forms/SynFileField'
import { SynForm } from '../../components/forms/SynForm'
import { SynTextField } from '../../components/forms/SynTextField'
import { useProjectSelector } from '../../hooks/useProjectSelector'
import { useSynForm } from '../../hooks/useSynForm'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { detachPromise } from '../../utils/detachPromise'
import {
  MAX_WORKFLOW_IMPORT_FILE_SIZE_BYTES,
  WORKFLOW_IMPORT_FILE_TOO_LARGE_MESSAGE,
  parseWorkflowFile,
} from '../../utils/downloadWorkflowExport'

import { ImportStepTypeDenialAlert } from './ImportStepTypeDenialAlert'
import {
  getImportWorkflowApiErrorAlert,
  getImportWorkflowFileErrorMessage,
  type ImportWorkflowErrorAlert,
} from './importWorkflowErrors'
import { importWorkflowSchema, normalizeImportedWorkflowName } from './importWorkflowSchema'
import type { ImportWorkflowFormData } from './importWorkflowSchema'

type ImportFinding = { message?: string }
type ImportAttempt = { file: File; projectId: string; denial?: ImportWorkflowErrorAlert }

function importAlertDescription(wfName: string, findings?: ImportFinding[] | null): string {
  const warnings = (findings ?? [])
    .map((finding) => finding.message)
    .filter((message): message is string => Boolean(message))
    .join('; ')
  return warnings || `Created "${wfName}"`
}

/**
 * Builds a full V2WorkflowDefinition from a parsed file and the user-supplied name.
 */
function buildFullDefinition(parsed: ReturnType<typeof parseWorkflowFile>, name: string): V2WorkflowDefinition {
  const description =
    parsed.description && typeof parsed.description === 'string' && parsed.description.trim()
      ? parsed.description
      : undefined

  return {
    schema_version: '2.1.0',
    name,
    triggers: parsed.triggers as V2WorkflowDefinition['triggers'],
    nodes: parsed.nodes as V2WorkflowDefinition['nodes'],
    edges: parsed.edges as V2WorkflowDefinition['edges'],
    ...(description !== undefined && { description }),
  }
}

type ImportWorkflowDialogProps = Readonly<{
  isOpen: boolean
  onClose: () => void
  onSuccess: () => void
}>

export function ImportWorkflowDialog({ isOpen, onClose, onSuccess }: ImportWorkflowDialogProps) {
  const { showAlert, showError } = useAlerts()
  const navigate = useNavigate()
  const [isSaving, setIsSaving] = useState(false)
  const [saveAttemptedWithoutProject, setSaveAttemptedWithoutProject] = useState(false)
  const [importAttempt, setImportAttempt] = useState<ImportAttempt>()

  const { selectedProjectId, ProjectSelector } = useProjectSelector({
    requireProject: true,
    hasValidationError: saveAttemptedWithoutProject,
    onProjectSelect: () => {
      setSaveAttemptedWithoutProject(false)
      setImportAttempt(undefined)
    },
  })

  type WorkflowNameSource = 'empty' | 'prefill' | 'user'
  const workflowNameSourceRef = useRef<WorkflowNameSource>('empty')
  const isApplyingPrefillRef = useRef(false)

  const form = useSynForm({
    schema: importWorkflowSchema,
    defaultValues: {
      name: '',
      file: undefined,
    },
    onClose: () => {
      setSaveAttemptedWithoutProject(false)
      workflowNameSourceRef.current = 'empty'
      setImportAttempt(undefined)
      onClose()
    },
  })
  const { control, getValues, handleSubmit, handleClose, setError, setValue, watch } = form
  const selectedFile = useWatch({ control, name: 'file' })

  useEffect(() => {
    const subscription = watch((_value, { name, type }) => {
      if (name !== 'name' || type !== 'change') return
      if (isApplyingPrefillRef.current) return
      workflowNameSourceRef.current = 'user'
    })
    return () => subscription.unsubscribe()
  }, [watch])

  const handleFileChange = (file: File | undefined) => {
    if (!file) return
    if (file.size > MAX_WORKFLOW_IMPORT_FILE_SIZE_BYTES) return

    detachPromise(
      file.text().then((content) => {
        const parsed = parseWorkflowFile(content, file.name)
        if (getValues('file') !== file || typeof parsed.name !== 'string') return
        const normalizedName = normalizeImportedWorkflowName(parsed.name)
        if (normalizedName.length === 0) return
        if (workflowNameSourceRef.current === 'user') return

        isApplyingPrefillRef.current = true
        setValue('name', normalizedName, { shouldValidate: true })
        isApplyingPrefillRef.current = false
        workflowNameSourceRef.current = 'prefill'
      }),
      {
        // Invalid JSON is surfaced when the user submits; ignore parse errors from optional prefill.
        onReject: () => {},
      }
    )
  }

  if (importAttempt && (importAttempt.file !== selectedFile || importAttempt.projectId !== selectedProjectId)) {
    setImportAttempt(undefined)
  }

  const showImportError = (error: unknown, attempt: ImportAttempt) => {
    const alert = getImportWorkflowApiErrorAlert(error)
    if (alert.isWriteDenied) {
      setImportAttempt((current) => (current === attempt ? { ...attempt, denial: alert } : current))
    } else {
      showError(alert)
    }
  }

  const onImportSuccess = (
    wfName: string,
    hasValidationIssues: boolean,
    createdId?: string,
    findings?: ImportFinding[] | null
  ) => {
    const variant = hasValidationIssues ? 'warning' : 'success'
    const title = hasValidationIssues ? 'Workflow imported with warnings' : 'Workflow imported'
    const description = importAlertDescription(wfName, findings)
    const openInEditor = createdId
      ? () => detachPromise(navigate({ to: '/workflow-builder/$workflowId', params: { workflowId: createdId } }))
      : undefined
    const actionLinks = createdId ? <AlertActionLink onClick={openInEditor}>Open workflow</AlertActionLink> : undefined
    showAlert({ variant, autoDismiss: true, title, description, actionLinks })
    handleClose()
    onSuccess()
  }

  const onSubmit = async (data: ImportWorkflowFormData) => {
    setImportAttempt(undefined)
    if (!selectedProjectId) {
      setSaveAttemptedWithoutProject(true)
      showError({ title: 'Project required', description: 'Please select a project to import this workflow.' })
      return
    }

    const file = data.file
    if (!file) return

    if (file.size > MAX_WORKFLOW_IMPORT_FILE_SIZE_BYTES) {
      setError('file', { type: 'manual', message: WORKFLOW_IMPORT_FILE_TOO_LARGE_MESSAGE })
      return
    }

    const attempt = { file, projectId: selectedProjectId }
    setImportAttempt(attempt)
    setIsSaving(true)

    let fullDefinition: V2WorkflowDefinition
    try {
      const content = await file.text()
      const parsed = parseWorkflowFile(content, file.name)
      fullDefinition = buildFullDefinition(parsed, data.name)
    } catch (err: unknown) {
      setError('file', { type: 'manual', message: getImportWorkflowFileErrorMessage(err) })
      setIsSaving(false)
      return
    }

    try {
      const { data: result, error } = await workflowFetchClient.POST('/workflows', {
        body: {
          name: data.name,
          workflow_definition: fullDefinition,
          project_id: attempt.projectId,
          is_import: true,
        },
      })

      if (error) {
        showImportError(error, attempt)
        return
      }

      onImportSuccess(
        data.name,
        result?.has_validation_issues === true,
        result?.id,
        result?.validation_result?.findings
      )
    } catch (err: unknown) {
      showImportError(err, attempt)
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={handleClose} variant="small" aria-label="Import workflow" hasAnimations={false}>
      <ModalHeader title="Import workflow" />
      <ModalBody>
        <Form id="import-workflow-form" onSubmit={handleSubmit(onSubmit)}>
          <SynForm form={form}>
            <SynFileField
              name="file"
              label="Workflow file"
              fieldId="import-file"
              isRequired
              dropzoneProps={{ accept: { 'application/json': ['.json'] } }}
              onFileChange={handleFileChange}
            />
            <SynTextField
              name="name"
              label="Workflow name"
              fieldId="import-name"
              isRequired
              placeholder="Enter a name for the imported workflow"
            />
            <FormGroup label="Project" fieldId="import-project" isRequired>
              {ProjectSelector}
            </FormGroup>
          </SynForm>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button variant="primary" type="submit" form="import-workflow-form" isDisabled={isSaving} isLoading={isSaving}>
          Import workflow
        </Button>
        <Button variant="link" onClick={handleClose} isDisabled={isSaving}>
          Cancel
        </Button>
      </ModalFooter>
      <ImportStepTypeDenialAlert denial={importAttempt?.denial} onDismiss={() => setImportAttempt(undefined)} />
    </Modal>
  )
}
