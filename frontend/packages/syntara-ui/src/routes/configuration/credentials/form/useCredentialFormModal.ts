import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UseFormReturn } from 'react-hook-form'
import { useWatch } from 'react-hook-form'

import { credentialsClient } from '../../../../client'
import { useSynForm } from '../../../../hooks/useSynForm'
import { useAlerts } from '../../../../providers/alerts/AlertContext'
import { useSelectableProjects } from '../../../access/useAllProjects'
import type { Credential } from '../credentialConstants'

import type { CredentialFormData } from './credentialFormSchema'
import {
  buildEditInputs,
  buildExclusiveGroups,
  computeInitialGroupIndex,
  getAllExclusiveFieldIds,
  getAuthMethodInsertIndex,
  getDefaultInputs,
  getTypeInputs,
  getVisibleFields,
  stripHiddenGroupFields,
  validateAllDynamicFields,
} from './credentialFormUtils'

type UseCredentialFormModalOptions = {
  form: ReturnType<typeof useSynForm<CredentialFormData>>
  isOpen: boolean
  credentialToEdit?: Credential | null
  isEditMode: boolean
  preSelectedTypeId?: string
  defaultProjectId?: string
  /** When set (e.g. inline create from CredentialSelector), limits type list and default type. */
  compatibleTypeNames?: string[]
  onCreated?: (credentialId: string) => void
  onSuccess?: () => void
}

