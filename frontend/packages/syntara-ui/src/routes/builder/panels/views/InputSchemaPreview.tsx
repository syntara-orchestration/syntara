import { Content, ContentVariants } from '@patternfly/react-core'
import { TreeView, type TreeViewDataItem } from '@patternfly/react-core'
import { RhUiInformationIcon } from '@patternfly/react-icons'
import type { OutputFieldDef } from '@syntara/contracts'
import { useCallback, useMemo } from 'react'

import { buildExpression, canvasNodeIdForExpression } from '../../../../utils/expressions/templateBuilder'
import { highlightText } from '../../../../utils/highlightText'
import { CopyExpressionAction, DraggableTreeLeaf } from '../components/DraggableTreeLeaf'
import { DRAG_TYPE_FIELD, type FieldDragData } from '../utils/dragTypes'
import { getTypeLabel } from '../utils/typeLabels'

import styles from './InputSchemaPreview.module.css'

export type InputSchemaPreviewProps = {
  fields: OutputFieldDef[]
  nodeId: string
  searchTerm?: string
  /** When true, the preview is shown beside JSON find and is not part of that search scope. */
  outsideJsonFindScope?: boolean
}

type PreviewFieldProps = {
  field: OutputFieldDef
  nodeId: string
  searchTerm?: string
}

function fieldMatchesSearch(field: OutputFieldDef, searchTerm: string): boolean {
  const lowerSearch = searchTerm.toLowerCase()
  const typeLabel = getTypeLabel(field.type)
  return (
    field.name.toLowerCase().includes(lowerSearch) ||
    typeLabel.toLowerCase().includes(lowerSearch) ||
    (field.description?.toLowerCase().includes(lowerSearch) ?? false)
  )
}

function filterPreviewFields(fields: OutputFieldDef[], searchTerm: string): OutputFieldDef[] {
  if (!searchTerm.trim()) return fields
  return fields.filter((field) => fieldMatchesSearch(field, searchTerm))
}

function PreviewField({ field, nodeId, searchTerm }: Readonly<PreviewFieldProps>) {
  const typeLabel = getTypeLabel(field.type)
  const expression = useMemo(() => buildExpression({ nodeId, fieldPath: [field.name] }), [nodeId, field.name])

  const handleDragStart = useCallback(
    (e: React.DragEvent) => {
      const data: FieldDragData = {
        type: DRAG_TYPE_FIELD,
        nodeId,
        fieldPath: [field.name],
      }
      e.dataTransfer.setData('application/json', JSON.stringify(data))
      e.dataTransfer.setData('text/plain', expression)
      e.dataTransfer.effectAllowed = 'copy'
    },
    [nodeId, field.name, expression]
  )

  const fieldLabel = `${typeLabel} ${field.name}`
  const label = searchTerm ? highlightText(fieldLabel, searchTerm) : fieldLabel
  const secondaryText = field.description
    ? searchTerm
      ? highlightText(field.description, searchTerm)
      : field.description
    : undefined

  return (
    <DraggableTreeLeaf
      label={label}
      secondaryText={secondaryText}
      onDragStart={handleDragStart}
    />
  )
}

export function InputSchemaPreview({
  fields,
  nodeId,
  searchTerm,
  outsideJsonFindScope = false,
}: Readonly<InputSchemaPreviewProps>) {
  const expressionNodeId = canvasNodeIdForExpression(nodeId)
  const normalizedSearchTerm = searchTerm?.trim() ?? ''
  const visibleFields = useMemo(
    () => filterPreviewFields(fields, normalizedSearchTerm),
    [fields, normalizedSearchTerm]
  )

  const treeData: TreeViewDataItem[] = useMemo(
    () =>
      visibleFields.map((field) => ({
        id: field.name,
        name: <PreviewField field={field} nodeId={expressionNodeId} searchTerm={normalizedSearchTerm || undefined} />,
        action: (
          <CopyExpressionAction
            expressionText={buildExpression({ nodeId: expressionNodeId, fieldPath: [field.name] })}
          />
        ),
        hasBadge: false,
      })),
    [visibleFields, expressionNodeId, normalizedSearchTerm]
  )

  if (fields.length === 0) {
    return null
  }

  if (treeData.length === 0 && normalizedSearchTerm) {
    return (
      <Content component={ContentVariants.small} className={styles.noMatches}>
        No expected fields match “{normalizedSearchTerm}”.
      </Content>
    )
  }

  const headerText = outsideJsonFindScope
    ? 'Expected output fields (not included in JSON find)'
    : 'Expected output fields (run step to see actual values)'

  return (
    <div
      className={`${styles.previewContainer}${outsideJsonFindScope ? ` ${styles.outsideJsonFindScope}` : ''}`}
      data-testid={outsideJsonFindScope ? 'input-schema-preview-outside-json' : 'input-schema-preview'}
    >
      <Content component={ContentVariants.small} className={styles.previewHeader}>
        <RhUiInformationIcon aria-hidden />
        {headerText}
      </Content>
      <TreeView data={treeData} aria-label="Schema preview" />
    </div>
  )
}
