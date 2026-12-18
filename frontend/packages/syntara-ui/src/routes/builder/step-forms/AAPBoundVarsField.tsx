import {
  Button,
  Flex,
  FlexItem,
  FormHelperText,
  HelperText,
  HelperTextItem,
  StackItem,
  TextInput,
} from '@patternfly/react-core'
import { RhUiAddIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import { useEffect, useRef } from 'react'
import { type FieldError, useFieldArray, useFormContext, useFormState, useWatch } from 'react-hook-form'

import { credentialsClient } from '../../../client'
import { SynFormField } from '../../../components/forms/SynFormField'
import { detachPromise } from '../../../utils/detachPromise'
import { CredentialSelector } from '../components/CredentialSelector'

const SECRET_VALUE_TYPE_NAME = 'Secret Value'

type BoundVarRow = { variable: string; credentialId: string }

/** Minimal form shape this field needs; works with both AAP step forms. */
type BoundVarsFormShape = { extra_var_credentials?: BoundVarRow[]; extra_vars?: string }

type AAPBoundVarsFieldProps = Readonly<{
  isVersionView: boolean
  projectId?: string
}>

type BoundVarRowProps = Readonly<{
  index: number
  isVersionView: boolean
  projectId?: string
  secretValueTypeId: string | undefined
  rowError: FieldError | undefined
  onRemove: () => void
}>

function BoundVarRow({ index, isVersionView, projectId, secretValueTypeId, rowError, onRemove }: BoundVarRowProps) {
  const { control, setValue, trigger } = useFormContext<BoundVarsFormShape>()
  const credentialId = useWatch({
    control,
    name: `extra_var_credentials.${index}.credentialId` as const,
  })

  return (
    <Flex
      alignItems={{ default: 'alignItemsFlexStart' }}
      gap={{ default: 'gapSm' }}
      style={{ marginBottom: 'var(--pf-t--global--spacer--sm)' }}
    >
      <FlexItem grow={{ default: 'grow' }}>
        <SynFormField
          name={`extra_var_credentials.${index}.variable` as const}
          label={`Bound variable name ${index + 1}`}
          fieldId={`aap-bound-var-name-${index}`}
          hideFooter
          isRequired={false}
        >
          {({ field }) => (
            <TextInput
              id={`aap-bound-var-name-${index}`}
              type="text"
              placeholder="Variable name (e.g. var2)"
              isDisabled={isVersionView}
              validated={rowError ? 'error' : 'default'}
              aria-describedby={rowError ? `aap-bound-var-error-${index}` : undefined}
              value={typeof field.value === 'string' ? field.value : ''}
              onChange={(_event, value) => {
                field.onChange(value)
                detachPromise(trigger('extra_var_credentials'))
              }}
              onBlur={field.onBlur}
            />
          )}
        </SynFormField>
        {rowError && (
          <FormHelperText>
            <HelperText id={`aap-bound-var-error-${index}`}>
              <HelperTextItem variant="error">{rowError.message}</HelperTextItem>
            </HelperText>
          </FormHelperText>
        )}
      </FlexItem>
      <FlexItem grow={{ default: 'grow' }}>
        <CredentialSelector
          value={typeof credentialId === 'string' && credentialId.length > 0 ? credentialId : undefined}
          onChange={(newId) => {
            setValue(`extra_var_credentials.${index}.credentialId` as const, newId ?? '')
            // Validate all rows: the bound-variable rules report on the
            // variable sub-path, which a credential-scoped validation would filter out.
            detachPromise(trigger('extra_var_credentials'))
          }}
          compatibleTypeNames={[SECRET_VALUE_TYPE_NAME]}
          label={`Credential for bound variable ${index + 1}`}
          fieldId={`aap-bound-var-credential-${index}`}
          placeholder="Select Secret Value credential"
          allowCreate
          preSelectedTypeId={secretValueTypeId}
          isDisabled={isVersionView}
          projectId={projectId}
        />
      </FlexItem>
      <FlexItem>
        <Button
          variant="plain"
          aria-label={`Remove bound variable ${index + 1}`}
          isDisabled={isVersionView}
          onClick={onRemove}
        >
          <RhUiTrashIcon />
        </Button>
      </FlexItem>
    </Flex>
  )
}

/**
 * Credential-bound extra_vars for AAP steps.
 *
 * Each row binds one extra_vars variable to a Secret Value credential: at
 * launch the variable's value is resolved from the credential, so stored
 * inputs, API responses and audit events only ever show it redacted. A bound
 * variable must not also carry a literal in extra_vars.
 */
export function AAPBoundVarsField({ isVersionView, projectId }: AAPBoundVarsFieldProps) {
  const { control } = useFormContext<BoundVarsFormShape>()
  // Subscribe to errors directly: formState read through useFormContext goes
  // stale once the React Compiler memoizes the parent's FormProvider.
  const { errors } = useFormState({ control, name: 'extra_var_credentials' })
  const { fields, append, remove } = useFieldArray({ control, name: 'extra_var_credentials' })
  const { trigger } = useFormContext<BoundVarsFormShape>()
  const extraVars = useWatch({ control, name: 'extra_vars' })
  const hasRows = fields.length > 0
  // The collision rule compares the rows with the literal extra_vars, which is
  // edited in another component: re-validate the rows when it changes (not on
  // mount, submit already validates stored state).
  const lastExtraVars = useRef(extraVars)
  useEffect(() => {
    if (lastExtraVars.current === extraVars) return
    lastExtraVars.current = extraVars
    if (hasRows) detachPromise(trigger('extra_var_credentials'))
  }, [extraVars, hasRows, trigger])
  const { data: typesData } = credentialsClient.useQuery('get', '/credential_types')
  const secretValueTypeId = typesData?.resources?.find((t) => t.name === SECRET_VALUE_TYPE_NAME)?.id
  const rowErrors = errors.extra_var_credentials as ReadonlyArray<{ variable?: FieldError } | undefined> | undefined

  return (
    <StackItem>
      {fields.map((field, index) => (
        <BoundVarRow
          key={field.id}
          index={index}
          isVersionView={isVersionView}
          projectId={projectId}
          secretValueTypeId={secretValueTypeId}
          rowError={rowErrors?.[index]?.variable}
          onRemove={() => {
            remove(index)
            detachPromise(trigger('extra_var_credentials'))
          }}
        />
      ))}
      <Button
        variant="secondary"
        icon={<RhUiAddIcon />}
        isDisabled={isVersionView}
        onClick={() => append({ variable: '', credentialId: '' })}
      >
        Add bound variable
      </Button>
      <FormHelperText>
        <HelperText>
          <HelperTextItem>
            Bound variables resolve from credentials at launch and are always redacted in stored data. Do not also
            define them in extra variables.
          </HelperTextItem>
        </HelperText>
      </FormHelperText>
    </StackItem>
  )
}
