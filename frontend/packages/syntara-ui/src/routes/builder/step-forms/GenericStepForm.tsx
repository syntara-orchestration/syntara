import { Button, Content, ContentVariants, Flex, FlexItem, Stack, StackItem } from '@patternfly/react-core'

import { SynFormCancelButton } from '../../../components/forms/SynFormCancelButton'
import type { BaseStepFormProps } from '../registry/StepRegistry'

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- form collects no fields; empty type documents the data shape
type GenericStepFormData = {
  // No data needed - this form just triggers the step to be added
}

/**
 * Form component for generic placeholder steps
 * This is a minimal form that immediately succeeds to add the generic step to the canvas
 */
export function GenericStepForm({ onSubmit, onCancel, submitButtonText }: BaseStepFormProps<GenericStepFormData>) {
  // Automatically submit when form is shown
  // This creates the generic step on the canvas immediately
  const handleSubmit = () => {
    onSubmit({})
  }

  return (
    <Stack hasGutter>
      <StackItem>
        <Content component={ContentVariants.p}>
          A generic placeholder step will be added to the canvas. Click on it to configure the step type.
        </Content>
      </StackItem>
      <StackItem>
        <Flex justifyContent={{ default: 'justifyContentFlexEnd' }} gap={{ default: 'gapSm' }}>
          <FlexItem>
            <SynFormCancelButton onClick={onCancel} />
          </FlexItem>
          <FlexItem>
            <Button variant="primary" onClick={handleSubmit}>
              {submitButtonText ?? 'Add Generic Step'}
            </Button>
          </FlexItem>
        </Flex>
      </StackItem>
    </Stack>
  )
}
