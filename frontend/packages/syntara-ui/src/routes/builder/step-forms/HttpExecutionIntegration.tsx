import { StackItem } from '@patternfly/react-core'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { useFormContext, useWatch } from 'react-hook-form'

import { SynFormField } from '../../../components/forms/SynFormField'
import { IntegrationSelector } from '../components/IntegrationSelector'
import { ScriptAffinityEnum } from '../utils/scriptExecutionProfile'
import { useIsVersionView } from '../VersionViewContext'

import type { ActionFormValues } from './actionFormSchema'

export function HttpExecutionIntegration({ projectId }: Readonly<{ projectId?: string }>) {
  const { setValue } = useFormContext<ActionFormValues>()
  const affinity = useWatch<ActionFormValues, 'affinity'>({ name: 'affinity' })
  const isDisabled = useIsVersionView()
  if (affinity !== ScriptAffinityEnum.REQUIRED_TARGET) return null

  return (
    <StackItem>
      <SynFormField name="integration_id" label="" fieldId="http-integration" hideFooter>
        {({ field }) => (
          <IntegrationSelector
            value={typeof field.value === 'string' ? field.value : undefined}
            onChange={field.onChange}
            onIntegrationChange={(integration) => {
              setValue('credential_id', undefined, { shouldDirty: true })
              setValue(
                'credential_bindings',
                integration?.management_credential_id
                  ? [
                      {
                        credential_recipe_id: 'syntara.http.bearer',
                        credential_ref: integration.management_credential_id,
                      },
                    ]
                  : undefined,
                { shouldDirty: true, shouldValidate: true }
              )
            }}
            integrationType={IntegrationTypeEnum.HTTP}
            label="HTTP integration"
            fieldId="http-integration"
            placeholder="Select an HTTP integration"
            helpText="Select a trusted HTTPS integration to use its bearer credential, or leave empty for an unauthenticated request."
            projectId={projectId}
            isDisabled={isDisabled}
          />
        )}
      </SynFormField>
    </StackItem>
  )
}
