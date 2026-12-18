import type { UseFormSetError } from 'react-hook-form'

import { MTLS_CLIENT_IDENTITY_TYPE_NAME, type Credential, type CredentialType } from '../credentialConstants'

import type { CredentialFormData } from './credentialFormSchema'
import {
  buildEditInputs,
  getTypeInputs,
  getVisibleFields,
  prepareMtlsInputs,
  setMtlsCredentialError,
  stripHiddenGroupFields,
  validateAllDynamicFields,
  type TypeInputs,
} from './credentialFormUtils'
import type { FieldDefinition } from './DynamicFieldRenderer'

type ValidateCredentialFormModalInputsParams = {
  formData: CredentialFormData
  allTypes: CredentialType[]
  typeInputs: TypeInputs | null
  visibleFields: FieldDefinition[]
  activeGroupIndex: number
  getValues: () => CredentialFormData
  setError: UseFormSetError<CredentialFormData>
  isEditMode: boolean
  touchedSecrets: Set<string>
  /** Inputs saved on the credential being edited, used to restore masked mTLS material. */
  credentialSeedInputs?: Credential['inputs']
}

type SubmitCredentialFormModalParams = ValidateCredentialFormModalInputsParams & {
  credentialToEdit?: Credential | null
  patchCredential: (
    variables: {
      params: { path: { credential_id: string } }
      body: {
        name: string
        description: string | null
        inputs: Record<string, unknown>
      }
    },
    options: {
      onSuccess: () => void
      onError: (error: unknown) => void
    }
  ) => void
  createCredential: (
    variables: {
      body: {
        name: string
        description: string | null
        credential_type_id: string
        inputs: Record<string, unknown>
        project_id: string
      }
    },
    options: {
      onSuccess: (response: { id?: string } | undefined) => void
      onError: (error: unknown) => void
    }
  ) => void
  showAlert: (alert: { title: string; variant: 'success'; autoDismiss: true }) => void
  onSuccess?: () => void
  onCreated?: (credentialId: string) => void
  handleClose: () => void
  handleError: (context: { title: string }) => (error: unknown) => void
}

export function validateCredentialFormModalInputs({
  formData,
  allTypes,
  typeInputs,
  visibleFields,
  activeGroupIndex,
  getValues,
  setError,
  isEditMode,
  touchedSecrets,
  credentialSeedInputs,
}: ValidateCredentialFormModalInputsParams): {
  cleanedInputs: Record<string, unknown>
  submitTypeInputs: TypeInputs
  submitsMtlsIdentity: boolean
} | null {
  const submitType = allTypes.find((t) => t.id === formData.credential_type_id)
  const submitTypeInputs = submitType ? getTypeInputs(submitType) : typeInputs
  const submitVisibleFields = submitTypeInputs ? getVisibleFields(submitTypeInputs, activeGroupIndex) : visibleFields
  const latestInputs = getValues().inputs ?? formData.inputs ?? {}

  if (!submitTypeInputs) {
    setError('credential_type_id', { message: 'Credential type is required' })
    return null
  }

  const submitsMtlsIdentity = submitType?.name === MTLS_CLIENT_IDENTITY_TYPE_NAME
  const preparedInputs = submitsMtlsIdentity
    ? prepareMtlsInputs(latestInputs, submitTypeInputs, credentialSeedInputs)
    : latestInputs
  if (
    !validateAllDynamicFields(
      {
        typeInputs: submitTypeInputs,
        inputs: preparedInputs,
        visibleFields: submitVisibleFields,
        isEditMode,
        isMtlsIdentity: submitsMtlsIdentity,
        touchedSecrets,
      },
      setError
    )
  ) {
    return null
  }

  const cleanedInputs = stripHiddenGroupFields(preparedInputs, submitTypeInputs, submitVisibleFields)
  return { cleanedInputs, submitTypeInputs, submitsMtlsIdentity }
}

export function submitCredentialFormModal({
  formData,
  allTypes,
  typeInputs,
  visibleFields,
  activeGroupIndex,
  getValues,
  setError,
  isEditMode,
  credentialToEdit,
  touchedSecrets,
  credentialSeedInputs,
  patchCredential,
  createCredential,
  showAlert,
  onSuccess,
  onCreated,
  handleClose,
  handleError,
}: SubmitCredentialFormModalParams): void {
  const submission = validateCredentialFormModalInputs({
    formData,
    allTypes,
    typeInputs,
    visibleFields,
    activeGroupIndex,
    getValues,
    setError,
    isEditMode,
    touchedSecrets,
    credentialSeedInputs,
  })
  if (!submission) {
    return
  }
  const { cleanedInputs, submitTypeInputs, submitsMtlsIdentity } = submission
  const reportSaveError = handleError({
    title: isEditMode ? 'Failed to update credential' : 'Failed to create credential',
  })
  const onSaveError = (error: unknown) => {
    if (submitsMtlsIdentity && setMtlsCredentialError(error, setError)) return
    reportSaveError(error)
  }

  if (isEditMode && credentialToEdit) {
    patchCredential(
      {
        params: { path: { credential_id: credentialToEdit.id ?? '' } },
        body: {
          name: formData.name,
          description: formData.description || null,
          inputs: buildEditInputs(cleanedInputs, submitTypeInputs, touchedSecrets, submitsMtlsIdentity),
        },
      },
      {
        onSuccess: () => {
          showAlert({ title: 'Credential updated', variant: 'success', autoDismiss: true })
          onSuccess?.()
          handleClose()
        },
        onError: onSaveError,
      }
    )
    return
  }

  createCredential(
    {
      body: {
        name: formData.name,
        description: formData.description || null,
        credential_type_id: formData.credential_type_id,
        inputs: cleanedInputs,
        project_id: formData.project_id,
      },
    },
    {
      onSuccess: (response) => {
        showAlert({ title: 'Credential created', variant: 'success', autoDismiss: true })
        if (response?.id) {
          onCreated?.(response.id)
        }
        onSuccess?.()
        handleClose()
      },
      onError: onSaveError,
    }
  )
}
