import { FormHelperText, HelperText, HelperTextItem, StackItem, TextInput } from '@patternfly/react-core'
import type { CredentialsAPI } from '@syntara/contracts'
import { useMemo } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'

import { credentialsClient } from '../../../client'
import { SynFormField } from '../../../components/forms/SynFormField'
import { CredentialSelector } from '../components/CredentialSelector'
import { DroppableField } from '../panels/fields/DroppableField'

import type { ActionFormValues } from './actionFormSchema'
import { credentialHelpText } from './credentialSelectorHelpText'
import { stepHelp } from './shared/stepFieldHelp'

const CREDENTIAL_TYPE_URL = 'Secret URL'
const HTTP_CREDENTIAL_RECIPE = 'syntara.http.credential'
const HTTP_BEARER_RECIPE = 'syntara.http.bearer'

// Matches CredentialSelector's query key structure for TanStack Query cache reuse
type CredentialQueryParams = CredentialsAPI.operations['list_credentials']['parameters']['query'] & {
  project_id?: string
}

export type HttpUrlFieldProps = Readonly<{
  isUrlManagedByCredential: boolean
  isDisabled: boolean
}>

// Exported for isolated accessibility testing (avoids PatternFly tab happy-dom issue in full-form tests)
export function HttpUrlField({ isUrlManagedByCredential, isDisabled }: HttpUrlFieldProps) {
  const { getValues, setValue } = useFormContext<ActionFormValues>()
  const isFieldDisabled = isDisabled || isUrlManagedByCredential

  return (
    <SynFormField
      name="url"
      label="URL"
      labelHelp={stepHelp.httpUrl}
      isRequired={!isUrlManagedByCredential}
      fieldId="action-url"
      hideFooter={isUrlManagedByCredential}
    >
      {({ field, fieldState }) => (
        <>
          <DroppableField
            onDropText={(text) => {
              const current = getValues('url')
              setValue('url', (current ?? '') + text)
            }}
            isDisabled={isFieldDisabled}
          >
            <TextInput
              id="action-url"
              type="url"
              placeholder={isUrlManagedByCredential ? 'URL managed by credential' : 'https://api.example.com/endpoint'}
              validated={fieldState.error ? 'error' : 'default'}
              isDisabled={isFieldDisabled}
              value={typeof field.value === 'string' ? field.value : ''}
              onChange={field.onChange}
              onBlur={field.onBlur}
              name={field.name}
            />
          </DroppableField>
          {isUrlManagedByCredential && (
            <FormHelperText>
              <HelperText>
                <HelperTextItem>
                  This value will be injected at execution time and is never stored in the workflow definition.
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          )}
        </>
      )}
    </SynFormField>
  )
}

type HttpCredentialSectionProps = Readonly<{
  isVersionView: boolean
  projectId?: string
}>

/** Renders the credential selector and URL field for HTTP request steps.
 *  Owns credential type queries and the isUrlManagedByCredential state. */
export function HttpCredentialSection({ isVersionView, projectId }: HttpCredentialSectionProps) {
  const { control, setValue } = useFormContext<ActionFormValues>()
  const credentialId = useWatch({ control, name: 'credential_id' })
  const bindings = useWatch({ control, name: 'credential_bindings' })
  const selectedBinding = bindings?.find(
    (binding) =>
      binding.credential_recipe_id === HTTP_CREDENTIAL_RECIPE || binding.credential_recipe_id === HTTP_BEARER_RECIPE
  )
  const selectedCredentialId = selectedBinding?.credential_ref ?? credentialId
  const credentialQueryParams = useMemo<CredentialQueryParams>(
    () => (projectId ? { project_id: projectId } : {}),
    [projectId]
  )
  const { data: credsData, isPending: isCredsPending } = credentialsClient.useQuery('get', '/credentials', {
    params: { query: credentialQueryParams },
  })
  const { data: typesData, isPending: isTypesPending } = credentialsClient.useQuery('get', '/credential_types')
  const isUrlManagedByCredential = useMemo(() => {
    // Default to locked while loading to prevent a flash of an unlocked field
    // when the form opens with a pre-existing Secret URL credential_id.
    if (selectedCredentialId && (isCredsPending || isTypesPending)) return true
    const cred = credsData?.resources?.find((c) => c.id === selectedCredentialId)
    return typesData?.resources?.find((t) => t.id === cred?.credential_type_id)?.name === CREDENTIAL_TYPE_URL
  }, [selectedCredentialId, credsData, typesData, isCredsPending, isTypesPending])

  return (
    <>
      <StackItem>
        <SynFormField
          name="credential_bindings"
          label="Authentication credential"
          fieldId="action-credential"
          hideFooter
        >
          {({ field }) => (
            <CredentialSelector
              value={selectedCredentialId}
              onChange={(newId) => {
                setValue('credential_id', undefined, { shouldDirty: true, shouldValidate: true })
                field.onChange(
                  newId ? [{ credential_recipe_id: HTTP_CREDENTIAL_RECIPE, credential_ref: newId }] : undefined
                )
                // Clear URL when switching to a Secret URL credential so the locked
                // placeholder shows correctly instead of any previously typed value.
                const cred = credsData?.resources?.find((c) => c.id === newId)
                const typeName = typesData?.resources?.find((t) => t.id === cred?.credential_type_id)?.name
                if (typeName === CREDENTIAL_TYPE_URL) setValue('url', '')
              }}
              compatibleTypeNames={['HTTP Bearer Token', 'HTTP Basic Auth', 'LLM Provider', CREDENTIAL_TYPE_URL]}
              label="Authentication credential"
              fieldId="action-credential"
              placeholder="Select credential"
              allowCreate
              isDisabled={isVersionView}
              projectId={projectId}
              helpText={credentialHelpText(
                'Select a stored credential for bearer, basic, API key, or Secret URL authentication. The credential is resolved securely when the HTTP request runs.'
              )}
            />
          )}
        </SynFormField>
      </StackItem>
      <StackItem>
        <HttpUrlField isUrlManagedByCredential={isUrlManagedByCredential} isDisabled={isVersionView} />
      </StackItem>
    </>
  )
}
