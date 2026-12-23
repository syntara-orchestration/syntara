import { Label, Stack, StackItem, Title } from '@patternfly/react-core'
import { useState } from 'react'

import { SynPanel } from '../../../components/layout/SynPanel'
import { validateAgainstSchema } from '../../../utils/simpleJsonSchemaValidation'

import { InlineMockEditor } from './InlineMockEditor'
import styles from './panels.module.css'
import { StepEditorPanelExpandButton } from './StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from './stepEditorPanelLayoutContextDef'
import { parseJsonObject } from './utils/mockDataUtils'

type MockDataEditorProps = {
  predecessorName: string
  initialJson: string
  onPin: (parsed: Record<string, unknown>) => void
  onCancel: () => void
  validationSchema?: Record<string, unknown> | null
  helperText?: string
}

export function MockDataEditor({
  predecessorName,
  initialJson,
  onPin,
  onCancel,
  validationSchema,
  helperText,
}: Readonly<MockDataEditorProps>) {
  const panelLayout = useStepEditorPanelLayoutContext()
  const [mockJsonText, setMockJsonText] = useState(initialJson)
  const [jsonError, setJsonError] = useState<string | null>(null)

  function handlePinData() {
    const result = parseJsonObject(mockJsonText)
    if (!result.success) {
      setJsonError(result.error)
      return
    }
    if (validationSchema) {
      const schemaErrors = validateAgainstSchema(result.data, validationSchema)
      if (schemaErrors.length > 0) {
        setJsonError(schemaErrors.join('; '))
        return
      }
    }
    setJsonError(null)
    onPin(result.data)
  }

  return (
    <SynPanel
      variant="raised"
      isFullHeight
      className={styles.panelContainer}
      panelMainProps={{ className: styles.panelMain }}
      panelMainBodyProps={{ className: styles.panelBodyFlex }}
    >
      <Stack hasGutter className={styles.fillMinHeight}>
        <StackItem>
          <div className={styles.panelHeaderGrid}>
            <div className={styles.panelHeaderTitle}>
              <Title headingLevel="h2" size="md">
                Input
              </Title>
            </div>
            {panelLayout?.isStepEditorPanelLayoutEnabled && (
              <div className={styles.panelHeaderActions}>
                <StepEditorPanelExpandButton
                  section="input"
                  sectionLayout={panelLayout.sectionLayout}
                  onSectionLayoutChange={panelLayout.onSectionLayoutChange}
                />
              </div>
            )}
            <div className={styles.panelHeaderSubtitle}>
              <Label color="grey" isCompact>
                Editing mock data for: {predecessorName}
              </Label>
            </div>
          </div>
        </StackItem>
        <InlineMockEditor
          code={mockJsonText}
          onCodeChange={setMockJsonText}
          onPin={handlePinData}
          onCancel={onCancel}
          jsonError={jsonError}
          helperText={helperText}
        />
      </Stack>
    </SynPanel>
  )
}
