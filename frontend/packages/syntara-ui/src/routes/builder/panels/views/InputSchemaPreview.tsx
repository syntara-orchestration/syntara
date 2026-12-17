import { Content, ContentVariants } from '@patternfly/react-core'
import { TreeView, type TreeViewDataItem } from '@patternfly/react-core'
import { RhUiInformationIcon } from '@patternfly/react-icons'
import { useCallback, useMemo, type ReactNode } from 'react'

import { buildExpression, canvasNodeIdForExpression } from '../../../../utils/expressions/templateBuilder'
import { highlightText } from '../../../../utils/highlightText'
import { CopyExpressionAction, DraggableTreeLeaf } from '../components/DraggableTreeLeaf'
import { DRAG_TYPE_FIELD, type FieldDragData } from '../utils/dragTypes'
import type { PreviewFieldDef } from '../utils/effectiveOutputSchema'
import { getTypeLabel } from '../utils/typeLabels'

import styles from './InputSchemaPreview.module.css'

export type InputSchemaPreviewProps = {
  fields: PreviewFieldDef[]
  nodeId: string
  searchTerm?: string
  /** When true, the preview is shown beside JSON find and is not part of that search scope. */
  outsideJsonFindScope?: boolean
}

type PreviewFieldProps = {
  field: PreviewFieldDef
  nodeId: string
  fieldPath: string[]
  searchTerm?: string
}

function fieldMatchesSearch(field: PreviewFieldDef, searchTerm: string): boolean {
  const lowerSearch = searchTerm.toLowerCase()
  const typeLabel = getTypeLabel(field.type)
  return (
    field.name.toLowerCase().includes(lowerSearch) ||
    typeLabel.toLowerCase().includes(lowerSearch) ||
    (field.description?.toLowerCase().includes(lowerSearch) ?? false)
  )
}

/** Keep a field when it matches, or when any of its descendants do (children are filtered too). */
function filterPreviewFields(fields: PreviewFieldDef[], searchTerm: string): PreviewFieldDef[] {
  if (!searchTerm.trim()) return fields
  const result: PreviewFieldDef[] = []
  for (const field of fields) {
    if (fieldMatchesSearch(field, searchTerm)) {
      result.push(field)
      continue
    }
    const filteredChildren = field.children ? filterPreviewFields(field.children, searchTerm) : undefined
    if (filteredChildren && filteredChildren.length > 0) {
      result.push({ ...field, children: filteredChildren })
    }
  }
  return result
}

function PreviewField({ field, nodeId, fieldPath, searchTerm }: Readonly<PreviewFieldProps>) {
  const typeLabel = getTypeLabel(field.type)
  const expression = useMemo(() => buildExpression({ nodeId, fieldPath }), [nodeId, fieldPath])
  const secondaryTextRaw = [field.displayName !== field.name ? field.displayName : undefined, field.description]
    .filter(Boolean)
    .join(' — ')

  const handleDragStart = useCallback(
    (e: React.DragEvent) => {
      const data: FieldDragData = {
        type: DRAG_TYPE_FIELD,
        nodeId,
        fieldPath,
      }
      e.dataTransfer.setData('application/json', JSON.stringify(data))
      e.dataTransfer.setData('text/plain', expression)
      e.dataTransfer.effectAllowed = 'copy'
    },
    [nodeId, fieldPath, expression]
  )

  const fieldLabel = `${typeLabel} ${field.name}`
  const label = searchTerm ? highlightText(fieldLabel, searchTerm) : fieldLabel
  let secondaryText: ReactNode | undefined
  if (secondaryTextRaw) {
    secondaryText = searchTerm ? highlightText(secondaryTextRaw, searchTerm) : secondaryTextRaw
  }

  return <DraggableTreeLeaf label={label} secondaryText={secondaryText} onDragStart={handleDragStart} />
}

function treeItemId(nodeId: string, fieldPath: string[]): string {
  return `schema-${encodeURIComponent(JSON.stringify([nodeId, ...fieldPath]))}`
}

function buildTreeItem(
  field: PreviewFieldDef,
  nodeId: string,
  searchTerm: string,
  parentPath: string[] = []
): TreeViewDataItem {
  const fieldPath = [...parentPath, field.name]
  const children = field.children?.map((child) => buildTreeItem(child, nodeId, searchTerm, fieldPath))

  return {
    id: treeItemId(nodeId, fieldPath),
    name: <PreviewField field={field} nodeId={nodeId} fieldPath={fieldPath} searchTerm={searchTerm || undefined} />,
    action: <CopyExpressionAction expressionText={buildExpression({ nodeId, fieldPath })} />,
    ...(children && children.length > 0 ? { children, defaultExpanded: true } : {}),
    hasBadge: false,
  }
}

export function InputSchemaPreview({
  fields,
  nodeId,
  searchTerm,
  outsideJsonFindScope = false,
}: Readonly<InputSchemaPreviewProps>) {
  const expressionNodeId = canvasNodeIdForExpression(nodeId)
  const normalizedSearchTerm = searchTerm?.trim() ?? ''
  const visibleFields = useMemo(() => filterPreviewFields(fields, normalizedSearchTerm), [fields, normalizedSearchTerm])

  const treeData: TreeViewDataItem[] = useMemo(
    () => visibleFields.map((field) => buildTreeItem(field, expressionNodeId, normalizedSearchTerm)),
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
