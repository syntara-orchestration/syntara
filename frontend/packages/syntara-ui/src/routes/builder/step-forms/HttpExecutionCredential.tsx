import { StackItem } from '@patternfly/react-core'
import { useFormContext, useWatch } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import { CredentialSelector } from '../components/CredentialSelector'
import { ScriptAffinityEnum } from '../utils/scriptExecutionProfile'
import { useIsVersionView } from '../VersionViewContext'

import type { ActionFormValues } from './actionFormSchema'
import { credentialHelpText } from './credentialSelectorHelpText'

const HTTP_BEARER_RECIPE = 'syntara.http.bearer'

export function HttpExecutionCredential({ projectId }: Readonly<{ projectId?: string }>) {
  const { control, setValue } = useFormContext<ActionFormValues>()
  const affinity = useWatch<ActionFormValues, 'affinity'>({ control, name: 'affinity' })
  const bindings = useWatch<ActionFormValues, 'credential_bindings'>({ control, name: 'credential_bindings' })
  const isDisabled = useIsVersionView()
  if (affinity !== ScriptAffinityEnum.REQUIRED_TARGET) return null

  const selectedCredential = bindings?.find((binding) => binding.credential_recipe_id === HTTP_BEARER_RECIPE)

  return (
    <StackItem>
      <SynFormField name="credential_bindings" label="HTTP credential" fieldId="http-execution-credential" hideFooter>
        {({ field }) => (
          <CredentialSelector
            value={selectedCredential?.credential_ref}
            onChange={(credentialRef) => {
              setValue('credential_id', undefined, { shouldDirty: true, shouldValidate: true })
              field.onChange(
                credentialRef
                  ? [{ credential_recipe_id: HTTP_BEARER_RECIPE, credential_ref: credentialRef }]
                  : undefined
              )
            }}
            compatibleTypeNames={['HTTP Bearer Token']}
            label="HTTP credential"
            fieldId="http-execution-credential"
            placeholder="No credential"
            allowCreate
            isDisabled={isDisabled}
            projectId={projectId}
            helpText={credentialHelpText(
              'Select a stored bearer token. The credential is made available to the HTTP Action through its recipe binding.'
            )}
          />
        )}
      </SynFormField>
    </StackItem>
  )
}