// eslint-disable-next-line max-lines-per-function -- modal state, queries, and submit paths stay in one hook
export function useCredentialFormModal({
  form,
  isOpen,
  credentialToEdit,
  isEditMode,
  preSelectedTypeId,
  defaultProjectId,
  compatibleTypeNames,
  onCreated,
  onSuccess,
}: UseCredentialFormModalOptions) {
  const { showAlert } = useAlerts()
  const { projects, isLoading: isLoadingProjects, error: projectsError } = useSelectableProjects()
  const [touchedSecrets, setTouchedSecrets] = useState<Set<string>>(() => new Set())

  const { handleSubmit, handleError, handleClose, reset, setValue, setError, getValues, control } = form

  const selectedTypeId = useWatch({ control, name: 'credential_type_id' }) ?? ''

  const typesQuery = credentialsClient.useQuery('get', '/credential_types')
  const allTypes = useMemo(() => typesQuery.data?.resources ?? [], [typesQuery.data])

  // The list endpoint masks every field (including non-secret ones like a Kafka
  // username) as `$encrypted$` — it never decrypts for bulk listing. Only the
  // single-credential detail endpoint unmasks non-secret fields. When editing was
  // triggered from a list row, credentialToEdit.inputs is the masked list payload,
  // so fetch the authoritative detail record here and patch inputs once it loads.
  const credentialDetailQuery = credentialsClient.useQuery(
    'get',
    '/credentials/{credential_id}',
    { params: { path: { credential_id: credentialToEdit?.id ?? '' } } },
    { enabled: isOpen && isEditMode && !!credentialToEdit?.id }
  )
  const types = useMemo(() => {
    if (!compatibleTypeNames?.length) return allTypes
    return allTypes.filter((t) => compatibleTypeNames.includes(t.name))
  }, [allTypes, compatibleTypeNames])

  const selectedType = useMemo(() => types.find((t) => t.id === selectedTypeId), [types, selectedTypeId])
  const typeInputs = useMemo(() => (selectedType ? getTypeInputs(selectedType) : null), [selectedType])

  const exclusiveGroups = useMemo(() => (typeInputs ? buildExclusiveGroups(typeInputs) : []), [typeInputs])
  const [activeGroupIndex, setActiveGroupIndex] = useState(0)

  const resetKey = isOpen ? (credentialToEdit?.id ?? preSelectedTypeId ?? 'create') : 'closed'

  const credentialSeedRef = useRef<Credential | null | undefined>(null)
  const createDefaultsRef = useRef({ defaultProjectId, preSelectedTypeId, compatibleTypeNames })
  const prevResetKeyRef = useRef<string | null>(null)

  const loadedTypesKey = types.map((t) => t.id).join(',')

  useEffect(() => {
    if (resetKey === prevResetKeyRef.current) return
    prevResetKeyRef.current = resetKey
    setTouchedSecrets(new Set())
    setActiveGroupIndex(0)
    credentialSeedRef.current = credentialToEdit ?? null
    createDefaultsRef.current = { defaultProjectId, preSelectedTypeId, compatibleTypeNames }
  }, [resetKey, credentialToEdit, defaultProjectId, preSelectedTypeId, compatibleTypeNames])

  useEffect(() => {
    if (!isOpen) return

    const editCredential = credentialSeedRef.current
    if (editCredential) {
      reset({
        name: editCredential.name,
        description: editCredential.description ?? '',
        project_id: editCredential.project_id ?? '',
        credential_type_id: editCredential.credential_type_id,
        inputs: editCredential.inputs ?? {},
      })
      return
    }

    const { defaultProjectId: projectDefault, preSelectedTypeId: typeDefault } = createDefaultsRef.current
    reset({
      name: '',
      description: '',
      project_id: projectDefault ?? '',
      credential_type_id: typeDefault ?? '',
      inputs: {},
    })
  }, [isOpen, resetKey, reset])

  // Patch in the authoritative, non-list-masked inputs once the detail fetch
  // resolves. Runs after the seed effect above (which may have briefly shown the
  // list's masked $encrypted$ values for non-secret fields).
  useEffect(() => {
    if (!isOpen || !isEditMode) return
    const detailInputs = credentialDetailQuery.data?.inputs
    if (!detailInputs) return
    setValue('inputs', detailInputs, { shouldValidate: false })
  }, [isOpen, isEditMode, credentialDetailQuery.data, setValue])

  // Builder project can populate after the modal opens (new workflow header selection).
  useEffect(() => {
    if (!isOpen || isEditMode || !defaultProjectId) return
    const currentProjectId = getValues('project_id')
    if (currentProjectId !== defaultProjectId) {
      setValue('project_id', defaultProjectId, { shouldValidate: false })
    }
  }, [isOpen, isEditMode, defaultProjectId, getValues, setValue])

  useEffect(() => {
    if (!isOpen || types.length === 0) return

    const editCredential = credentialSeedRef.current
    if (editCredential) {
      setActiveGroupIndex(computeInitialGroupIndex(editCredential, types))
    }
  }, [isOpen, loadedTypesKey, types])

  useEffect(() => {
    if (!isOpen || isEditMode || types.length === 0) return

    const resolvedTypeId = selectedTypeId || preSelectedTypeId || types[0]?.id
    if (!resolvedTypeId) return

    const resolvedType = types.find((t) => t.id === resolvedTypeId)
    if (!resolvedType) return

    if (selectedTypeId !== resolvedTypeId) {
      setValue('credential_type_id', resolvedTypeId)
    }

    const currentInputs = getValues('inputs') ?? {}
    const hasInputs = Object.keys(currentInputs).length > 0
    if (!hasInputs) {
      setValue('inputs', getDefaultInputs(resolvedType))
    }
  }, [isOpen, isEditMode, types, selectedTypeId, preSelectedTypeId, setValue, getValues, resetKey])

  const { mutate: createCredential, isPending: isCreating } = credentialsClient.useMutation('post', '/credentials')
  const { mutate: patchCredential, isPending: isPatching } = credentialsClient.useMutation(
    'patch',
    '/credentials/{credential_id}'
  )
  const isSubmitting = isCreating || isPatching

  const visibleFields = useMemo(
    () => (typeInputs ? getVisibleFields(typeInputs, activeGroupIndex) : []),
    [typeInputs, activeGroupIndex]
  )

  const authMethodInsertIndex = useMemo(
    () => (typeInputs ? getAuthMethodInsertIndex(visibleFields, typeInputs) : -1),
    [visibleFields, typeInputs]
  )

  const allExclusiveFieldIds = useMemo(
    () => (typeInputs ? getAllExclusiveFieldIds(typeInputs) : new Set<string>()),
    [typeInputs]
  )

  const handleGroupChange = useCallback(
    (index: number) => {
      if (!typeInputs || index === activeGroupIndex) return
      const previousGroup = typeInputs.mutually_exclusive[activeGroupIndex]
      if (previousGroup) {
        for (const fieldId of previousGroup) {
          setValue(`inputs.${fieldId}`, '')
        }
      }
      setActiveGroupIndex(index)
    },
    [typeInputs, activeGroupIndex, setValue, setActiveGroupIndex]
  )

  const isTypeSelectDisabled = isEditMode || Boolean(preSelectedTypeId) || typesQuery.isLoading

  const handleSecretTouch = useCallback((fieldId: string) => {
    setTouchedSecrets((prev) => new Set(prev).add(fieldId))
  }, [])

  const onSubmit = (formData: CredentialFormData) => {
    const submitType = allTypes.find((t) => t.id === formData.credential_type_id)
    const submitTypeInputs = submitType ? getTypeInputs(submitType) : typeInputs
    const submitVisibleFields = submitTypeInputs ? getVisibleFields(submitTypeInputs, activeGroupIndex) : visibleFields
    const latestInputs = getValues('inputs') ?? formData.inputs ?? {}

    if (!submitTypeInputs) {
      setError('credential_type_id', { message: 'Credential type is required' })
      return
    }

    if (
      !validateAllDynamicFields(
        {
          typeInputs: submitTypeInputs,
          inputs: latestInputs,
          visibleFields: submitVisibleFields,
          isEditMode,
          touchedSecrets,
        },
        setError
      )
    ) {
      return
    }

    const cleanedInputs = stripHiddenGroupFields(latestInputs, submitTypeInputs, submitVisibleFields)

    if (isEditMode && credentialToEdit) {
      patchCredential(
        {
          params: { path: { credential_id: credentialToEdit.id ?? '' } },
          body: {
            name: formData.name,
            description: formData.description || null,
            inputs: buildEditInputs(cleanedInputs, submitTypeInputs, touchedSecrets),
          },
        },
        {
          onSuccess: () => {
            showAlert({ title: 'Credential updated', variant: 'success', autoDismiss: true })
            onSuccess?.()
            handleClose()
          },
          onError: handleError({ title: 'Failed to update credential' }),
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
        onError: handleError({ title: 'Failed to create credential' }),
      }
    )
  }

  const credentialTypeHint = selectedType?.description && !typesQuery.error ? selectedType.description : undefined

  const handleTypeSelect = useCallback(
    (typeId: string | number | undefined) => {
      if (typeId == null) return
      const id = String(typeId)
      setValue('credential_type_id', id, { shouldValidate: true })
      if (!isEditMode) {
        const newType = types.find((t) => t.id === id)
        setValue('inputs', newType ? getDefaultInputs(newType) : {})
        setActiveGroupIndex(0)
      }
    },
    [isEditMode, types, setValue, setActiveGroupIndex]
  )

  return {
    handleSubmit,
    handleClose,
    onSubmit,
    isSubmitting,
    projects,
    isLoadingProjects,
    projectsError,
    types,
    typesQuery,
    isEditMode,
    isTypeSelectDisabled,
    exclusiveGroups,
    activeGroupIndex,
    handleGroupChange,
    authMethodInsertIndex,
    allExclusiveFieldIds,
    typeInputs,
    visibleFields,
    handleSecretTouch,
    credentialTypeHint,
    handleTypeSelect,
  }
}

export type CredentialFormModalForm = UseFormReturn<CredentialFormData>
